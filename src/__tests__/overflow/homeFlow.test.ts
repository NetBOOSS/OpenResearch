// @vitest-environment node
/**
 * 首页全流程在联调桥上实测（三期 R4 收尾轮 / 验收 6）：真实前端 + 真实命令本体 + 临时库 +
 * 本地假上游（OpenAI 兼容，不联网）。只在设了 PAPER_READER_BRIDGE 时才真跑，平时是一条跳过。
 *
 * - 带附件：输入意图 → 加附件（芯片变「目录级 · 本目录」）→ 发送 → 模型起目录名 → 可改的
 *   确认框 → 确定 → 建目录 + 导入（含重复跳过）→ 目录级会话 + 回答 → 落进聊天视图
 *   （R5-A/A1：右栏工具箱隐藏），导入结果那一句话显示在聊天视图顶部（可关掉）。
 * - 目录名的几种情形：超长（Rust 收口）、带引号（清洗）、空串、调用失败；确认框取消 = 整单取消。
 * - 不带附件：头脑风暴 → 软件级会话，同样落进聊天视图。
 * - 关掉页面再开（模拟退出再打开）：目录、会话都还在——会话列在右栏 AI 助手的历史会话区
 *   （R5-A/A2：左栏「科研对话」分组删了，这里是应用里唯一的一份列表），点一条进聊天视图。
 *
 * 依赖假上游按用户文本里的记号分支（fake-upstream.py）：带 LONG 回超长名、QUOTE 回带引号的
 * 名、EMPTY 回空串、FAIL 回 HTTP 500，其余回「注意力机制」。
 *
 * 环境变量：PAPER_READER_BRIDGE、OVERFLOW_OUT_DIR（存证目录）、OVERFLOW_ATTACHMENTS
 * （竖线分隔三个文件：前两个没入库，第三个是已经入库过的同一篇的副本，用来验重复跳过）。
 * 第一条用例要在新铺的库上跑（附件里前两个文件还没入库），否则「导入 2 篇，重复跳过 1 篇」
 * 的数会对不上。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { BRIDGE, OUT_DIR, launchBrowser, openApp, shot, startVite, waitFor } from "./harness";
import { ensureHistoryOpen, waitForStableText } from "./views";

const tid = (id: string) => `[data-testid="${id}"]`;

interface ChatSessionRecord {
  id: number;
  paperId: number | null;
  kind: string;
  title: string;
  scope: string;
  collectionId: number | null;
}

interface CollectionRecord {
  id: number;
  name: string;
  parentId: number | null;
}

interface PaperRow {
  id: number;
  collectionId: number | null;
  title: string;
}

interface MessageRow {
  role: string;
  content: string;
  backend?: string | null;
}

const chars = (text: string) => [...text].length;

/** 直接问联调桥（和页面走的是同一套命令本体），取最终结果。 */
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

