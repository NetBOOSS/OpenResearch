// @vitest-environment node
/**
 * 会话权限四档（三期 R5-A/A4，owner 验收意见 18）在联调桥上实测，每档一条：真实前端 + 真实命令
 * 本体 + 真 sidecar（pi）+ 临时库 + 本地假上游（模型请求不出本机）。只在设了 PAPER_READER_BRIDGE
 * 时才真跑，平时是一条跳过。
 *
 * 每一档走同一条路：首页发一句话进聊天视图（新会话）→ 头部的权限菜单换到这一档 → 依次让助手
 * 调三个工具（append_note / import_papers / search_academic；假上游按用户文本里的记号回工具调用），
 * 看执行前有没有弹确认框、读者答了之后工具拿到什么结果。矩阵（桥在 needs_confirmation 里）：
 *
 *   工具               请求批准  接受编辑  替我批准  完全访问
 *   append_note        问        自动      自动      自动
 *   import_papers      问        问        自动      自动
 *   search_academic    问        问        问        自动
 *
 * ⚠「完全访问」那一档的联网检索会真的出网一次（OpenAlex 公开 API，固定的检索词 attention is all
 * you need，要 3 条）：闸直接放行，sidecar 真的去检索——这是应用平时的正常行为，也正是这一档
 * 与「替我批准」的分别。没法把它拦在本机：sidecar 是在干净环境里起的（sidecar/mod.rs 的
 * spawn_child 不继承主应用的环境变量，代理环境变量传不进去）。没网的时候这一步以「检索失败」
 * 收尾，用例照样算过——要证明的是「没有弹框、走到了检索」，不是检索一定成功。别的三档都是
 * 弹框后取消，不出网。
 *
 * 每档三个工具走完之后，「替我批准」「完全访问」两档再点一下提示条上的「收回」：提示条没了、
 * 按钮换回「请求批准」、库里记的是 ask；「替我批准」那一档接着再存一次笔记，这次执行前会先问
 * ——收回是真的收回了（「完全访问」那一档不再多跑一轮工具，免得又出一次网）。
 *
 * 用例之间有先后（按顺序跑、别并发）。临时库里要先有一篇 1 号文献（本文件开头导入样本 PDF），
 * append_note 写的才是它。
 * 环境变量：PAPER_READER_BRIDGE、OVERFLOW_OUT_DIR（存证目录）。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { BRIDGE, OUT_DIR, VIEWPORT, launchBrowser, shot, startVite, waitFor } from "./harness";
import { waitForStableText } from "./views";

const tid = (id: string) => `[data-testid="${id}"]`;

type Level = "ask" | "accept_edits" | "approve_for_me" | "full_access";
type ToolKey = "note" | "import" | "search";
/** 这一档下这个工具怎么走：null = 不弹框自动通过；allow / deny = 弹框之后这次怎么答。 */
type Decision = "allow" | "deny" | null;

const LABELS: Record<Level, string> = {
  ask: "请求批准",
  accept_edits: "接受编辑",
  approve_for_me: "替我批准",
  full_access: "完全访问",
};

const TOOLS: Record<ToolKey, { tool: string; marker: string; message: string }> = {
  note: {
    tool: "append_note",
    marker: "TOOLNOTE",
    message: "TOOLNOTE 请把第 4 页的实验设置要点记成笔记",
  },
  import: {
    tool: "import_papers",
    marker: "TOOLIMPORT",
    message: "TOOLIMPORT 把刚找到的那篇论文入库",
  },
  search: {
    tool: "search_academic",
    marker: "TOOLSEARCH",
    message: "TOOLSEARCH 帮我查一下 attention is all you need 的相关文献",
  },
};

/** 矩阵（与 bridge/tools.rs 的 needs_confirmation 一致）。 */
const PLAN: Record<Level, Record<ToolKey, Decision>> = {
  ask: { note: "allow", import: "allow", search: "deny" },
  accept_edits: { note: null, import: "deny", search: "deny" },
  approve_for_me: { note: null, import: null, search: "deny" },
  full_access: { note: null, import: null, search: null },
};

