// @vitest-environment node
/**
 * v0.4.7 验收修复（AI 面板 lane）真窗口（Tauri / WebKit）取证：不是门禁的一部分。
 *
 * 应用由外面起，这里只做三件事：
 * 1. 起一个驱动服务（18010）：页面里的 devDrive 来取步骤、送结果；
 * 2. 走场景：技能条（260 档）、阅读态作用域（有 / 无文档会话）、目录树；
 * 3. 按窗口号截图（screencapture -l），读数落 JSON。
 *
 * 只在同时设了 V047_WINDOW=1、OVERFLOW_OUT_DIR、V047_PID（应用进程号，找窗口用）时跑。
 *
 * 怎么起（屏幕要开着：锁屏时 WKWebView 是 hidden，不渲染、rAF 不跑、screencapture 全黑）：
 *   1. 隔离数据目录：`~/Library/Application Support/com.netboss.paper-reader.v047ai/`
 *      （从 v047win 的 library.db + library/ 复制；chat_sessions 里插一条目录级、一条软件级、
 *      一条文献 1 的文档级会话，目录级更新时间最新——旧代码会自动挑开它）；
 *   2. 临时把 devDrive 挂到 index.html：`<script type="module" src="/src/__tests__/overflow/devDrive.ts">`
 *      （拍完 `git checkout index.html`）；
 *   3. `pnpm tauri dev --config '{"identifier":"com.netboss.paper-reader.v047ai"}'`；
 *   4. 窗口号：`swiftc /tmp/v047-windows.swift -o /tmp/v047-windows`；
 *   5. `V047_WINDOW=1 V047_PID=<pid> OVERFLOW_OUT_DIR=... npx vitest run 本文件`。
 */
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OUT_DIR } from "./harness";

const RUN = process.env.V047_WINDOW === "1" && OUT_DIR !== "" && process.env.V047_PID !== undefined;
const PID = Number(process.env.V047_PID ?? 0);
const PORT = 18010;
const WINDOWS = "/tmp/v047-windows";

interface Step {
  act: string;
  seq: number;
  [key: string]: unknown;
}

let server: Server | null = null;
const queue: Step[] = [];
// 页面里的 devDrive 把 seq 记在模块里，重开测试不会归零；用时间戳当起点，
// 保证新测试的第一步一定大于页面已经处理过的 seq。
let nextSeq = Date.now();
let pending: {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  seq: number;
} | null = null;
const waiters: Array<{ since: number; res: import("node:http").ServerResponse }> = [];

function startDrive() {
  server = createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === "/next") {
      const since = Number(url.searchParams.get("since") ?? "0");
      const ready = queue.find((step) => step.seq > since);
      if (ready) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(ready));
        return;
      }
      const waiter = { since, res };
      waiters.push(waiter);
      setTimeout(() => {
        const at = waiters.indexOf(waiter);
        if (at >= 0) {
          waiters.splice(at, 1);
          res.writeHead(200, { "content-type": "application/json" }).end("null");
        }
      }, 20_000);
      return;
    }
    if (url.pathname === "/result" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const payload = JSON.parse(body) as { seq: number; result: unknown; error?: string };
        if (pending && pending.seq === payload.seq) {
          const { resolve, reject } = pending;
          pending = null;
          if (payload.error) {
            reject(new Error(payload.error));
          } else {
            resolve(payload.result);
          }
        }
        res.writeHead(200).end("ok");
      });
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise<void>((resolve) => server!.listen(PORT, "127.0.0.1", resolve));
}

async function drive(step: Record<string, unknown>, timeoutMs = 90_000): Promise<unknown> {
  nextSeq += 1;
  const full = { ...step, seq: nextSeq } as Step;
  queue.push(full);
  for (const waiter of waiters.splice(0)) {
    const ready = queue.find((item) => item.seq > waiter.since);
    if (ready) {
      waiter.res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(ready));
    } else {
      waiters.push(waiter);
    }
  }
  return new Promise((resolve, reject) => {
    pending = { resolve, reject, seq: nextSeq };
    setTimeout(() => {
      if (pending && pending.seq === nextSeq) {
        pending = null;
        reject(new Error(`步骤超时：${JSON.stringify(step).slice(0, 120)}`));
      }
    }, timeoutMs);
  });
}

const code = (fn: (...args: never[]) => unknown, arg?: unknown) =>
  `return (${fn.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`;
const evalPage = <T>(fn: (...args: never[]) => T, arg?: unknown) =>
  drive({ act: "eval", code: code(fn, arg) }) as Promise<T>;
