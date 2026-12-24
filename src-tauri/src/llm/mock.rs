//! 测试用的本地 OpenAI 兼容 mock 服务（纯标准库实现）。
//!
//! 不用现成的 HTTP 框架是为了能精确控制两件事：
//! 1. **分片**：脚本里写明每一块字节怎么发，可以把一行 `data:` 从中间切开、把空行拆到两块里，
//!    真实模拟 TCP 分片到达（框架往往会帮我们把小块合并掉）。
//! 2. **挂起**：收到请求后不回应，用来触发客户端超时。

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

/// mock 收到的一个请求。
#[derive(Debug, Clone)]
pub struct RecordedRequest {
    pub method: String,
    pub path: String,
    /// 小写头名 + 原值。
    pub headers: Vec<(String, String)>,
    pub body: String,
}

impl RecordedRequest {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    pub fn json(&self) -> serde_json::Value {
        serde_json::from_str(&self.body).expect("request body is JSON")
    }
}

/// mock 对一个请求的应答脚本。
#[derive(Clone)]
pub struct Scripted {
    pub status: u16,
    pub content_type: &'static str,
    /// 按顺序逐块写出；每块一次 write，块之间可加间隔。
    pub chunks: Vec<Vec<u8>>,
    pub chunk_delay: Duration,
    /// 收到请求后先等这么久再写响应（用来验证耗时统计）。
    pub delay_before: Duration,
    /// 收到请求后不回应（直到服务停止）。
    pub hang: bool,
}

impl Scripted {
    pub fn sse<I, B>(status: u16, chunks: I) -> Self
    where
        I: IntoIterator<Item = B>,
        B: AsRef<[u8]>,
    {
        Scripted {
            status,
            content_type: "text/event-stream",
            chunks: chunks
                .into_iter()
                .map(|chunk| chunk.as_ref().to_vec())
                .collect(),
            chunk_delay: Duration::from_millis(15),
            delay_before: Duration::ZERO,
            hang: false,
        }
    }

    pub fn json(status: u16, body: &str) -> Self {
        Scripted {
            status,
            content_type: "application/json",
            chunks: vec![body.as_bytes().to_vec()],
            chunk_delay: Duration::ZERO,
            delay_before: Duration::ZERO,
            hang: false,
        }
    }

    pub fn hanging() -> Self {
        Scripted {
            status: 200,
            content_type: "text/event-stream",
            chunks: Vec::new(),
            chunk_delay: Duration::ZERO,
            delay_before: Duration::ZERO,
            hang: true,
        }
    }
}

/// 一个监听 127.0.0.1 随机端口的 mock 服务；drop 时停止线程。
pub struct MockServer {
    /// 形如 `http://127.0.0.1:PORT`。
    pub base_url: String,
    stop: Arc<AtomicBool>,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
}

impl MockServer {
    /// 每个请求交给 `handler` 决定如何回应。
    pub fn start(handler: impl Fn(&RecordedRequest) -> Scripted + Send + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let base_url = format!("http://{}", listener.local_addr().expect("local addr"));
        let stop = Arc::new(AtomicBool::new(false));
        let requests = Arc::new(Mutex::new(Vec::new()));

        let stop_in_thread = Arc::clone(&stop);
        let requests_in_thread = Arc::clone(&requests);
        listener
            .set_nonblocking(true)
            .expect("nonblocking listener");
        thread::spawn(move || {
            while !stop_in_thread.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        serve(stream, &handler, &requests_in_thread, &stop_in_thread)
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        MockServer {
            base_url,
            stop,
            requests,
        }
    }

    pub fn requests(&self) -> Vec<RecordedRequest> {
        self.requests.lock().expect("requests lock").clone()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

fn serve(
    mut stream: TcpStream,
    handler: &dyn Fn(&RecordedRequest) -> Scripted,
    requests: &Mutex<Vec<RecordedRequest>>,
    stop: &AtomicBool,
) {
    // macOS / BSD 上 accept 出来的连接会继承监听 socket 的非阻塞标志（Linux 不会）。
    // 不改回阻塞模式的话，请求数据晚于 accept 到达时 read 会返回 EWOULDBLOCK，
    // 这里就会误判成读失败并关掉连接——表现为客户端偶发「连接在响应完成前中断」。
    if stream.set_nonblocking(false).is_err() {
        return;
    }
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let Some(request) = read_request(&mut stream) else {
        return;
    };
    let script = handler(&request);
    requests.lock().expect("requests lock").push(request);

    if script.hang {
        // 一直不回应，直到服务停止（即客户端早已超时离开之后）。
        while !stop.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_millis(10));
        }
        return;
    }

    if !script.delay_before.is_zero() {
        thread::sleep(script.delay_before);
    }

    let reason = match script.status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        408 => "Request Timeout",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Response",
    };
    let length: usize = script.chunks.iter().map(Vec::len).sum();
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        script.status, reason, script.content_type, length
    );
    if stream.write_all(head.as_bytes()).is_err() {
        return;
    }
    for chunk in &script.chunks {
        if stream.write_all(chunk).is_err() || stream.flush().is_err() {
            return;
        }
        if !script.chunk_delay.is_zero() {
            thread::sleep(script.chunk_delay);
        }
    }
}

/// 读走请求行、头和 body（按 Content-Length）。
fn read_request(stream: &mut TcpStream) -> Option<RecordedRequest> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(position) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break position + 4;
        }
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
    };

    let head = String::from_utf8_lossy(&buffer[..header_end]).to_string();
    let mut lines = head.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split(' ');
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    let headers: Vec<(String, String)> = lines
        .filter(|line| !line.is_empty())
        .filter_map(|line| line.split_once(':'))
        .map(|(key, value)| (key.trim().to_ascii_lowercase(), value.trim().to_string()))
        .collect();

    let content_length: usize = headers
        .iter()
        .find(|(key, _)| key == "content-length")
        .and_then(|(_, value)| value.parse().ok())
        .unwrap_or(0);
    let mut body = buffer[header_end..].to_vec();
    while body.len() < content_length {
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(content_length);

    Some(RecordedRequest {
        method,
        path,
        headers,
        body: String::from_utf8_lossy(&body).to_string(),
    })
}