interface StoredToolCall {
  name: string;
  ok: boolean | null;
  brief: string;
  detail: string;
}

interface MessageRow {
  id: number;
  role: string;
  content: string;
  toolCalls: string;
}

interface SessionRow {
  id: number;
  title: string;
}

interface TurnReading {
  tool: string;
  /** 执行前弹没弹确认框。 */
  prompted: boolean;
  /** 弹了的话，框上的字。 */
  dialog?: { kind: string; title: string; body: string };
  /** 这次怎么答的（自动通过记 auto）。 */
  answered: "allow" | "deny" | "auto";
  /** 工具拿到的结果（库里记的卡片）。 */
  result: { ok: boolean | null; brief: string; detail: string };
}

/** 提示条上点了「收回」之后：界面与库里都退回「请求批准」。 */
interface RevokeReading {
  bannerShown: boolean;
  buttonLabel: string;
  /** 库里这个会话记的档：收回记的是 ask（不再是「跟默认档」的空）。 */
  storedPermission: string | null;
  /** 「替我批准」那一档收回之后再存一次笔记：这次要先问。 */
  noteAfterRevoke?: TurnReading;
}

const FIXTURE_PDF = path.resolve(process.cwd(), "src-tauri/tests/fixtures/1706.03762.pdf");

/** 自动放行的那次联网检索走到了哪一步：检索到了（OpenAlex 回了结果）/ 检索失败（没网）。 */
function searchOutcome(detail: string): string {
  if (/OpenAlex 检索「/.test(detail)) return "检索到了";
  if (detail.includes("检索失败")) return "检索失败（没走到结果）";
  return "没走到检索这一步";
}

