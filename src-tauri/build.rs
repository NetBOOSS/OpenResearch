fn main() {
    // externalBin（pi sidecar，见 sidecar/build.mjs）不存在时放一个占位可执行，
    // 让没跑过 sidecar 构建的机器（cargo test / clippy）也能编译。
    // 真正的产物由 tauri.conf.json 的 beforeBuildCommand / beforeDevCommand 生成；
    // 占位脚本跑起来只会报「未构建」，运行时会走降级直连。
    let triple = std::env::var("TARGET").unwrap_or_else(|_| "aarch64-apple-darwin".to_string());
    let extension = if triple.contains("windows") {
        ".exe"
    } else {
        ""
    };
    let placeholder =
        std::path::Path::new("binaries").join(format!("pi-agent-{triple}{extension}"));
    if !placeholder.exists() {
        std::fs::create_dir_all("binaries").expect("创建 binaries 目录");
        std::fs::write(
            &placeholder,
            "#!/bin/sh\necho '{\"type\":\"fatal\",\"message\":\"pi sidecar 未构建：请先运行 pnpm sidecar:build\"}'\n",
        )
        .expect("写入占位 sidecar");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&placeholder, std::fs::Permissions::from_mode(0o755))
                .expect("占位 sidecar 加执行位");
        }
    }
    tauri_build::build()
}
