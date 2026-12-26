// 发版脚本（scripts/release.sh）里与 JSON / 版本号 / 签名打交道的部分，纯 Node、不依赖 jq。
//
// 用法（仓库根目录）：
//   node scripts/release-helpers.mjs bump <version>                     三处版本号一起改
//   node scripts/release-helpers.mjs check <version>                    核对三处版本号都是它
//   node scripts/release-helpers.mjs current                            打印当前版本号
//   node scripts/release-helpers.mjs newer <candidate> <current>        candidate 比 current 新才退出 0
//   node scripts/release-helpers.mjs target                             打印更新器认的平台名（darwin-aarch64）
//   node scripts/release-helpers.mjs verify <tarball> <sig> <pubkey>    用公钥验更新包的签名
//   node scripts/release-helpers.mjs manifest <version> <target> <tarball> <sig> <pubkey> <out.json> [notes-file]
//       先验签，再由签名文件和包名生成更新清单 latest.json：tauri build 只出包和签名，清单要自己写
//       <pubkey> 是放着 tauri.conf.json 里 plugins.updater.pubkey 那段文本的文件
//
// 应用的版本号以 src-tauri/tauri.conf.json 为准；package.json（前端显示用）与 Cargo.toml 跟它一致
// （src/__tests__/version.test.ts 也盯着这三处）。
import { createHash, createPublicKey, verify as verifyWithKey } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const REPO_SLUG = "NetBOOSS/paper_reader";
const FILES = {
  tauri: "src-tauri/tauri.conf.json",
  package: "package.json",
  cargo: "src-tauri/Cargo.toml",
};

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const TRUSTED_PREFIX = "trusted comment: ";
// minisign 的公钥是裸的 32 字节，node:crypto 要的是带这 12 字节前缀的 DER。
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function parse(version) {
  const match = SEMVER.exec(version ?? "");
  if (!match) {
    throw new Error(`版本号要是 x.y.z（可带 -预发布 后缀），收到的是「${version}」`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function readVersions() {
  const tauri = JSON.parse(readFileSync(FILES.tauri, "utf8")).version;
  const pkg = JSON.parse(readFileSync(FILES.package, "utf8")).version;
  const cargo = /^version\s*=\s*"([^"]+)"/m.exec(readFileSync(FILES.cargo, "utf8"))?.[1];
  return { tauri, package: pkg, cargo };
}

/** 把文件里第一处 `"version": "…"`（或 Cargo.toml 的 `version = "…"`）换成新值，其余字节不动。 */
function replaceVersion(file, version, pattern) {
  const before = readFileSync(file, "utf8");
  if (!pattern.test(before)) {
    throw new Error(`${file} 里找不到版本号`);
  }
  // 只换第一处：正则不带 g 标志，replace 本来就只换第一处。
  writeFileSync(
    file,
    before.replace(pattern, (_all, prefix) => `${prefix}${version}"`),
  );
}

function bump(version) {
  parse(version);
  replaceVersion(FILES.tauri, version, /("version"\s*:\s*")([^"]+)"/);
  replaceVersion(FILES.package, version, /("version"\s*:\s*")([^"]+)"/);
  // Cargo.toml：[package] 的 version 是文件里第一条顶格的 version = "…"（依赖的都缩进在表下面）。
  replaceVersion(FILES.cargo, version, /(^version\s*=\s*")([^"]+)"/m);
  check(version);
  console.log(`版本号已改为 ${version}（tauri.conf.json、package.json、Cargo.toml）`);
}

function check(version) {
  const found = readVersions();
  for (const [name, value] of Object.entries(found)) {
    if (value !== version) {
      throw new Error(`版本号不一致：期望 ${version}，${FILES[name]} 里是 ${String(value)}`);
    }
  }
}

/** base64 解码不报错，截断的也能解出半截内容，所以解完编回去对一下。 */
function decodeBase64(text, what) {
  const compact = text.replace(/\s+/g, "");
  const bytes = Buffer.from(compact, "base64");
  if (bytes.length === 0 || bytes.toString("base64") !== compact) {
    throw new Error(`${what}不是完整的 base64`);
  }
  return bytes;
}

/**
 * minisign 的数据包：开头两字节是算法标记，接着 8 字节公钥编号。
 * 「Ed」是直接对内容签（老版 minisign），「ED」是先做 BLAKE2b-512 摘要再签（Tauri CLI 的写法）。
 */
function readPacket(base64Line, length, what) {
  const packet = decodeBase64(base64Line, what);
  if (packet.length !== length) {
    throw new Error(`${what}长度不对（${packet.length} 字节，应为 ${length}）`);
  }
  const algorithm = packet.toString("latin1", 0, 2);
  if (algorithm !== "Ed" && algorithm !== "ED") {
    throw new Error(`${what}不是 Ed25519 的（算法标记 ${algorithm}）`);
  }
  return {
    prehashed: algorithm === "ED",
    keyId: packet.subarray(2, 10),
    bytes: packet.subarray(10),
  };
}

/** tauri.conf.json 里的 pubkey：base64 包着的 minisign 公钥文本（注释一行、公钥一行）。 */
function readPublicKey(pubkeyText) {
  const lines = decodeBase64(pubkeyText, "公钥").toString("utf8").trimEnd().split("\n");
  // 42 字节：算法 2 字节、公钥编号 8 字节、公钥 32 字节。
  const packet = readPacket(lines[1] ?? "", 42, "公钥");
  return { keyId: packet.keyId, key: packet.bytes };
}

/**
 * 读 Tauri 签名文件（base64 包着的 minisign 签名，固定四行）。
 * CLI 在可信注释里记了包名和版本号：`timestamp:… \t file:paper_reader.app.tar.gz \t version:0.1.0`。
 * 应用的更新器开着 requireSignedVersion，装包时会拿这里的版本号和清单对，对不上就拒收。
 */
function readSignature(sigPath) {
  const lines = decodeBase64(readFileSync(sigPath, "utf8"), `签名文件 ${sigPath} `)
    .toString("utf8")
    .trimEnd()
    .split("\n");
  if (lines.length !== 4 || lines.some((line) => !line)) {
    throw new Error(`${sigPath} 不是完整的签名文件（应有 4 行，实际 ${lines.length} 行）`);
  }
  // 74 字节：算法 2 字节、公钥编号 8 字节、签名 64 字节。
  const packet = readPacket(lines[1], 74, "签名");
  const trusted = lines[2];
  if (!trusted.startsWith(TRUSTED_PREFIX)) {
    throw new Error(`${sigPath} 的第三行不是可信注释，不是 Tauri signer 生成的签名文件`);
  }
  const trustedComment = trusted.slice(TRUSTED_PREFIX.length);
  const fields = {};
  for (const field of trustedComment.split("\t")) {
    const index = field.indexOf(":");
    if (index > 0) {
      fields[field.slice(0, index)] = field.slice(index + 1);
    }
  }
  return {
    keyId: packet.keyId,
    prehashed: packet.prehashed,
    signature: packet.bytes,
    trustedComment,
    globalSignature: decodeBase64(lines[3], "全局签名"),
    fields,
  };
}

/**
 * 与应用里的更新器同款的验签（minisign-verify 0.3.2 的 Ed25519 分支）：签名要对得上包的内容，
 * 全局签名要对得上「签名 + 可信注释」，公钥编号和签名里记的要一致。
 */
function signatureIsValid(data, sig, pubkey) {
  const key = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, pubkey.key]),
    format: "der",
    type: "spki",
  });
  const passes = (message, proof) => {
    try {
      return verifyWithKey(null, message, key, proof);
    } catch {
      return false;
    }
  };
  // 注意 createHash(...).digest() 返回的是字节；crypto.hash() 不带输出编码时返回十六进制文本。
  const message = sig.prehashed ? createHash("blake2b512").update(data).digest() : data;
  return (
    pubkey.keyId.equals(sig.keyId) &&
    passes(message, sig.signature) &&
    passes(
      Buffer.concat([sig.signature, Buffer.from(sig.trustedComment, "utf8")]),
      sig.globalSignature,
    )
  );
}

