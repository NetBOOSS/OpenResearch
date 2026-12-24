//! 文件内容哈希（导入查重用）。

use std::io::Read;
use std::path::Path;

use sha2::{Digest, Sha256};

const COPY_BUFFER_SIZE: usize = 8 * 1024;

/// 计算文件 SHA-256，返回 64 位小写十六进制字符串。
pub fn sha256_hex(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; COPY_BUFFER_SIZE];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(to_hex(&hasher.finalize()))
}

fn to_hex(digest: &[u8]) -> String {
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn hash_is_stable_hex_and_content_based() {
        let dir = tempfile::tempdir().expect("tempdir");
        let a = dir.path().join("a.bin");
        let b = dir.path().join("b.bin");
        let mut f1 = std::fs::File::create(&a).expect("create");
        f1.write_all(b"hello paper reader").expect("write");
        let mut f2 = std::fs::File::create(&b).expect("create");
        f2.write_all(b"hello paper reader").expect("write");

        let ha = sha256_hex(&a).expect("hash");
        let hb = sha256_hex(&b).expect("hash");
        assert_eq!(
            ha, hb,
            "same content must hash equal regardless of file name"
        );
        assert_eq!(ha.len(), 64);
        assert!(
            ha.chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        );

        let mut f3 = std::fs::File::create(dir.path().join("c.bin")).expect("create");
        f3.write_all(b"different").expect("write");
        assert_ne!(ha, sha256_hex(&dir.path().join("c.bin")).expect("hash"));
    }

    #[test]
    fn hash_errors_on_missing_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert!(sha256_hex(&dir.path().join("nope.pdf")).is_err());
    }
}
