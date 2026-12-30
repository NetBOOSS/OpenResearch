//! 更新通道的本地埋点（Gitee 镜像验收：两周判定线要看更新成功率与镜像命中率）。
//!
//! 每次检查 / 安装结束追加一行 JSON 到 `<app_data_dir>/updater-log.jsonl`。只落在本机、不上传——
//! 应用是 local-first 的，没有遥测后端；设置页的「复制诊断信息」由读者自己决定要不要带出去。
//! 事件的形状、汇总与判定线在前端 `src/updater/telemetry.ts`；这里只管追加和读尾部。

use std::fs::OpenOptions;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

pub const UPDATER_LOG_FILENAME: &str = "updater-log.jsonl";

/// 追加一行。只接受 JSON 对象：一行一个事件，标量单独成行没有意义，也不会被 [`tail_events`] 读回来。
pub fn append_event(path: &Path, event: &serde_json::Value) -> io::Result<()> {
    if !event.is_object() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "updater event must be a JSON object",
        ));
    }
    let mut line = serde_json::to_string(event)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error.to_string()))?;
    line.push('\n');
    // 追加模式写永远落在末尾；读要自己定位。上次写到一半崩了（末尾没有换行）就先补一个，别把这条也粘坏。
    let mut file = OpenOptions::new()
        .read(true)
        .append(true)
        .create(true)
        .open(path)?;
    let len = file.seek(SeekFrom::End(0))?;
    let mut needs_newline = false;
    if len > 0 {
        let mut last = [0u8; 1];
        file.seek(SeekFrom::Start(len - 1))?;
        file.read_exact(&mut last)?;
        needs_newline = last[0] != b'\n';
    }
    let mut out = Vec::with_capacity(line.len() + 1);
    if needs_newline {
        out.push(b'\n');
    }
    out.extend_from_slice(line.as_bytes());
    file.write_all(&out)
}

/// 最近 `max` 条能解析成对象的事件，按时间顺序。坏行（写了一半、手工改过）跳过；文件不存在算空。
pub fn tail_events(path: &Path, max: usize) -> io::Result<Vec<String>> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut kept: Vec<&str> = text
        .lines()
        .filter(|line| {
            serde_json::from_str::<serde_json::Value>(line)
                .map(|value| value.is_object())
                .unwrap_or(false)
        })
        .rev()
        .take(max)
        .collect();
    kept.reverse();
    Ok(kept.into_iter().map(str::to_string).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_then_tail_keeps_chronological_order_and_skips_bad_lines() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join(UPDATER_LOG_FILENAME);
        append_event(&path, &serde_json::json!({ "kind": "check", "n": 1 })).expect("append");
        append_event(&path, &serde_json::json!({ "kind": "check", "n": 2 })).expect("append");
        // 模拟写了一半的一行（上次崩溃）和一条标量。
        std::fs::write(&path, format!("{}\n{{\"kind\": \"insta", std::fs::read_to_string(&path).unwrap()))
            .expect("corrupt");
        append_event(&path, &serde_json::json!({ "kind": "install", "n": 3 })).expect("append");
        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"42\n")
            .expect("scalar");

        let all = tail_events(&path, 10).expect("tail");
        assert_eq!(
            all.iter().map(|line| line.as_str()).collect::<Vec<_>>(),
            vec![
                r#"{"kind":"check","n":1}"#,
                r#"{"kind":"check","n":2}"#,
                r#"{"kind":"install","n":3}"#
            ]
        );
        let last_two = tail_events(&path, 2).expect("tail");
        assert_eq!(last_two.len(), 2);
        assert!(last_two[0].contains("\"n\":2"));
        assert!(last_two[1].contains("\"n\":3"));
    }

    #[test]
    fn rejects_non_object_events_without_creating_the_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join(UPDATER_LOG_FILENAME);
        let error = append_event(&path, &serde_json::json!("not an event")).expect_err("must fail");
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(!path.exists());
    }

    #[test]
    fn missing_file_reads_as_empty() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert!(tail_events(&dir.path().join("nope.jsonl"), 5).expect("tail").is_empty());
    }
}