const waitFor = (fn: (...args: never[]) => unknown, arg?: unknown, timeoutMs = 30_000) =>
  drive({ act: "wait", code: code(fn, arg), timeoutMs });
const sleep = (ms: number) => drive({ act: "sleep", ms });
const click = (what: { testid?: string; selector?: string; text?: string; nth?: number }) =>
  drive({ act: "click", ...what });

/** 找到应用的那扇窗（按进程号），按窗口号截图。 */
function shot(name: string): string {
  const file = path.join(OUT_DIR, name);
  const list = execFileSync(WINDOWS, [String(PID)]).toString("utf8");
  const line = list.split("\n").find((item) => item.startsWith(`${PID}\t`));
  if (!line) {
    throw new Error(`找不到进程 ${PID} 的窗口：\n${list}`);
  }
  const windowId = line.split("\t")[1]!;
  execFileSync("screencapture", [`-l${windowId}`, "-x", file]);
  return file;
}

interface SkillChipReading {
  text: string;
  left: number;
  right: number;
  top: number;
  height: number;
  insideRow: boolean;
  textInsideChip: boolean;
  textLines: number;
}

interface SkillRowReading {
  win: { w: number; h: number };
  dockWidth: number;
  row: {
    left: number;
    right: number;
    clientWidth: number;
    scrollWidth: number;
    maxScroll: number;
    height: number;
    lines: number;
    paddingTop: number;
    paddingBottom: number;
    flexWrap: string;
  };
  chips: SkillChipReading[];
  panel: {
    chatScrollHeight: number;
    sendInsideWindow: boolean;
    composerInsideWindow: boolean;
  };
}

/** 技能条读数（整段送进页面跑）。 */
function readSkillRow(): SkillRowReading {
  const round = (value: number) => Math.round(value * 10) / 10;
  const row = document.querySelector(
    '[data-testid="research-skill-launcher"]',
  ) as HTMLElement | null;
  if (!row) {
    throw new Error("没有技能条：researchSkills 没加载出来，或不在 AI 助手标签");
  }
  const style = getComputedStyle(row);
  const box = row.getBoundingClientRect();
  const padLeft = parseFloat(style.paddingLeft);
  const padRight = parseFloat(style.paddingRight);
  const chips = Array.from(row.querySelectorAll(".skill-chip")) as HTMLElement[];
  const chipReadings = chips.map((chip) => {
    const chipBox = chip.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(chip);
    const textBox = range.getBoundingClientRect();
    return {
      text: chip.textContent?.trim() ?? "",
      left: round(chipBox.left),
      right: round(chipBox.right),
      top: round(chipBox.top),
      height: round(chipBox.height),
      insideRow:
        chipBox.left >= box.left + padLeft - 0.5 && chipBox.right <= box.right - padRight + 0.5,
      textInsideChip:
        textBox.left >= chipBox.left - 0.5 &&
        textBox.right <= chipBox.right + 0.5 &&
        textBox.top >= chipBox.top - 0.5 &&
        textBox.bottom <= chipBox.bottom + 0.5,
      textLines: range.getClientRects().length,
    };
  });
  const chatScroll = document.querySelector('[data-testid="chat-scroll"]');
  const send = document
    .querySelector('[data-testid="chat-send"], [data-testid="chat-stop"]')
    ?.getBoundingClientRect();
  const composer = document.querySelector(".panel-composer")?.getBoundingClientRect();
  const dock = document.querySelector('[data-testid="tool-dock"]');
  return {
    win: { w: window.innerWidth, h: window.innerHeight },
    dockWidth: dock ? round(dock.getBoundingClientRect().width) : 0,
    row: {
      left: round(box.left),
      right: round(box.right),
      clientWidth: row.clientWidth,
      scrollWidth: row.scrollWidth,
      maxScroll: row.scrollWidth - row.clientWidth,
      height: round(box.height),
      lines: new Set(chipReadings.map((chip) => chip.top)).size,
      paddingTop: parseFloat(style.paddingTop),
      paddingBottom: parseFloat(style.paddingBottom),
      flexWrap: style.flexWrap,
    },
    chips: chipReadings,
    panel: {
      chatScrollHeight: chatScroll ? round(chatScroll.getBoundingClientRect().height) : 0,
      sendInsideWindow: send !== undefined && send.bottom <= window.innerHeight && send.top >= 0,
      composerInsideWindow:
        composer !== undefined && composer.bottom <= window.innerHeight && composer.top >= 0,
    },
  };
}