function verify(tarball, sigPath, pubkeyText) {
  if (!existsSync(tarball)) {
    throw new Error(`找不到更新包 ${tarball}`);
  }
  if (!signatureIsValid(readFileSync(tarball), readSignature(sigPath), readPublicKey(pubkeyText))) {
    throw new Error(
      `验签失败：${basename(tarball)} 对不上 ${sigPath}，或者签它用的私钥和 tauri.conf.json 里的公钥不是一对`,
    );
  }
}

/** 写更新清单。清单本身就是一段没有签名的 JSON，所以里面的版本号必须和签名里记的对得上。 */
function manifest(version, target, tarball, sigPath, pubkeyText, outPath, notesPath) {
  parse(version);
  const file = basename(tarball);
  if (!/^[A-Za-z0-9._-]+$/.test(file)) {
    throw new Error(`包名里有放到地址里要转义的字符：${file}`);
  }
  verify(tarball, sigPath, pubkeyText);
  const sig = readSignature(sigPath);
  if (sig.fields.file !== file) {
    throw new Error(`签名是为「${sig.fields.file ?? "?"}」打的，不是「${file}」`);
  }
  if (!sig.fields.version) {
    throw new Error(
      "签名里没有记录版本号：打包用的 Tauri CLI 太旧。应用开着 requireSignedVersion，会拒收这个包",
    );
  }
  if (sig.fields.version !== version) {
    throw new Error(`签名是为版本 ${sig.fields.version} 打的，要发的是 ${version}`);
  }

  const latest = {
    version,
    notes: notesPath ? readFileSync(notesPath, "utf8").trim() : "",
    pub_date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    platforms: {
      [target]: {
        signature: readFileSync(sigPath, "utf8").trim(),
        url: `https://github.com/${REPO_SLUG}/releases/download/v${version}/${file}`,
      },
    },
  };
  writeFileSync(outPath, `${JSON.stringify(latest, null, 2)}\n`);
  console.log(
    `已生成 ${outPath}：${target} ← ${latest.platforms[target].url}（签名为版本 ${sig.fields.version} 打，已用公钥验过）`,
  );
}

