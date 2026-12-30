import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILD_VERSION } from "../api/updater";

/**
 * 版本号与更新通道的接线护栏（三期 R2/T3）。
 *
 * 单测看不见 Tauri 的配置：插件有没有注册、权限有没有给、端点对不对，都只在真跑的时候才暴露。
 * 这里把「按构造必须成立」的几件事钉住。
 */
const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
const packageJson = JSON.parse(read("package.json")) as { version?: unknown };
const tauriConf = JSON.parse(read("src-tauri/tauri.conf.json")) as {
  version?: unknown;
  identifier?: unknown;
  bundle?: { createUpdaterArtifacts?: unknown };
  plugins?: { updater?: { pubkey?: unknown; endpoints?: unknown; requireSignedVersion?: unknown } };
};

describe("版本号", () => {
  it("三处一致：tauri.conf.json（应用的真实版本）、package.json、Cargo.toml；注入前端的也是它", () => {
    const cargoVersion = /^version\s*=\s*"([^"]+)"/m.exec(read("src-tauri/Cargo.toml"))?.[1];
    expect(tauriConf.version).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(packageJson.version).toBe(tauriConf.version);
    expect(cargoVersion).toBe(tauriConf.version);
    expect(BUILD_VERSION).toBe(tauriConf.version);
  });

  it("bundle identifier 是规范的反向域名，不以 .app 结尾（三期 R3/T2 改的，别改回去）", () => {
    // 以 .app 结尾的 identifier 会让 tauri build 每次都警告（与应用包的后缀冲突），
    // 也让 macOS 把它当应用包的名字的一部分。改回去等于把 owner 的数据目录又换一次位置。
    expect(tauriConf.identifier).toBe("com.netboss.paper-reader");
  });
});

describe("更新通道的接线", () => {
  it("更新清单的地址：先 Gitee 镜像（国内快），再 GitHub（权威源，兜底），都走 https", () => {
    const endpoints = tauriConf.plugins?.updater?.endpoints;
    expect(Array.isArray(endpoints)).toBe(true);
    expect(endpoints).toEqual([
      "https://gitee.com/netboss/OpenResearch/releases/download/latest/latest.json",
      "https://github.com/NetBOOSS/OpenResearch/releases/latest/download/latest.json",
    ]);
    expect((endpoints as string[]).every((endpoint) => endpoint.startsWith("https://"))).toBe(true);
  });

  it("内置了验签公钥（私钥在仓库外，不进 git）", () => {
    const pubkey = tauriConf.plugins?.updater?.pubkey;
    expect(typeof pubkey).toBe("string");
    // Tauri signer 生成的公钥是一段 base64（解码后是 minisign 的公钥文本）。
    expect(pubkey).toMatch(/^[A-Za-z0-9+/]+=*$/u);
    expect((pubkey as string).length).toBeGreaterThan(40);
  });

  it("要求签名里记的版本号和清单一致（挡住「拿旧包的签名配高版本号」的降级）", () => {
    // 关掉它，任何能伪造 latest.json 的人都能把旧包塞给用户。仓库里钉的 Tauri CLI 会在签名里记版本号，
    // scripts/release.sh 发版前也会核对；第一个正式版之前打开它没有兼容包袱。
    expect(tauriConf.plugins?.updater?.requireSignedVersion).toBe(true);
  });

  it("构建时生成更新包，主窗口有调用更新插件的权限", () => {
    expect(tauriConf.bundle?.createUpdaterArtifacts).toBe(true);
    const capability = JSON.parse(read("src-tauri/capabilities/default.json")) as {
      permissions?: unknown[];
    };
    expect(capability.permissions).toContain("updater:default");
  });

  it("Rust 侧注册了更新插件和 is_debug_build 命令", () => {
    const lib = read("src-tauri/src/lib.rs");
    expect(lib).toContain("tauri_plugin_updater::Builder::new().build()");
    expect(lib).toContain("commands::is_debug_build");
    const cargo = read("src-tauri/Cargo.toml");
    expect(cargo).toMatch(/^tauri-plugin-updater\s*=/mu);
  });

  it(".gitignore 挡掉了 *.key", () => {
    expect(read(".gitignore")).toMatch(/^\*\.key$/mu);
  });
});