interface ScopeReading {
  chip: string;
  options: string[];
  sessionNames: string[];
  sessionTags: string[];
  currentSession: string;
  emptyDocument: string;
  userMessages: number;
}

/** 阅读态作用域与历史会话读数（整段送进页面跑）。 */
function readScope(): ScopeReading {
  const text = (selector: string) => document.querySelector(selector)?.textContent?.trim() ?? "";
  const sessionRows = Array.from(
    document.querySelectorAll('[data-testid="session-list"] > li[data-session-id]'),
  );
  const current = document.querySelector(
    '[data-testid="session-list"] [aria-current="true"] .session-name',
  );
  return {
    chip: text('[data-testid="scope-chip"]'),
    options: Array.from(document.querySelectorAll(".scope-opt")).map((option) =>
      option.textContent?.replace(/\s+/g, " ").trim(),
    ),
    sessionNames: sessionRows.map((row) => row.querySelector(".session-name")?.textContent ?? ""),
    sessionTags: sessionRows.map((row) => row.querySelector(".session-tag")?.textContent ?? ""),
    currentSession: current?.textContent?.trim() ?? "",
    emptyDocument: text('[data-testid="chat-empty-document"]'),
    userMessages: document.querySelectorAll('[data-testid="chat-message-user"]').length,
  };
}

/** 展开右栏历史会话（默认收起）。 */
async function expandHistory(): Promise<void> {
  const open = await evalPage(() => !!document.querySelector('[data-testid="session-body"]'));
  if (!open) {
    await click({ testid: "session-toggle" });
    await sleep(250);
  }
}

/** 打开列表里的第 index 篇，等它出图。 */
async function openPaperByIndex(index: number): Promise<void> {
  await click({ testid: "scope-all" });
  await waitFor(() => !!document.querySelector('[data-testid="paper-table"]'));
  await evalPage((at: number) => {
    const row = document.querySelectorAll('[data-testid^="paper-row-"]')[at];
    (row?.querySelector(".cell-title") as HTMLElement | null)?.click();
    return true;
  }, index);
  await waitFor(
    () => !!document.querySelector('[data-testid^="pdf-page-"][data-rendered="true"]'),
    undefined,
    60_000,
  );
  await click({ testid: "toolbox-tab-ai" });
  await waitFor(
    () =>
      document.querySelectorAll('[data-testid="research-skill-launcher"] .skill-chip').length > 0,
  );
  await expandHistory();
  await sleep(300);
}

