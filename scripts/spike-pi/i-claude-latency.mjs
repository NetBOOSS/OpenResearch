/**
 * A8-i：claude 常驻进程逐轮时延（冷启动 / 常驻逐轮 / --resume 恢复，各 10 次）。
 *
 * 全部走 g 的受控参数组合，工作目录固定为同一个空目录；每轮的提问都极短
 * （“只回复：好”），量的是链路时延而不是生成时间。
 * 三个系列都在「类 Dock 的干净环境」里跑（产品从 Dock 启动时就是这种环境）；
 * 另加一组「继承当前终端环境」的冷启动 ×10 做对照。
 * 证据落在 docs/reports/assets/p2a-i.json。
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { CONTROLLED_ARGS, dockLikeEnv, writeEvidence } from "./lib/common.mjs";

const CLAUDE = `${process.env.HOME}/.local/bin/claude`;
const WORKSPACE = "/tmp/pr_smoke/p2a/agent-workspace";
const ROUNDS = 10;
const CLEAN_ENV = dockLikeEnv({ extraPath: [dirname(CLAUDE)] });
const INHERITED_ENV = { ...process.env };

rmSync(WORKSPACE, { recursive: true, force: true });
mkdirSync(WORKSPACE, { recursive: true });

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

function stats(values) {
  return {
    n: values.length,
    min: Math.min(...values),
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: Math.max(...values),
    all: values,
  };
}

/**
 * 跑一次 -p 模式的 claude，返回 { totalMs, firstEventMs, exit, sessionId, errorHead }。
 */
function runPrint(extraArgs, prompt, env = CLEAN_ENV) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(CLAUDE, ["-p", ...CONTROLLED_ARGS, ...extraArgs, prompt], {
      cwd: WORKSPACE,
      env,
    });
    let firstEventMs = null;
    let sessionId = null;
    let resultDurationMs = null;
    let errorHead = "";
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        if (firstEventMs === null) firstEventMs = Date.now() - started;
        try {
          const event = JSON.parse(line);
          if (event.type === "result") {
            sessionId = event.session_id ?? sessionId;
            resultDurationMs = event.duration_ms ?? resultDurationMs;
          }
        } catch {
          errorHead ||= line.slice(0, 120);
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      if (errorHead.length < 200) errorHead += chunk.toString().slice(0, 200 - errorHead.length);
    });
    child.on("close", (code) => {
      resolve({
        totalMs: Date.now() - started,
        firstEventMs,
        exit: code,
        sessionId,
        resultDurationMs,
        errorHead: errorHead.slice(0, 200) || null,
      });
    });
  });
}

/** 常驻模式：起一个 stream-json 双向进程，逐轮写用户消息、等 result。 */
async function residentRounds(rounds) {
  const child = spawn(CLAUDE, ["-p", "--input-format", "stream-json", ...CONTROLLED_ARGS], {
    cwd: WORKSPACE,
    env: CLEAN_ENV,
  });
  const perRound = [];
  let started = null;
  let firstTokenMs = null;
  let buffer = "";
  let resolver = null;

  const handleLine = (line) => {
    if (!line) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (firstTokenMs === null && (event.type === "stream_event" || event.type === "assistant")) {
      firstTokenMs = Date.now() - started;
    }
    if (event.type === "result" && resolver) {
      perRound.push({
        totalMs: Date.now() - started,
        firstTokenMs,
        costTotalMs: event.duration_ms ?? null,
      });
      firstTokenMs = null;
      const resolve = resolver;
      resolver = null;
      resolve();
    }
  };
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      handleLine(buffer.slice(0, index).trim());
      buffer = buffer.slice(index + 1);
    }
  });
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(chunk.toString().slice(0, 120)));

  const startedAt = Date.now();
  for (let round = 1; round <= rounds; round += 1) {
    await new Promise((resolve) => {
      resolver = resolve;
      started = Date.now();
      firstTokenMs = null;
      child.stdin.write(
        `${JSON.stringify({ type: "user", message: { role: "user", content: `第 ${round} 轮：只回复一个字：好` } })}\n`,
      );
    });
  }
  child.stdin.end();
  const exit = await new Promise((resolve) => child.on("close", resolve));
  return {
    rounds: perRound,
    exit,
    stderrHead: stderr.join("").slice(0, 200) || null,
    wallMs: Date.now() - startedAt,
  };
}