if (!BRIDGE) {
  it.skip("权限四档的桥实测需要联调桥（设 PAPER_READER_BRIDGE 才跑，见文件头）", () => {});
} else {
  /** 读数都攒在这里，收尾时写成一份 JSON（报告里的句子由它生成）。 */
  const readings: Record<string, unknown> = {};
  const browser: Browser | null = await launchBrowser();

  /** 直接问联调桥（和页面走的是同一套命令本体），取最终结果；失败抛它报的那句话。 */
  async function callBridge<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    const response = await fetch(`${BRIDGE}/invoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cmd, args }),
    });
    // 桥按 chunked 回：去掉长度行，取最后那条非事件的 JSON。
    const final = (await response.text())
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !/^[0-9a-f]+$/i.test(line))
      .map((line) => JSON.parse(line) as { type?: string; value?: T; error?: string })
      .find((message) => message.type !== "event");
    if (!final || final.type === "err") {
      throw new Error(`${cmd} 失败：${final?.error ?? "没有结果"}`);
    }
    return final.value as T;
  }

  /** 新开一个页面（首页）。 */
  async function openPage(): Promise<Page> {
    if (!browser) throw new Error("浏览器没起来");
    const context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      locale: "zh-CN",
    });
    const page = await context.newPage();
    await page.goto(
      `${String(readings.base)}smoke-bridge.html?bridge=${encodeURIComponent(BRIDGE)}`,
      {
        waitUntil: "load",
      },
    );
    await waitFor(page, "首页", () => !!document.querySelector('[data-testid="home-view"]'));
    return page;
  }

  /** 首页发一句话进聊天视图，等回答流完。 */
  async function enterChat(page: Page, seed: string): Promise<void> {
    await page.locator(tid("home-input")).fill(seed);
    await page.locator(tid("home-send")).click();
    await waitFor(page, "聊天视图", () => !!document.querySelector('[data-testid="chat-view"]'));
    await waitForStableText(page, '[data-testid="chat-scroll"]', "回答", 1500);
  }

  /** 标题里带这几个字的会话里最新的一个（同一个桥上重跑过的话旧会话还在）。 */
  async function newestSession(titlePart: string): Promise<SessionRow> {
    const sessions = await callBridge<SessionRow[]>("list_chat_sessions", { paperId: null });
    const newest = sessions
      .filter((item) => item.title.includes(titlePart))
      .sort((a, b) => b.id - a.id)[0];
    if (!newest) throw new Error(`库里没有标题带「${titlePart}」的会话`);
    return newest;
  }

  const messagesOf = async (sessionId: number): Promise<MessageRow[]> =>
    callBridge<MessageRow[]>("list_chat_messages", { sessionId });

  /** 这个会话最后一条助手的回答里，某个工具的那张卡片（没有就 undefined）。 */
  async function lastToolCall(
    sessionId: number,
    tool: string,
  ): Promise<StoredToolCall | undefined> {
    const messages = await messagesOf(sessionId);
    const last = [...messages].reverse().find((message) => message.role === "assistant");
    if (!last) return undefined;
    const calls = JSON.parse(last.toolCalls || "[]") as StoredToolCall[];
    return calls.find((call) => call.name === tool);
  }

  /**
   * 等这一轮收尾：发送钮先变成「停止」再变回来；库里最后那条助手回答有正文、卡片都有了结果。
   * （只等「字不再变」不够：自动通过的工具要跑好几秒，那段时间界面上的字是不变的。）
   */
  async function waitTurnDone(page: Page, sessionId: number): Promise<void> {
    await waitFor(
      page,
      "这一轮开始（发送钮变成停止）",
      () => !!document.querySelector('[data-testid="chat-stop"]'),
      { timeout: 30_000 },
    );
    await waitFor(
      page,
      "这一轮收尾（停止钮变回发送）",
      () => !document.querySelector('[data-testid="chat-stop"]'),
      { timeout: 180_000 },
    );
    const deadline = Date.now() + 30_000;
    for (;;) {
      const messages = await messagesOf(sessionId);
      const last = [...messages].reverse().find((message) => message.role === "assistant");
      const calls = last ? (JSON.parse(last.toolCalls || "[]") as StoredToolCall[]) : [];
      if (last && last.content.trim() !== "" && calls.every((call) => call.ok !== null)) {
        break;
      }
      if (Date.now() > deadline) throw new Error("等「库里这一轮的回答写完了」超时（30000 ms）");
      await page.waitForTimeout(200);
    }
    await page.waitForTimeout(500);
  }

  /**
   * 页面里派一个观察员盯着确认框：这一轮里它出现过几次、上面写的什么。自动通过的那几档
   * 靠它证明「整轮都没有弹过框」，不是「弹了又自己关了」。
   */
  async function armDialogWatch(page: Page): Promise<void> {
    await page.evaluate(() => {
      const state = { seen: 0, live: false, texts: [] as string[] };
      (window as unknown as { __PERM_WATCH__: typeof state }).__PERM_WATCH__ = state;
      const observer = new MutationObserver(() => {
        const dialog = document.querySelector('[data-testid="permission-dialog"]');
        if (dialog && !state.live) {
          state.live = true;
          state.seen += 1;
          state.texts.push(dialog.textContent ?? "");
        } else if (!dialog) {
          state.live = false;
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
  }

  const dialogWatch = (page: Page) =>
    page.evaluate(() => {
      const state = (window as unknown as { __PERM_WATCH__: { seen: number } }).__PERM_WATCH__;
      return state?.seen ?? 0;
    });

  /** 确认框上现在的字（没弹返回 null）。 */
  const dialogText = (page: Page) =>
    page.evaluate(() => {
      const dialog = document.querySelector('[data-testid="permission-dialog"]');
      if (!dialog) return null;
      const text = (selector: string) =>
        document
          .querySelector(`[data-testid="permission-dialog"] ${selector}`)
          ?.textContent?.trim() ?? "";
      return {
        kind: text('[data-testid="permission-kind"]'),
        title: dialog.querySelector(".permission-title")?.textContent?.trim() ?? "",
        body: text('[data-testid="permission-body"]'),
      };
    });

  describe.skipIf(browser === null)("会话权限四档 · 联调桥", () => {
    let vite: Awaited<ReturnType<typeof startVite>> | null = null;

    beforeAll(async () => {
      vite = await startVite();
      readings.base = vite.base;
      // 临时库里先有一篇 1 号文献：append_note（fake_upstream.py 的 TOOLNOTE 记号）写的是它。
      const imported = await callBridge<Array<{ title?: string } | string>>("import_pdfs", {
        paths: [FIXTURE_PDF],
        targetCollection: null,
      });
      const papers = await callBridge<Array<{ id: number; title: string }>>("list_papers", {
        scope: { kind: "all" },
      });
      readings.library = { papers: papers.map((paper) => [paper.id, paper.title]), imported };
      if (!papers.some((paper) => paper.id === 1)) {
        throw new Error(`临时库里没有 1 号文献，append_note 会写不进去：${JSON.stringify(papers)}`);
      }
    }, 60_000);

    afterAll(async () => {
      await browser?.close();
      await vite?.server.close();
      if (OUT_DIR) {
        await writeFile(
          path.join(OUT_DIR, "permissionflow.json"),
          JSON.stringify(readings, null, 2),
        );
      }
    });

    /** 发一句带记号的话，让助手调一个工具；按这一档应该的样子核对，返回这一条的读数。 */
    async function runToolTurn(
      page: Page,
      sessionId: number,
      level: Level,
      key: ToolKey,
      decision: Decision,
    ): Promise<TurnReading> {
      const { tool, message } = TOOLS[key];
      await armDialogWatch(page);
      await page.locator(tid("chat-input")).fill(message);
      await page.locator(tid("chat-send")).click();

      let dialog: TurnReading["dialog"];
      if (decision !== null) {
        await waitFor(
          page,
          `${LABELS[level]} · ${tool} 的确认框`,
          () => !!document.querySelector('[data-testid="permission-dialog"]'),
          { timeout: 150_000 },
        );
        dialog = (await dialogText(page)) ?? undefined;
        if (OUT_DIR) {
          await shot(page, `permissionflow-${level}-${key}-dialog.png`);
        }
        await page
          .locator(tid(decision === "allow" ? "permission-allow" : "permission-deny"))
          .click();
      }
      await waitTurnDone(page, sessionId);

      const seen = await dialogWatch(page);
      const call = await lastToolCall(sessionId, tool);
      const reading: TurnReading = {
        tool,
        prompted: seen > 0,
        dialog,
        answered: decision ?? "auto",
        result: {
          ok: call?.ok ?? null,
          brief: call?.brief ?? "(没有这张卡片)",
          detail: call?.detail ?? "",
        },
      };
      if (decision === null) {
        expect(seen, `${LABELS[level]}：${tool} 不该弹确认框`).toBe(0);
        expect(call, `${LABELS[level]}：${tool} 的卡片`).toBeDefined();
        expect(call?.ok, `${LABELS[level]}：${tool} 自动通过后的结果`).toBe(true);
        if (key !== "search") {
          // 自动通过的写工具在结果里注明「这次没有弹确认框，读者没有逐条确认」。
          expect(
            call?.detail ?? "",
            `${LABELS[level]}：${tool} 的结果里要有自动通过的说明`,
          ).toContain("这次没有弹确认框");
        }
        if (OUT_DIR) {
          // 把最后一张工具卡片点开：界面上就能看到结果（自动通过的那句注明写在里面），截图留证。
          const toggle = page.locator(tid("tool-call-0")).last();
          await toggle.click();
          const shown = await page.locator(tid("tool-call-detail")).last().innerText();
          expect(shown.replace(/\s+/g, " ").slice(0, 30)).toBe(
            reading.result.detail.replace(/\s+/g, " ").slice(0, 30),
          );
          await shot(page, `permissionflow-${level}-${key}-auto.png`);
          await toggle.click();
        }
      } else {
        expect(seen, `${LABELS[level]}：${tool} 该弹一次确认框`).toBe(1);
        expect(dialog?.kind, `${LABELS[level]}：${tool} 确认框的类型`).not.toBe("");
        if (decision === "deny") {
          const declined = key === "search" ? "读者没有同意这次联网检索" : "读者没有同意";
          expect(call?.detail ?? "", `${LABELS[level]}：${tool} 被拒后的结果`).toContain(declined);
        }
      }
      return reading;
    }

    for (const level of Object.keys(LABELS) as Level[]) {
      it(`${LABELS[level]}（${level}）：三个工具执行前要不要问读者`, async () => {
        const page = await openPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        try {
          // 首页发一句话 → 聊天视图里的新会话（标题取第一句话）。
          await enterChat(page, `A4 ${LABELS[level]}档实测`);
          const session = await newestSession(`A4 ${LABELS[level]}档实测`);
          const sessionId = session.id;

          // 头部的权限菜单：点开（选中的是默认的请求批准）→ 选这一档。
          await page.locator(tid("permission-menu-toggle")).click();
          await waitFor(
            page,
            "权限菜单",
            () => !!document.querySelector('[data-testid="permission-menu"]'),
          );
          await page.waitForTimeout(300);
          // 换之前先留一张：选中的还是默认的「请求批准」。
          await shot(page, `permissionflow-${level}-menu-before.png`);
          await page.locator(tid(`permission-option-${level}`)).click();
          await waitFor(
            page,
            "按钮上换成这一档",
            (label: string) =>
              document.querySelector('[data-testid="permission-current"]')?.textContent === label,
            { arg: LABELS[level] },
          );
          // 再点开：选中的圆点与琥珀色落在这一档上。
          await page.locator(tid("permission-menu-toggle")).click();
          await waitFor(
            page,
            "权限菜单（换档后再点开）",
            (label: string) =>
              document
                .querySelector(`[data-testid="permission-option-${label}"]`)
                ?.getAttribute("aria-checked") === "true",
            { arg: level },
          );
          await page.waitForTimeout(200);
          const menuOpen = await shot(page, `permissionflow-${level}-menu.png`);
          await page.keyboard.press("Escape");
          await waitFor(
            page,
            "权限菜单收起",
            () => !document.querySelector('[data-testid="permission-menu"]'),
          );
          // 库里这个会话记下了这一档（请求批准 = 跟默认档，记成空）。
          const stored = (
            await callBridge<SessionRow[]>("list_chat_sessions", { paperId: null })
          ).find((item) => item.id === sessionId);
          const bannerShown = (await page.locator(tid("permission-banner")).count()) > 0;
          const bannerText = bannerShown
            ? await page.locator(tid("permission-banner-text")).innerText()
            : "";
          if (OUT_DIR && bannerShown) {
            await shot(page, `permissionflow-${level}-banner.png`);
          }

          const turns: Record<ToolKey, TurnReading> = {
            note: await runToolTurn(page, sessionId, level, "note", PLAN[level].note),
            import: await runToolTurn(page, sessionId, level, "import", PLAN[level].import),
            search: await runToolTurn(page, sessionId, level, "search", PLAN[level].search),
          };
          if (OUT_DIR) {
            await page.screenshot({ path: path.join(OUT_DIR, `permissionflow-${level}-chat.png`) });
          }
          const final = (
            await callBridge<SessionRow[]>("list_chat_sessions", { paperId: null })
          ).find((item) => item.id === sessionId);

          readings[level] = {
            sessionId,
            sessionTitle: session.title,
            storedPermission:
              (stored as { permission?: string | null } | undefined)?.permission ?? null,
            finalPermission:
              (final as { permission?: string | null } | undefined)?.permission ?? null,
            menuOpen,
            bannerShown,
            bannerText,
            turns,
          };

          // 自动通过的两档有常驻提示条：上面的「收回」把本会话退回「请求批准」（任务书：界面
          // 常驻提示条可一键收回）。界面上提示条没了、按钮换回去，库里记的是 ask。
          let afterRevoke: RevokeReading | null = null;
          if (bannerShown) {
            await page.locator(tid("permission-revoke")).click();
            await waitFor(
              page,
              "提示条收起",
              () => !document.querySelector('[data-testid="permission-banner"]'),
            );
            await waitFor(
              page,
              "按钮上换回请求批准",
              () =>
                document.querySelector('[data-testid="permission-current"]')?.textContent ===
                "请求批准",
            );
            await page.waitForTimeout(600);
            const revoked = (
              await callBridge<SessionRow[]>("list_chat_sessions", { paperId: null })
            ).find((item) => item.id === sessionId);
            afterRevoke = {
              bannerShown: (await page.locator(tid("permission-banner")).count()) > 0,
              buttonLabel:
                (await page.locator(tid("permission-current")).textContent())?.trim() ?? "",
              storedPermission:
                (revoked as { permission?: string | null } | undefined)?.permission ?? null,
            };
            if (OUT_DIR) {
              await shot(page, `permissionflow-${level}-revoked.png`);
            }
            // 收回之后桥按新档办：「替我批准」那一档再存一次笔记，这次执行前要先问，
            // 卡片上也不再写「这次没有弹确认框」。
            if (level === "approve_for_me") {
              afterRevoke.noteAfterRevoke = await runToolTurn(
                page,
                sessionId,
                level,
                "note",
                "allow",
              );
              expect(afterRevoke.noteAfterRevoke.prompted).toBe(true);
              expect(afterRevoke.noteAfterRevoke.result.ok).toBe(true);
              expect(afterRevoke.noteAfterRevoke.result.detail).not.toContain("这次没有弹确认框");
            }
            expect(afterRevoke.bannerShown).toBe(false);
            expect(afterRevoke.buttonLabel).toBe("请求批准");
            expect(afterRevoke.storedPermission).toBe("ask");
          }
          (readings[level] as { afterRevoke: RevokeReading | null }).afterRevoke = afterRevoke;

          // 自动通过的档有常驻提示条，别的档没有。
          expect(bannerShown).toBe(level === "approve_for_me" || level === "full_access");
          // 会话上记的档：请求批准是默认档，记成空；别的档原样记着。
          expect((stored as { permission?: string | null } | undefined)?.permission ?? null).toBe(
            level === "ask" ? null : level,
          );
          expect(errors).toEqual([]);
        } finally {
          // 写操作的确认框还开着就先拒掉，别给后面留一个挂着工具的会话。
          const deny = page.locator(tid("permission-deny"));
          if ((await deny.count()) > 0) {
            await deny.click({ timeout: 2_000 }).catch(() => undefined);
          }
          await page.context().close();
        }
      }, 600_000);
    }

    it("四档的读数合起来就是矩阵", () => {
      const matrix = (Object.keys(LABELS) as Level[]).map((level) => {
        const turns = (readings[level] as { turns: Record<ToolKey, TurnReading> }).turns;
        return {
          level,
          note: `${turns.note.prompted ? "问" : "自动"}→${turns.note.result.ok === true ? "成" : "败"}`,
          import: `${turns.import.prompted ? "问" : "自动"}→${turns.import.result.ok === true ? "成" : "败"}`,
          search: turns.search.prompted
            ? `问→${turns.search.answered}`
            : `自动→${searchOutcome(turns.search.result.detail)}`,
        };
      });
      readings.matrix = matrix;
      expect(
        matrix.map((row) => [
          row.level,
          row.note.startsWith("问"),
          row.import.startsWith("问"),
          row.search.startsWith("问"),
        ]),
      ).toStrictEqual([
        ["ask", true, true, true],
        ["accept_edits", false, true, true],
        ["approve_for_me", false, false, true],
        ["full_access", false, false, false],
      ]);
      // 「完全访问」的联网检索：没有弹框，闸放行之后 sidecar 真的走到了检索那一步——检索到了
      // （OpenAlex 回了结果）或者因为没网检索失败都算；不算的是被闸拦下时那句「读者没有同意」。
      const full = (readings.full_access as { turns: Record<ToolKey, TurnReading> }).turns.search;
      expect(full.prompted).toBe(false);
      expect(full.result.detail).not.toContain("读者没有同意");
      expect(["检索到了", "检索失败（没走到结果）"]).toContain(searchOutcome(full.result.detail));
    });
  });
}