describe.skipIf(!RUN)("v0.4.7 验收修复：AI 面板真窗口（Tauri / WebKit）", () => {
  beforeAll(async () => {
    await startDrive();
  });
  afterAll(async () => {
    server?.close();
  });

  it(
    "技能条 260 档不横滚、名字整枚可见；阅读态目录级去掉、无文档会话空态；目录树不坏",
    { timeout: 180_000 },
    async () => {
      const readings: Record<string, unknown> = {};
      // 等驱动接上；上一次取证可能停在阅读态 / 文献列表，先关掉文献并回首页。
      await evalPage(() => {
        (document.querySelector('[data-testid="reader-close"]') as HTMLElement | null)?.click();
        return true;
      });
      await click({ testid: "sidebar-home-entry" });
      await waitFor(() => !!document.querySelector('[data-testid="home-view"]'), undefined, 60_000);
      // 把右栏设到 260 档（与浏览器取证同一做法：直接量这一档的真实排版；不重载页面，
      // 免得 reload 把 devDrive 的那一步结果一起带走）。
      await evalPage(() => {
        const dock = document.querySelector('[data-testid="tool-dock"]') as HTMLElement | null;
        if (dock) {
          dock.style.setProperty("width", "260px", "important");
          dock.style.setProperty("flex", "0 0 260px", "important");
        }
        return true;
      });
      await sleep(500);

      // 有文档会话的文献 1：打开的是文档级会话，目录级会话被滤掉。
      await openPaperByIndex(0);
      await sleep(500);
      const skill = await evalPage(readSkillRow);
      const documentScope = await evalPage(readScope);
      await click({ testid: "scope-chip" });
      await sleep(150);
      const documentMenu = await evalPage(readScope);
      await evalPage(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        return true;
      });
      readings.skill = skill;
      readings.documentScope = documentScope;
      readings.documentMenu = documentMenu;
      shot("v047-ai-tauri-skill-260.png");
      shot("v047-ai-tauri-reading-document.png");
      console.log(
        `[tauri 260] maxScroll=${skill.row.maxScroll} lines=${skill.row.lines} ` +
          `rowHeight=${skill.row.height} pad=${skill.row.paddingTop}/${skill.row.paddingBottom} ` +
          `chips=${skill.chips.map((chip) => `${chip.text}:${chip.insideRow ? "整" : "切"}/${chip.textInsideChip ? "字全" : "字切"}`).join(" ")} ` +
          `chat=${skill.panel.chatScrollHeight} send=${skill.panel.sendInsideWindow ? "在窗口里" : "出窗口"}\n` +
          `[tauri reading] chip=${documentScope.chip} current=${documentScope.currentSession} ` +
          `sessions=${documentScope.sessionNames.join("|")} tags=${documentScope.sessionTags.join("|")} ` +
          `options=${documentMenu.options.join(" / ")}`,
      );

      expect(skill.row.maxScroll).toBe(0);
      expect(skill.row.paddingTop).toBe(8);
      expect(skill.row.paddingBottom).toBe(8);
      expect(skill.chips).toHaveLength(5);
      for (const chip of skill.chips) {
        expect(chip.insideRow).toBe(true);
        expect(chip.textInsideChip).toBe(true);
      }
      expect(skill.panel.chatScrollHeight).toBeGreaterThan(120);
      expect(skill.panel.sendInsideWindow).toBe(true);
      expect(skill.panel.composerInsideWindow).toBe(true);
      expect(documentScope.chip).toContain("文档级");
      expect(documentScope.currentSession).toContain("这篇文献的会话");
      expect(documentScope.sessionNames.some((name) => name.includes("目录级会话"))).toBe(false);
      expect(documentScope.sessionTags).toContain("文档级");
      expect(documentScope.sessionTags).toContain("软件级");
      expect(documentMenu.options).toHaveLength(2);
      expect(documentMenu.options.join(" ")).not.toContain("目录级");
      expect(documentMenu.options[0]).toContain("文档级 · 本文件");
      expect(documentMenu.options[1]).toContain("软件级 · 全部文献");

      // 没有文档会话的文献 2：空态；目录级滤掉，软件级留着但不自动打开。
      await click({ testid: "reader-close" });
      await click({ testid: "sidebar-home-entry" });
      await waitFor(() => !!document.querySelector('[data-testid="home-view"]'));
      await openPaperByIndex(3);
      const emptyScope = await evalPage(readScope);
      readings.emptyScope = emptyScope;
      shot("v047-ai-tauri-reading-empty.png");
      console.log(
        `[tauri empty] chip=${emptyScope.chip} current=${emptyScope.currentSession} ` +
          `empty="${emptyScope.emptyDocument}" sessions=${emptyScope.sessionNames.join("|")} ` +
          `tags=${emptyScope.sessionTags.join("|")} messages=${emptyScope.userMessages}`,
      );
      expect(emptyScope.chip).toContain("文档级");
      expect(emptyScope.currentSession).toBe("");
      expect(emptyScope.emptyDocument).toContain("这篇文献还没有会话");
      expect(emptyScope.userMessages).toBe(0);
      expect(emptyScope.sessionNames.some((name) => name.includes("目录级会话"))).toBe(false);
      expect(emptyScope.sessionNames.some((name) => name.includes("软件级会话"))).toBe(true);

      // 目录树回归：节点还在，点目录行能选中、树不坏。
      await click({ testid: "reader-close" });
      await click({ testid: "sidebar-home-entry" });
      await waitFor(() => !!document.querySelector('[data-testid="home-view"]'));
      const treeNames = await evalPage(() =>
        Array.from(document.querySelectorAll('[data-testid^="collection-node-"] .node-name')).map(
          (node) => node.textContent?.trim() ?? "",
        ),
      );
      await click({ testid: "collection-node-1" });
      await sleep(300);
      const treeAfter = await evalPage(() => ({
        tree: document.querySelectorAll('[data-testid^="collection-node-"]').length,
        papers: document.querySelectorAll('[data-testid^="tree-paper-"]').length,
      }));
      await click({ testid: "scope-all" });
      await sleep(300);
      shot("v047-ai-tauri-tree.png");
      readings.tree = { treeNames, treeAfter };
      console.log(`[tauri tree] names=${treeNames.join("|")} after=${JSON.stringify(treeAfter)}`);
      expect(treeNames.length).toBeGreaterThanOrEqual(2);
      expect(treeAfter.tree).toBeGreaterThanOrEqual(2);
      expect(treeAfter.papers).toBeGreaterThan(0);

      writeFileSync(
        path.join(OUT_DIR, "v047-ai-tauri-readings.json"),
        JSON.stringify(readings, null, 2),
      );
    },
  );
});
