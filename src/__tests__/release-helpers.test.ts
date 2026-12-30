import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * 发版脚本的辅助程序（scripts/release-helpers.mjs）。
 *
 * 它写的 latest.json 是应用更新时唯一的信息来源：格式错了、版本号和签名对不上、拿错了密钥，
 * 都是发出去之后才在用户那边暴露。这里用现生成的密钥对造出和 Tauri signer 同格式的签名来走一遍。
 * 真实密钥对的端到端验证见 P3R2 验收报告（真包 + 真公钥，并与插件同款的 Rust 库对过结论）。
 */
const SCRIPT = resolve(process.cwd(), "scripts/release-helpers.mjs");
const TAR_NAME = "OpenResearch.app.tar.gz";
const KEY_ID = Buffer.alloc(8, 0x5a);
const OTHER_KEY_ID = Buffer.alloc(8, 0x11);
const FILE_FIELDS = { timestamp: "1", file: TAR_NAME, version: "0.2.0" };

function run(args: string[], cwd = process.cwd()) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

/** 一对现生成的密钥。rawPublic 是 minisign 公钥数据包里那 32 字节公钥本体。 */
function makeKeys() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, rawPublic: publicKey.export({ format: "der", type: "spki" }).subarray(-32) };
}

/** tauri.conf.json 里的 pubkey：base64 包着的 minisign 公钥文本（注释一行、公钥一行）。 */
function pubkeyText(rawPublic: Buffer, keyId: Buffer) {
  const packet = Buffer.concat([Buffer.from("Ed"), keyId, rawPublic]);
  const text = `untrusted comment: minisign public key: ABC\n${packet.toString("base64")}\n`;
  return Buffer.from(text).toString("base64");
}

/** minisign 签名文件：base64 包着的四行文本。 */
function signatureFile(inner: Buffer, algorithm: string, trustedComment: string, global: Buffer) {
  const packet = Buffer.concat([Buffer.from(algorithm), KEY_ID, inner]);
  const text = [
    "untrusted comment: signature from tauri secret key",
    packet.toString("base64"),
    `trusted comment: ${trustedComment}`,
    global.toString("base64"),
  ].join("\n");
  return Buffer.from(text).toString("base64");
}

/** 按 Tauri signer 的写法造签名：先做 BLAKE2b-512 摘要再签（算法标记 ED），全局签名盖住「签名 + 可信注释」。 */
function makeSignature(privateKey: KeyObject, data: Buffer, fields: Record<string, string>) {
  const inner = sign(null, createHash("blake2b512").update(data).digest(), privateKey);
  const trustedComment = Object.entries(fields)
    .map(([key, value]) => `${key}:${value}`)
    .join("\t");
  const global = sign(
    null,
    Buffer.concat([inner, Buffer.from(trustedComment, "utf8")]),
    privateKey,
  );
  return signatureFile(inner, "ED", trustedComment, global);
}

let dir = "";
let data = Buffer.alloc(0);
let files = { tar: "", sig: "", pubkey: "", out: "", notes: "" };

/** 建一套「已打好包」的现场：包、签名、公钥、更新说明。 */
function setUp() {
  const keys = makeKeys();
  data = Buffer.from("更新包的内容");
  writeFileSync(files.tar, data);
  writeFileSync(files.sig, `${makeSignature(keys.privateKey, data, FILE_FIELDS)}\n`);
  writeFileSync(files.pubkey, pubkeyText(keys.rawPublic, KEY_ID));
  writeFileSync(files.notes, "- 第一条改进\n- 第二条改进\n");
  return keys;
}