/** 一组「只回复一个字」的 -p 冷启动。 */
async function coldSeries(label, env) {
  const runs = [];
  for (let round = 1; round <= ROUNDS; round += 1) {
    const run = await runPrint([], `${label}第 ${round} 轮：只回复一个字：好`, env);
    runs.push(run);
    console.log(
      `${label} ${round}/${ROUNDS}：总 ${run.totalMs}ms 首事件 ${run.firstEventMs}ms exit=${run.exit}`,
    );
  }
  return runs;
}

// ---------- 1) 冷启动 ×10：干净环境；再用继承终端环境跑一组对照 ----------

const coldRuns = await coldSeries("冷启动", CLEAN_ENV);
const coldInheritedRuns = await coldSeries("冷启动（继承终端环境）", INHERITED_ENV);

// ---------- 2) 常驻逐轮 ×10 ----------

const resident = await residentRounds(ROUNDS);
for (const [index, round] of resident.rounds.entries()) {
  console.log(`常驻 ${index + 1}/${ROUNDS}：总 ${round.totalMs}ms 首字 ${round.firstTokenMs}ms`);
}

// ---------- 3) --resume 恢复 ×10 ----------

const resumeRuns = [];
const base = coldRuns.find((run) => run.sessionId);
if (base?.sessionId) {
  for (let round = 1; round <= ROUNDS; round += 1) {
    const run = await runPrint(
      ["--resume", base.sessionId],
      `续接第 ${round} 轮：只回复一个字：好`,
    );
    resumeRuns.push(run);
    console.log(
      `--resume ${round}/${ROUNDS}：总 ${run.totalMs}ms 首事件 ${run.firstEventMs}ms exit=${run.exit}`,
    );
  }
} else {
  console.log("没有拿到 session_id，跳过 --resume 系列");
}

const summarize = (runs) => ({
  stats: stats(runs.map((run) => run.totalMs)),
  firstEvent: stats(runs.map((run) => run.firstEventMs ?? run.totalMs)),
  exits: runs.map((run) => run.exit),
});

const evidence = {
  rounds: ROUNDS,
  workspace: WORKSPACE,
  env: {
    // 干净环境记全部键；继承环境只记数量与 claude 相关的键名（值一律不记）。
    clean: { keys: Object.keys(CLEAN_ENV).sort(), PATH: CLEAN_ENV.PATH },
    inherited: {
      keyCount: Object.keys(INHERITED_ENV).length,
      claudeRelatedKeys: Object.keys(INHERITED_ENV)
        .filter((key) => /^(ANTHROPIC|CLAUDE)/.test(key))
        .sort(),
    },
  },
  cold: { ...summarize(coldRuns), sessionId: base?.sessionId ?? null },
  coldInherited: summarize(coldInheritedRuns),
  resident: {
    wallMs: resident.wallMs,
    exit: resident.exit,
    stderrHead: resident.stderrHead,
    total: stats(resident.rounds.map((round) => round.totalMs)),
    firstToken: stats(resident.rounds.map((round) => round.firstTokenMs ?? round.totalMs)),
  },
  resume: summarize(resumeRuns),
  finishedAt: new Date().toISOString(),
};
const path = writeEvidence("i", evidence);
console.log(
  `冷启动（干净环境）P50/P95：${evidence.cold.stats.p50}/${evidence.cold.stats.p95}ms；冷启动（继承终端环境）P50/P95：${evidence.coldInherited.stats.p50}/${evidence.coldInherited.stats.p95}ms；常驻 P50/P95：${evidence.resident.total.p50}/${evidence.resident.total.p95}ms；--resume P50/P95：${evidence.resume.stats.p50 ?? "n/a"}/${evidence.resume.stats.p95 ?? "n/a"}ms`,
);
console.log(`evidence: ${path}`);