/** 更新器找清单条目用的平台名。发版脚本目前只在 macOS 上验证过。 */
function target() {
  const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
  if (process.platform !== "darwin" || !arch) {
    throw new Error(
      `发版脚本目前只在 macOS 上验证过（这台是 ${process.platform}/${process.arch}）`,
    );
  }
  return `darwin-${arch}`;
}

const [command, ...args] = process.argv.slice(2);
try {
  switch (command) {
    case "bump":
      bump(args[0]);
      break;
    case "check":
      check(args[0]);
      console.log(`三处版本号一致：${args[0]}`);
      break;
    case "current":
      console.log(readVersions().tauri);
      break;
    case "newer": {
      const a = parse(args[0]);
      const b = parse(args[1]);
      const newer = a.some((part, index) => part !== b[index] && part > b[index]);
      if (a.every((part, index) => part === b[index]) || !newer) {
        console.error(`新版本号 ${args[0]} 不比当前版本 ${args[1]} 新`);
        process.exit(1);
      }
      break;
    }
    case "target":
      console.log(target());
      break;
    case "verify":
      verify(args[0], args[1], readFileSync(args[2], "utf8"));
      console.log("验签通过");
      break;
    case "manifest":
      manifest(args[0], args[1], args[2], args[3], readFileSync(args[4], "utf8"), args[5], args[6]);
      break;
    default:
      console.error(
        "用法见文件头部的注释（bump / check / current / newer / target / verify / manifest）",
      );
      process.exit(2);
  }
} catch (error) {
  console.error(`release-helpers：${error.message}`);
  process.exit(1);
}