function manifest(version = "0.2.0") {
  return run([
    "manifest",
    version,
    "darwin-aarch64",
    files.tar,
    files.sig,
    files.pubkey,
    files.out,
    files.notes,
  ]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "paper-reader-release-"));
  files = {
    tar: join(dir, TAR_NAME),
    sig: join(dir, `${TAR_NAME}.sig`),
    pubkey: join(dir, "pubkey"),
    out: join(dir, "latest.json"),
    notes: join(dir, "notes.md"),
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("release-helpers manifest：生成更新清单", () => {
  it("写出更新器认的清单：版本、更新说明、发布时间、按平台分的下载地址和签名", () => {
    setUp();
    expect(manifest().code).toBe(0);
    const latest = JSON.parse(readFileSync(files.out, "utf8"));
    expect(latest.version).toBe("0.2.0");
    expect(latest.notes).toBe("- 第一条改进\n- 第二条改进");
    expect(latest.pub_date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u);
    expect(Object.keys(latest.platforms)).toEqual(["darwin-aarch64"]);
    expect(latest.platforms["darwin-aarch64"].url).toBe(
      "https://github.com/NetBOOSS/OpenResearch/releases/download/v0.2.0/OpenResearch.app.tar.gz",
    );
    // 清单里的签名就是签名文件的内容（去掉首尾空白），应用原样拿去验包。
    expect(latest.platforms["darwin-aarch64"].signature).toBe(
      readFileSync(files.sig, "utf8").trim(),
    );
  });

  it("没有给更新说明文件时 notes 是空串，照样能生成", () => {
    setUp();
    const result = run([
      "manifest",
      "0.2.0",
      "darwin-aarch64",
      files.tar,
      files.sig,
      files.pubkey,
      files.out,
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(readFileSync(files.out, "utf8")).notes).toBe("");
  });

  it("版本号可以是预发布版，不是 x.y.z 就拒绝", () => {
    const keys = setUp();
    writeFileSync(
      files.sig,
      makeSignature(keys.privateKey, data, { ...FILE_FIELDS, version: "0.2.0-beta.1" }),
    );
    expect(manifest("0.2.0-beta.1").code).toBe(0);
    expect(manifest("0.2").err).toContain("版本号要是 x.y.z");
  });
});

describe("release-helpers manifest：验签", () => {
  it("包、签名、公钥对得上才通过", () => {
    setUp();
    expect(run(["verify", files.tar, files.sig, files.pubkey]).code).toBe(0);
    expect(manifest().code).toBe(0);
  });

  it("老式签名（直接对内容签，算法标记 Ed）也认", () => {
    const keys = setUp();
    const inner = sign(null, data, keys.privateKey);
    const trustedComment = "timestamp:1\tfile:OpenResearch.app.tar.gz\tversion:0.2.0";
    const global = sign(null, Buffer.concat([inner, Buffer.from(trustedComment)]), keys.privateKey);
    writeFileSync(files.sig, signatureFile(inner, "Ed", trustedComment, global));
    expect(manifest().code).toBe(0);
  });

  it("包被改过一个字节就拒绝", () => {
    setUp();
    const tampered = Buffer.from(data);
    tampered[3] ^= 0x01;
    writeFileSync(files.tar, tampered);
    const result = manifest();
    expect(result.code).toBe(1);
    expect(result.err).toContain("验签失败");
  });

  it("签包的私钥和公钥不是一对就拒绝", () => {
    setUp();
    writeFileSync(files.pubkey, pubkeyText(makeKeys().rawPublic, KEY_ID));
    expect(manifest().err).toContain("验签失败");
  });

  it("公钥编号和签名里记的不一样就拒绝", () => {
    const keys = setUp();
    writeFileSync(files.pubkey, pubkeyText(keys.rawPublic, OTHER_KEY_ID));
    expect(manifest().err).toContain("验签失败");
  });

  it("可信注释被改过（全局签名对不上）就拒绝", () => {
    setUp();
    const lines = Buffer.from(readFileSync(files.sig, "utf8").trim(), "base64")
      .toString("utf8")
      .split("\n");
    lines[2] = lines[2].replace("version:0.2.0", "version:9.9.9");
    writeFileSync(files.sig, Buffer.from(lines.join("\n")).toString("base64"));
    // 注释里写着 9.9.9，但那不是私钥签过的内容：要倒在验签上，不能当成「版本对得上」放过去。
    expect(manifest("9.9.9").err).toContain("验签失败");
  });

  it("签名文件不完整就拒绝", () => {
    setUp();
    const whole = readFileSync(files.sig, "utf8").trim();
    writeFileSync(files.sig, whole.slice(0, whole.length - 40));
    expect(manifest().err).toContain("不是完整的 base64");

    const lines = Buffer.from(whole, "base64").toString("utf8").trimEnd().split("\n");
    writeFileSync(files.sig, Buffer.from(lines.slice(0, 3).join("\n")).toString("base64"));
    expect(manifest().err).toContain("应有 4 行，实际 3 行");
  });

  it("不是 Ed25519 的签名就拒绝", () => {
    setUp();
    const lines = Buffer.from(readFileSync(files.sig, "utf8").trim(), "base64")
      .toString("utf8")
      .split("\n");
    const packet = Buffer.from(lines[1], "base64");
    packet.write("XX", 0, 2, "latin1");
    lines[1] = packet.toString("base64");
    writeFileSync(files.sig, Buffer.from(lines.join("\n")).toString("base64"));
    expect(manifest().err).toContain("不是 Ed25519");
  });

  it("首行注释不在签名覆盖范围内：改它不影响验签", () => {
    setUp();
    const lines = Buffer.from(readFileSync(files.sig, "utf8").trim(), "base64")
      .toString("utf8")
      .split("\n");
    lines[0] = "随便写的注释";
    writeFileSync(files.sig, Buffer.from(lines.join("\n")).toString("base64"));
    expect(manifest().code).toBe(0);
  });
});

describe("release-helpers manifest：清单与签名里记的信息", () => {
  it("签名是为别的版本打的就拒绝", () => {
    setUp();
    const result = manifest("0.3.0");
    expect(result.code).toBe(1);
    expect(result.err).toContain("签名是为版本 0.2.0 打的，要发的是 0.3.0");
  });

  it("签名里没记版本号就拒绝，并说明原因", () => {
    const keys = setUp();
    writeFileSync(
      files.sig,
      makeSignature(keys.privateKey, data, { timestamp: "1", file: TAR_NAME }),
    );
    expect(manifest().err).toContain("requireSignedVersion");
  });

  it("签名是为别的文件打的就拒绝", () => {
    const keys = setUp();
    writeFileSync(
      files.sig,
      makeSignature(keys.privateKey, data, { ...FILE_FIELDS, file: "other.app.tar.gz" }),
    );
    expect(manifest().err).toContain("不是「OpenResearch.app.tar.gz」");
  });

  it("下载地址、应用里配的两个检查端点、发版脚本用的是同一对仓库：GitHub 权威源在前，Gitee 镜像优先", () => {
    // 各处都写了一遍仓库路径；应用按清单里的地址下载，任何一处拼错，用户那边都是 404。
    const repo = process.cwd();
    const endpoints: string[] = JSON.parse(
      readFileSync(join(repo, "src-tauri/tauri.conf.json"), "utf8"),
    ).plugins.updater.endpoints;
    // 更新器按顺序试端点：第一个是 Gitee 镜像（国内快），第二个是 GitHub（权威源，兜底）。
    expect(endpoints).toHaveLength(2);
    const mirror =
      /^https:\/\/gitee\.com\/([^/]+\/[^/]+)\/releases\/download\/latest\/latest\.json$/u.exec(
        endpoints[0],
      )?.[1];
    const slug =
      /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/latest\/download\/latest\.json$/u.exec(
        endpoints[1],
      )?.[1];
    expect(slug).toBe("NetBOOSS/OpenResearch");
    expect(mirror).toBe("netboss/OpenResearch");
    const releaseSh = readFileSync(join(repo, "scripts/release.sh"), "utf8");
    expect(releaseSh).toContain(`readonly REPO=${slug}`);
    expect(releaseSh).toContain(`readonly GITEE_REPO=${mirror}`);
    expect(readFileSync(join(repo, "scripts/release-sync-gitee.mjs"), "utf8")).toContain(
      `export const DEFAULT_GITEE_REPO = "${mirror}";`,
    );

    setUp();
    expect(manifest().code).toBe(0);
    const latest = JSON.parse(readFileSync(files.out, "utf8"));
    expect(
      latest.platforms["darwin-aarch64"].url.startsWith(`https://github.com/${slug}/releases/`),
    ).toBe(true);
  });

  it("找不到包就拒绝", () => {
    setUp();
    rmSync(files.tar);
    expect(manifest().err).toContain("找不到更新包");
  });
});

describe("release-helpers：版本号与平台", () => {
  it("newer：只有严格更新才通过，按数字比而不是按字符串比", () => {
    expect(run(["newer", "0.2.0", "0.1.0"]).code).toBe(0);
    expect(run(["newer", "0.10.0", "0.9.0"]).code).toBe(0);
    expect(run(["newer", "0.1.0", "0.1.0"]).code).toBe(1);
    expect(run(["newer", "0.1.0", "0.2.0"]).code).toBe(1);
    expect(run(["newer", "1.0.0-rc1", "1.0.0"]).code).toBe(1);
  });

  it.skipIf(process.platform !== "darwin")("target：打印更新器认的平台名", () => {
    const ARCH: Record<string, string> = { arm64: "aarch64", x64: "x86_64" };
    expect(run(["target"]).out.trim()).toBe(`darwin-${ARCH[process.arch]}`);
  });

  it("bump / check / current：三处版本号一起改、一起核对，其余字节不动", () => {
    // 拿真实的三份文件到临时目录里改，不碰工作区。
    const repo = process.cwd();
    mkdirSync(join(dir, "src-tauri"), { recursive: true });
    cpSync(join(repo, "package.json"), join(dir, "package.json"));
    cpSync(join(repo, "src-tauri/tauri.conf.json"), join(dir, "src-tauri/tauri.conf.json"));
    cpSync(join(repo, "src-tauri/Cargo.toml"), join(dir, "src-tauri/Cargo.toml"));
    const current = run(["current"], dir).out.trim();
    expect(current).toMatch(/^\d+\.\d+\.\d+$/u);

    const paths = ["package.json", "src-tauri/tauri.conf.json", "src-tauri/Cargo.toml"];
    const before = paths.map((path) => readFileSync(join(dir, path), "utf8"));
    expect(run(["bump", "9.8.7"], dir).code).toBe(0);
    expect(run(["check", "9.8.7"], dir).out).toContain("三处版本号一致：9.8.7");
    // 三份文件里只有版本号那一处变了。
    paths.forEach((path, index) => {
      const after = readFileSync(join(dir, path), "utf8");
      expect(after).toBe(before[index].replace(`"${current}"`, '"9.8.7"'));
    });
    // 改坏一处，check 要能发现。
    writeFileSync(join(dir, "package.json"), before[0]);
    expect(run(["check", "9.8.7"], dir).err).toContain("package.json 里是");
  });
});