if (!BRIDGE) {
  it.skip("首页全流程需要联调桥（设 PAPER_READER_BRIDGE 才跑，见文件头）", () => {});
} else {
  const ATTACHMENTS = (process.env.OVERFLOW_ATTACHMENTS ?? "").split("|").filter(Boolean);
  /** 读数都攒在这里，收尾时写成一份 JSON（报告里的句子由它生成）。 */
  const readings: Record<string, unknown> = {};
  const browser: Browser | null = await launchBrowser();

  const textOf = (page: Page, id: string) => page.locator(tid(id)).first().innerText();

  /** 等助手的回答写完（先有消息，再等字不再变）。 */
  async function waitAnswer(page: Page): Promise<string> {
    await waitFor(
      page,
      "助手消息",
      () => !!document.querySelector('[data-testid="chat-message-assistant"]'),
    );
    await waitForStableText(page, '[data-testid="chat-scroll"]', "回答写完", 1500);
    await page.waitForTimeout(400);
    return page.locator(tid("chat-scroll")).innerText();
  }

  /** 一组会话行的文字（标题 + 作用域徽标）。 */
  const sessionRows = (page: Page, selector: string) =>
    page.evaluate(
      (sel: string) =>
        [...document.querySelectorAll(sel)].map((el) =>
          (el.textContent ?? "").replace(/\s+/g, " ").trim(),
        ),
      selector,
    );

  /** 右栏 AI 助手「历史会话」里现在有哪些会话（R5-A/A2 起应用里唯一的一份会话列表）。 */
  const panelSessions = (page: Page) =>
    sessionRows(page, '[data-testid="ai-panel"] [data-testid="session-select"]');

  /** 聊天视图里右栏藏着：打开头部的会话菜单读一遍再关掉。 */
  async function menuSessions(page: Page): Promise<string[]> {
    await page.locator(tid("chat-sessions-toggle")).click();
    await page.waitForSelector('.sessions-menu [data-testid="session-select"]');
    const rows = await sessionRows(page, '.sessions-menu [data-testid="session-select"]');
    await shot(page, "homeflow-sessions-menu.png");
    await page.keyboard.press("Escape");
    await page.locator(".sessions-menu").waitFor({ state: "detached" });
    return rows;
  }

  const sidebarCollections = (page: Page) =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-testid^="collection-node-"]')].map((el) =>
        (el.textContent ?? "").replace(/\s+/g, " ").trim(),
      ),
    );

  describe.skipIf(browser === null)("首页全流程 · 联调桥", () => {
    let base = "";

    beforeAll(async () => {
      const vite = await startVite();
      base = vite.base;
      (readings as { vite?: unknown }).vite = vite.server;
    }, 60_000);

    afterAll(async () => {
      await browser?.close();
      const vite = (readings as { vite?: { close: () => Promise<void> } }).vite;
      delete readings.vite;
      await vite?.close();
      if (OUT_DIR) {
        await writeFile(path.join(OUT_DIR, "homeflow.json"), JSON.stringify(readings, null, 2));
      }
    });

    async function open(): Promise<Page> {
      if (!browser) throw new Error("浏览器没起来");
      const { page } = await openApp(browser, base, "bridge");
      await waitFor(page, "首页", () => !!document.querySelector('[data-testid="home-view"]'));
      return page;
    }

    /** 首页输入意图、加附件、发送，等确认框出来；返回首页芯片和框里的目录名。 */
    async function sendWithAttachments(page: Page, intent: string, files: string[]) {
      await page.locator(tid("home-input")).fill(intent);
      // 浏览器里没有系统文件框：把「附件」背后的选择框换成给定路径。
      await page.evaluate((paths) => {
        const internals = (
          window as unknown as { __TAURI_INTERNALS__: { invoke: (...a: unknown[]) => unknown } }
        ).__TAURI_INTERNALS__;
        const original = internals.invoke.bind(internals);
        internals.invoke = (...args: unknown[]) =>
          args[0] === "plugin:dialog|open" ? Promise.resolve(paths) : original(...args);
      }, files);
      await page.locator(tid("home-attach")).click();
      await waitFor(
        page,
        "附件 chips",
        (count: number) =>
          document.querySelectorAll('[data-testid="attach-chips"] .chip-file').length === count,
        { arg: files.length },
      );
      const scope = await textOf(page, "home-scope");
      await page.locator(tid("home-send")).click();
      await waitFor(
        page,
        "目录名确认框",
        () => !!document.querySelector('[data-testid="home-name-confirm"]'),
      );
      const suggested = await page.locator(tid("home-dir-name")).inputValue();
      return { scope, suggested };
    }

    it("带附件：建目录 + 导入（含重复跳过）+ 目录级会话 + 芯片 = 目录级", async () => {
      const page = await open();
      try {
        const before = await callBridge<CollectionRecord[]>("list_collections");
        const intent = "帮我梳理知识图谱补全的最新方法，重点看 2024 年之后的综述";
        const { scope, suggested } = await sendWithAttachments(page, intent, ATTACHMENTS);
        await shot(page, "homeflow-1-confirm.png");

        // 目录名可改：改成自己的名字再确定。
        const edited = "知识图谱补全综述";
        await page.locator(tid("home-dir-name")).fill(edited);
        await page.locator(tid("home-dir-ok")).click();
        // 确定之后：建目录 → 导入（真实解析管线）→ 建会话发送 → 落进聊天视图（R5-A/A1）。
        // 导入结果那一句话显示在聊天视图顶部；成没成都先记下来再断言。
        const confirmedAt = Date.now();
        await waitFor(
          page,
          "聊天视图",
          () => !!document.querySelector('[data-testid="chat-view"]'),
          { timeout: 180_000 },
        );
        await waitFor(
          page,
          "聊天视图顶部的导入结果",
          () =>
            (document.querySelector('[data-testid="chat-banner"]')?.textContent ?? "").length > 0,
          { timeout: 60_000 },
        );
        const secondsToNotice = (Date.now() - confirmedAt) / 1000;
        const status = await textOf(page, "chat-banner");
        expect(await page.locator(tid("home-view")).count()).toBe(0);
        // 聊天视图开着：右侧工具箱整体隐藏（owner 意见 10a）。
        expect(await page.locator(tid("tool-dock")).count()).toBe(0);
        const collection = (await callBridge<CollectionRecord[]>("list_collections")).find(
          (item) => item.name === edited && !before.some((c) => c.id === item.id),
        );
        if (!collection) throw new Error(`库里没有新建的目录「${edited}」`);
        const papers = await callBridge<PaperRow[]>("list_papers", {
          scope: { kind: "collection", id: collection.id },
        });
        const session = (
          await callBridge<ChatSessionRecord[]>("list_chat_sessions", { paperId: null })
        ).find((item) => item.collectionId === collection.id);
        if (!session) throw new Error("库里没有这个目录的目录级会话");

        // 回答走 pi sidecar → 假上游。
        const chip = await textOf(page, "scope-chip");
        const answer = await waitAnswer(page);
        const messages = await callBridge<MessageRow[]>("list_chat_messages", {
          sessionId: session.id,
        });
        await shot(page, "homeflow-2-after.png");
        const menu = await menuSessions(page);
        readings.withAttachments = {
          intent,
          scopeChipOnHome: scope,
          suggestedName: suggested,
          suggestedLength: chars(suggested),
          editedName: edited,
          noticeInChatView: status,
          secondsFromConfirmToNotice: secondsToNotice,
          aiPanelScopeChip: chip,
          newCollection: collection,
          papersInCollection: papers.map((p) => ({ id: p.id, title: p.title })),
          session,
          messages: messages.map((m) => ({
            role: m.role,
            backend: m.backend ?? null,
            head: m.content.slice(0, 60),
          })),
          answerHead: answer.slice(0, 200),
          chatViewMenuSessions: menu,
          sidebarCollections: await sidebarCollections(page),
          papersInCollectionCount: papers.length,
        };

        expect(scope).toBe("目录级 · 本目录");
        expect(chars(suggested)).toBeLessThanOrEqual(10);
        expect(status).toContain(`目录「${edited}」已建，导入 2 篇，重复跳过 1 篇`);
        expect(papers).toHaveLength(2);
        expect(session.scope).toBe("directory");
        expect(session.collectionId).toBe(collection.id);
        expect(chip).toBe("目录级 · 本目录");
        expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
        expect(messages[0].content).toBe(intent);
        expect(messages[1].content).not.toBe("");
        // 聊天视图里右栏藏着：新会话列在头部会话菜单里，标「目录级」。
        expect(menu.some((item) => item.includes(session.title) && item.includes("目录级"))).toBe(
          true,
        );
      } finally {
        await page.context().close();
      }
    }, 240_000);

    const NAME_CASES: Array<{
      marker: string;
      what: string;
      accept: (name: string) => boolean;
    }> = [
      {
        marker: "LONG",
        what: "超长 → 收口到 10 字以内",
        accept: (name) => chars(name) <= 10 && name !== "",
      },
      {
        marker: "QUOTE",
        what: "带引号 → 清洗",
        accept: (name) => name === "注意力机制供参考",
      },
      {
        marker: "EMPTY",
        what: "空串 → 框里是兜底名",
        accept: (name) => name === "新建目录",
      },
      {
        marker: "FAIL",
        what: "调用失败 → 不拦流程，框里是兜底名",
        accept: (name) => name === "新建目录",
      },
    ];

    it.each(NAME_CASES)(
      "目录名 · $what；取消 = 整单取消",
      async ({ marker, accept }) => {
        const page = await open();
        try {
          const before = await callBridge<CollectionRecord[]>("list_collections");
          const intent = `带 ${marker} 记号的意图`;
          const { suggested } = await sendWithAttachments(page, intent, [ATTACHMENTS[2]]);
          await shot(page, `homeflow-name-${marker.toLowerCase()}.png`);
          // 取消 = 整单取消：输入、附件都留在原地，库里什么都没多。
          await page.locator(tid("home-dir-cancel")).click();
          await waitFor(
            page,
            "确认框关掉",
            () => !document.querySelector('[data-testid="home-name-confirm"]'),
          );
          const chips = await page.locator('[data-testid="attach-chips"] .chip-file').count();
          const typed = await page.locator(tid("home-input")).inputValue();
          const sessionsAfter = await callBridge<ChatSessionRecord[]>("list_chat_sessions", {
            paperId: null,
          });
          readings[`name_${marker}`] = {
            suggested,
            chipsAfterCancel: chips,
            typedAfterCancel: typed,
          };

          expect(accept(suggested), `起名得到「${suggested}」`).toBe(true);
          expect(chips).toBe(1);
          expect(typed).toBe(intent);
          expect(await callBridge<CollectionRecord[]>("list_collections")).toEqual(before);
          expect(
            sessionsAfter.some(
              (item) => item.title.includes(intent) || item.title.includes(marker),
            ),
          ).toBe(false);
        } finally {
          await page.context().close();
        }
      },
      120_000,
    );

    it("带附件：手改成超过 10 个字", async () => {
      const page = await open();
      try {
        const typed = "这是一个手动输入的明显超过十个汉字的目录名字";
        await sendWithAttachments(page, "手改超长名", [ATTACHMENTS[2]]);
        await page.locator(tid("home-dir-name")).fill(typed);
        await page.locator(tid("home-dir-ok")).click();
        await waitFor(
          page,
          "聊天视图",
          () => !!document.querySelector('[data-testid="chat-view"]'),
          { timeout: 180_000 },
        );
        await waitFor(
          page,
          "聊天视图顶部的导入结果",
          () =>
            (document.querySelector('[data-testid="chat-banner"]')?.textContent ?? "").length > 0,
          { timeout: 60_000 },
        );
        await page.waitForTimeout(800);
        const status = await textOf(page, "chat-banner");
        const created = (await callBridge<CollectionRecord[]>("list_collections")).filter(
          (item) => item.name === typed,
        );
        await shot(page, "homeflow-name-manual-long.png");
        readings.manualLongName = {
          typed,
          length: chars(typed),
          status,
          created: created.length,
        };
        // 如实记下行为：手改的名字现在没有长度限制，后端照收。
        expect(created).toHaveLength(1);
      } finally {
        await page.context().close();
      }
    }, 120_000);

    it("不带附件：头脑风暴，发送后落进聊天视图（R5-A/A1）", async () => {
      const page = await open();
      try {
        const before = await callBridge<ChatSessionRecord[]>("list_chat_sessions", {
          paperId: null,
        });
        const scope = await textOf(page, "home-scope");
        const intent = "头脑风暴：长序列建模接下来可以怎么做";
        await page.locator(tid("home-input")).fill(intent);
        await page.locator(tid("home-send")).click();
        await waitFor(
          page,
          "聊天视图",
          () => !!document.querySelector('[data-testid="chat-view"]'),
        );
        // 不带附件：没有那句导入结果，顶部不出提示条；右栏工具箱整体隐藏。
        await page.waitForTimeout(400);
        expect(await page.locator(tid("chat-banner")).count()).toBe(0);
        expect(await page.locator(tid("tool-dock")).count()).toBe(0);
        const created = (
          await callBridge<ChatSessionRecord[]>("list_chat_sessions", { paperId: null })
        ).find((item) => !before.some((b) => b.id === item.id));
        if (!created) throw new Error("库里没有新的会话");
        const chip = await textOf(page, "scope-chip");
        const answer = await waitAnswer(page);
        const messages = await callBridge<MessageRow[]>("list_chat_messages", {
          sessionId: created.id,
        });
        await shot(page, "homeflow-3-brainstorm.png");
        const menu = await menuSessions(page);
        readings.noAttachments = {
          intent,
          scopeChipOnHome: scope,
          session: created,
          aiPanelScopeChip: chip,
          messages: messages.map((m) => ({
            role: m.role,
            backend: m.backend ?? null,
            head: m.content.slice(0, 60),
          })),
          answerHead: answer.slice(0, 200),
          chatViewMenuSessions: menu,
        };

        expect(scope).toBe("软件级 · 全部文献");
        expect(created.scope).toBe("software");
        expect(created.collectionId).toBeNull();
        expect(chip).toBe("软件级 · 全部文献");
        expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
        expect(messages[1].content).not.toBe("");
        expect(menu.some((item) => item.includes(intent))).toBe(true);
      } finally {
        await page.context().close();
      }
    }, 240_000);

    it("关掉再开：目录和两个会话都还在；会话列在右栏（左栏没有分组了），点一条只在右栏切过去，「放大」才进聊天视图（R5-A/A2、R6-A/E1）", async () => {
      const page = await open();
      try {
        await page.waitForTimeout(800);
        // 历史会话默认收起（v0.4.3/A2）：要读右栏的会话列表先展开。
        await ensureHistoryOpen(page);
        const sessions = await panelSessions(page);
        const collections = await sidebarCollections(page);
        const leftGroupCount = await page.locator(tid("chat-group")).count();
        const leftHasGroupText = (await page.locator(tid("library-sidebar")).innerText()).includes(
          "科研对话",
        );
        await shot(page, "homeflow-4-reopen.png");

        // 右栏历史会话里点一条（R6-A/E1，owner 意见 2）：只在右栏切过去，中间区不动（还停在首页）。
        await ensureHistoryOpen(page);
        const row = page
          .locator('[data-testid="ai-panel"] [data-testid="session-select"]', {
            hasText: "头脑风暴：长序列建模接下来",
          })
          .first();
        const rowCount = await row.count();
        await row.click();
        await waitFor(page, "右栏切到那个会话", () =>
          (
            document.querySelector('[data-testid="session-list"] [aria-current="true"]')
              ?.textContent ?? ""
          ).includes("头脑风暴：长序列建模接下来"),
        );
        const homeStillAfterRowClick = await page.locator(tid("home-view")).count();
        const panelShowsIntent = (await page.locator(tid("chat-panel")).innerText()).includes(
          "头脑风暴：长序列建模接下来",
        );

        // 对话面板顶部的「放大」钮：进聊天视图（右栏工具箱整体隐藏），看到的是那个会话。
        await page.locator('[data-testid="ai-panel"] [data-testid="chat-expand"]').click();
        await waitFor(
          page,
          "聊天视图",
          () => !!document.querySelector('[data-testid="chat-view"]'),
        );
        const shownTitle = await textOf(page, "chat-sessions-toggle");
        const shown = await page.locator(tid("chat-scroll")).innerText();
        const dockInChat = await page.locator(tid("tool-dock")).count();
        await shot(page, "homeflow-4-reopen-chat.png");

        // 退出聊天视图：回首页，右栏恢复。
        await page.locator(tid("chat-back")).click();
        await page.waitForTimeout(300);
        const backHome = await page.locator(tid("home-view")).count();
        const dockAfter = await page.locator(tid("tool-dock")).count();
        readings.reopen = {
          panelSessions: sessions,
          sidebarCollections: collections,
          leftSidebarGroupCount: leftGroupCount,
          leftSidebarMentionsGroup: leftHasGroupText,
          clickedRowCount: rowCount,
          homeStillAfterRowClick,
          panelShowsIntent,
          chatViewTitle: shownTitle,
          chatViewShowsIntent: shown.includes("头脑风暴：长序列建模接下来"),
          toolDockCountInChatView: dockInChat,
          homeViewCountAfterBack: backHome,
          toolDockCountAfterBack: dockAfter,
        };
        expect(sessions.some((item) => item.includes("头脑风暴：长序列建模接下来"))).toBe(true);
        expect(sessions.some((item) => item.includes("手改超长名"))).toBe(true);
        expect(collections.some((item) => item.includes("知识图谱补全综述"))).toBe(true);
        expect(leftGroupCount).toBe(0);
        expect(leftHasGroupText).toBe(false);
        expect(rowCount).toBe(1);
        expect(shownTitle).toContain("头脑风暴：长序列建模接下来");
        expect(shown).toContain("头脑风暴：长序列建模接下来");
        expect(dockInChat).toBe(0);
        expect(backHome).toBe(1);
        expect(dockAfter).toBe(1);
      } finally {
        await page.context().close();
      }
    }, 60_000);
  });
}
