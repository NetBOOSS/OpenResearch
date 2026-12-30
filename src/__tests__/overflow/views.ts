/**
 * 导航：把应用点到 8 个关键视图（对应原型 prototype/ 的 8 个页），只走界面上的真实入口
 * （点左栏、点行、选字、右键菜单……），fake 与 bridge 两种后端共用这一套。
 *
 * 选区一律用 data-testid（单测也在用它们），不依赖文案。
 */

import type { Page } from "playwright-core";
import { waitFor } from "./harness";

export type ThemeName = "dark" | "light";

export type ViewName =
  | "home"
  | "library"
  | "reader"
  | "tree"
  | "assistant"
  | "chat"
  | "chat-images"
  | "panel-permission"
  | "chat-permission"
  | "translate"
  | "selection"
  | "settings"
  | "settings-modal"
  | "notes"
  | "knowledge"
  | "knowledge-fullscreen"
  | "brain"
  | "brain-detail"
  | "knowledge-detail"
  | "outline"
  | "outline-headings"
  | "outline-content"
  | "outline-no-model"
  | "outline-auto-off"
  | "outline-split"
  | "assistant-permission";

/** 全部关键视图（与原型 8 页的对应关系见 overflow.test.ts 的 VIEW_TITLES）。 */
export const VIEWS: ViewName[] = [
  "home",
  "library",
  "reader",
  "tree",
  "assistant",
  "chat",
  "chat-images",
  "panel-permission",
  "chat-permission",
  "translate",
  "selection",
  "settings",
  "settings-modal",
  "notes",
  "knowledge",
  "knowledge-fullscreen",
  "brain",
  "brain-detail",
  "knowledge-detail",
  // 「脉络」标签的两侧（五期第 3 批 E 线，P5B3/E4）：节目录走书签 / 走页文本各一个；
  // 每节内容的展开态、没配模型的状态行、「自动生成要点」关着的状态行（P5E2/F6）、
  // 并排译文下的脉络栏（五期 E-2，P5E2）。
  "outline",
  "outline-headings",
  "outline-content",
  "outline-no-model",
  "outline-auto-off",
  "outline-split",
  "assistant-permission",
];

/** 只有联调桥跑得了的视图（要真的 sidecar 去调写工具）；假后端那组不跑。 */
export const BRIDGE_ONLY_VIEWS: ViewName[] = ["assistant-permission"];

/** 只有假后端跑得了的视图（要拨样本里的开关）；联调桥那一组不跑。 */
export const FAKE_ONLY_VIEWS: ViewName[] = ["outline-no-model", "outline-auto-off"];

const tid = (id: string) => `[data-testid="${id}"]`;

/**
 * 原型在哪几页上画了右栏工具箱：首页、01 主界面、03 科研助手是 AI 助手，07 备注工具箱是备注。
 * 其余几页（02 文献库、04 全文翻译、05 划线翻译、06 设置）原型里没有右栏——中间区有整个
 * 应用区那么宽。应用平时工具箱是展开的（中间区窄 340px，看到的是窄版排版），和原型不是同一个状态。
 * 设了 OVERFLOW_TOOLBOX=auto，进这几个视图之前先把工具箱收起：截图和原型才对得上。
 * 不设就是应用原来的样子——两种状态都要过量尺，所以两轮取证各跑一遍。
 */
const TOOLBOX = process.env.OVERFLOW_TOOLBOX ?? "";

/** 原型里没有右栏的视图。 */
const NO_TOOLBOX_VIEWS: ViewName[] = [
  "library",
  "translate",
  "selection",
  "settings",
  "settings-modal",
];

/** 把右栏工具箱收起（已经收着就不动）。 */
export async function collapseToolbox(page: Page): Promise<void> {
  if ((await page.locator(tid("tool-dock-collapse")).count()) > 0) {
    await page.locator(tid("tool-dock-collapse")).click();
    await page.waitForTimeout(300);
  }
}

/** 主题钮在左栏；左栏收着就先展开。 */
export async function setTheme(page: Page, theme: ThemeName): Promise<void> {
  const current = await page.evaluate(
    () => document.documentElement.getAttribute("data-theme") === "light",
  );
  if (current === (theme === "light")) return;
  if ((await page.locator(tid("library-sidebar-expand")).count()) > 0) {
    await page.locator(tid("library-sidebar-expand")).click();
  }
  await page.locator(tid(`theme-${theme}`)).click();
  if (theme === "light") {
    await waitFor(
      page,
      "主题切到 light",
      () => document.documentElement.getAttribute("data-theme") === "light",
    );
  } else {
    await waitFor(
      page,
      "主题切到 dark",
      () => document.documentElement.getAttribute("data-theme") !== "light",
    );
  }
}

/** 把「附件」按钮背后的文件选择框换成给定路径（浏览器里没有系统文件框）。 */
export async function stubFileDialog(page: Page, paths: string[]): Promise<void> {
  await page.evaluate((paths) => {
    const internals = (window as unknown as { __TAURI_INTERNALS__: Record<string, unknown> })
      .__TAURI_INTERNALS__ as { invoke: (...args: unknown[]) => unknown };
    const original = internals.invoke.bind(internals);
    internals.invoke = (...args: unknown[]) =>
      args[0] === "plugin:dialog|open" ? Promise.resolve(paths) : original(...args);
  }, paths);
}

/** 首页加附件：点「附件」，等 chips 出来。 */
export async function addAttachments(page: Page, paths: string[]): Promise<void> {
  await stubFileDialog(page, paths);
  await page.locator(tid("home-attach")).click();
  await waitFor(
    page,
    "附件 chips",
    (count: number) =>
      document.querySelectorAll('[data-testid="attach-chips"] .chip-file').length === count,
    { arg: paths.length },
  );
}

/**
 * 回到首页：关掉阅读中的文献（阅读器 ✕ 回首页）。设置页先关——它的 ✕ 没开文献时回首页，
 * 开着文献时回阅读器（收尾轮），所以顺序是先关设置页、再关文献。
 */
export async function goHome(page: Page): Promise<void> {
  if ((await page.locator(tid("settings-page-close")).count()) > 0) {
    await page.locator(tid("settings-page-close")).click();
  }
  if ((await page.locator(tid("reader-close")).count()) > 0) {
    await page.locator(tid("reader-close")).click();
  }
  await waitFor(page, "首页", () => !!document.querySelector('[data-testid="home-view"]'));
}

/** 文献库列表（全部文献）。 */
export async function openLibrary(page: Page): Promise<void> {
  await page.locator(tid("scope-all")).click();
  await waitFor(page, "文献列表", () => !!document.querySelector('[data-testid="paper-table"]'));
}

/**
 * 打开列表里的第 index 篇，回到第 1 页，等它出图。打开会恢复上次读到的页（联调桥上前后
 * 几个用例读的是同一篇），而后面的步骤（选字、看译文）都对着第 1 页。
 */
export async function openPaper(page: Page, index = 0, keyword?: string): Promise<void> {
  if ((await page.locator(tid("home-view")).count()) > 0) {
    await openLibrary(page);
  }
  // 给了关键字就按标题找那一篇（联调桥上库里还会多出别的文献，按下标找会找错）；没给按第几篇。
  const rows = page.locator('[data-testid^="paper-row-"]');
  const row = keyword
    ? rows.filter({ has: page.locator(".lib-title", { hasText: keyword }) }).first()
    : rows.nth(index);
  await row.locator(".cell-title").click();
  await waitFor(
    page,
    "阅读器出图",
    () => !!document.querySelector('[data-testid^="pdf-page-"][data-rendered="true"]'),
  );
  await page.evaluate(() =>
    document.querySelector('[data-testid="reader-scroll"]')?.scrollTo({ top: 0 }),
  );
  await waitFor(
    page,
    "第 1 页渲染",
    () =>
      (document.querySelector('[data-testid="pdf-page-1"]')?.getAttribute("data-rendered") ??
        "") === "true",
  );
  await page.waitForTimeout(400);
}

/** 在工具箱里选标签。 */
export async function selectToolboxTab(
  page: Page,
  tab: "ai" | "notes" | "knowledge",
): Promise<void> {
  if ((await page.locator(tid("tool-dock-expand")).count()) > 0) {
    await page.locator(tid("tool-dock-expand")).click();
  }
  await page.locator(tid(`toolbox-tab-${tab}`)).click();
}

/**
 * 打开一篇文献，右栏很宽、窗口又窄时也打得开（五期 E-2：右栏 560 × 窗口 1100）。
 * 那个组合下首页列表把标题格藏了（中间区只剩两三百像素）：先把工具箱收起来再点，
 * 点完再选标签会把工具箱重新展开（selectToolboxTab），宽度还是取证要的那一档。
 */
export async function openPaperBesideToolbox(
  page: Page,
  index: number,
  keyword?: string,
): Promise<void> {
  if (keyword) {
    const title = page
      .locator('[data-testid^="paper-row-"]')
      .filter({ has: page.locator(".lib-title", { hasText: keyword }) })
      .first()
      .locator(".cell-title");
    if (!(await title.isVisible()) && (await page.locator(tid("tool-dock-collapse")).count()) > 0) {
      await page.locator(tid("tool-dock-collapse")).click();
    }
  }
  await openPaper(page, index, keyword);
  // 鼠标别停在页面上：样本第 1 页有位置备注的图钉，光标恰好压着它时会弹出悬停预览卡，
  // 窄栏里那张卡伸出栏外——那是在量阅读器既有的悬停卡，不是这个视图要量的东西。
  await page.mouse.move(1, 1);
}

/**
 * 在某一页的文本层里选一段字（第 from 到第 to 个有字的片段），返回选区中点的视口坐标。
 * 页面没排出来文本层时返回 null。
 */
export async function selectText(
  page: Page,
  pageIndex: number,
  from: number,
  to: number,
  tail = 6,
): Promise<{ x: number; y: number } | null> {
  return page.evaluate(
    ({ pageIndex, from, to, tail }) => {
      const pages = [
        ...document.querySelectorAll('[data-testid^="pdf-page-"][data-rendered="true"]'),
      ];
      const layer = pages[pageIndex]?.querySelector(".textLayer");
      if (!layer) return null;
      const spans = [...layer.querySelectorAll("span")].filter(
        (span) => span.children.length === 0 && (span.textContent ?? "").trim() !== "",
      );
      if (spans.length <= to) return null;
      layer.scrollIntoView({ block: "center" });
      const range = document.createRange();
      const head = spans[from].firstChild;
      const last = spans[to].firstChild;
      if (!head || !last) return null;
      range.setStart(head, 0);
      range.setEnd(last, Math.min(tail, last.textContent?.length ?? 0));
      const selection = document.getSelection();
      if (!selection) return null;
      selection.removeAllRanges();
      selection.addRange(range);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    },
    { pageIndex, from, to, tail },
  );
}

/** 选着字在正文里右键：只派发 contextmenu，不等菜单出来。 */
async function dispatchSelectionMenu(page: Page, point: { x: number; y: number }): Promise<void> {
  await page.evaluate(({ x, y }) => {
    const target = document.elementFromPoint(x, y);
    target?.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }),
    );
  }, point);
}

/** 等一会儿看条件成不成立：成立返回 true，到点没成立返回 false（不抛错）。 */
async function appearsWithin(
  page: Page,
  what: string,
  condition: () => unknown,
  timeout: number,
): Promise<boolean> {
  try {
    await waitFor(page, what, condition, { timeout });
    return true;
  } catch {
    return false;
  }
}

/** 选一段字 → 右键 → 翻译，等译文流完。 */
export async function translateSelection(
  page: Page,
  pageIndex: number,
  from: number,
  to: number,
): Promise<void> {
  // 上一张翻译卡还开着就先关掉（固定过的留在对照栏里，固定后卡片自己就收了）。
  if ((await page.locator(tid("translate-overlay")).count()) > 0) {
    await page
      .locator(tid("translate-overlay-close"))
      .click({ timeout: 1_500 })
      .catch(() => undefined);
  }
  // 页面出图之后文本层才排（机器忙的时候要等一会儿）：选不到就隔一会儿再试。
  // 选到了再右键：选区可能被阅读器的重排冲掉——对照栏刚打开时页面按新的宽度重新适宽，文本层是
  // 重新生成的（收尾轮把工具箱收起取证时撞上过：第二段选完右键，菜单等了 15 秒也不出来）。
  // 菜单没出来就重选、再右键，直到出来或者超时。
  const deadline = Date.now() + 15_000;
  for (;;) {
    let point: { x: number; y: number } | null = null;
    for (; point === null;) {
      point = await selectText(page, pageIndex, from, to);
      if (point === null) {
        if (Date.now() > deadline) {
          throw new Error(`第 ${pageIndex + 1} 页的文本层里选不到字`);
        }
        await page.waitForTimeout(150);
      }
    }
    // 选区滚进视口以后滚动区还会发一阵滚动事件（阅读器一滚动就收起选区菜单），等它停了再右键。
    await page.waitForTimeout(300);
    await dispatchSelectionMenu(page, point);
    // 条件整段送进页面执行，选择器只能写在这里面（不能引用外面的变量）。
    if (
      await appearsWithin(
        page,
        "选区菜单",
        () => !!document.querySelector('[data-testid="selection-context-menu"]'),
        1_500,
      )
    ) {
      break;
    }
    if (Date.now() > deadline) {
      throw new Error("等「选区菜单」超时（15000 ms）：右键之后菜单没有出来");
    }
    await page.waitForTimeout(300);
  }
  await page.locator(tid("ctx-translate")).click({ timeout: 5_000 });
  await waitFor(
    page,
    "翻译卡",
    () => !!document.querySelector('[data-testid="translate-overlay"]'),
  );
  await waitForStableText(page, '[data-testid="translate-overlay-body"]', "译文流完");
}

/**
 * 等一段流式文字写完：界面上一有字就没有「正在翻译…」了，流的尾巴只能靠「文字多久不再变」
 * 来判断（连续几次读数相同）。读的是 scrollHeight 和字数，所以换行变了也算在变。
 */
export async function waitForStableText(
  page: Page,
  selector: string,
  what: string,
  quietMs = 600,
): Promise<void> {
  const read = () =>
    page.evaluate((selector) => {
      const el = document.querySelector(selector);
      return el ? `${el.scrollHeight}:${el.textContent?.length ?? 0}` : "";
    }, selector);
  // 先等到有字（流的头到了），再等尾巴。
  await waitFor(
    page,
    `${what}：开头`,
    (selector: string) => (document.querySelector(selector)?.textContent ?? "").trim() !== "",
    { arg: selector, timeout: 60_000 },
  );
  let last = await read();
  let stableSince = Date.now();
  const deadline = Date.now() + 60_000;
  while (Date.now() - stableSince < quietMs) {
    if (Date.now() > deadline) throw new Error(`等「${what}」超时`);
    await page.waitForTimeout(150);
    const now = await read();
    if (now !== last) {
      last = now;
      stableSince = Date.now();
    }
  }
}

/** 整篇翻译（排版保真：译文按原版式盖在原页上），等全部译完。 */
export async function translateWholePaper(page: Page): Promise<void> {
  await page.locator(tid("translate-toggle")).click();
  await waitFor(
    page,
    "译文条",
    () => !!document.querySelector('[data-testid="translate-inplace-bar"]'),
  );
  // 译文条刚出来时还在读缓存（按钮是灰的）：等它就绪。已经译过的是灰的「已全部译完」，不用再点。
  await waitFor(
    page,
    "译文条就绪",
    () => {
      const button = document.querySelector<HTMLButtonElement>('[data-testid="translate-start"]');
      return !!button && (!button.disabled || (button.textContent ?? "").includes("已全部译完"));
    },
    { timeout: 60_000 },
  );
  const start = page.locator(tid("translate-start"));
  if (await start.isEnabled()) {
    await start.click();
  }
  // v0.4.6/#8：整篇翻译先弹按钮旁的确认浮层，确认才发请求（缓存全译完的不弹）。
  const ask = page.locator(tid("translate-confirm"));
  await waitFor(page, "翻译确认浮层或进度", () => {
    const ok = document.querySelector('[data-testid="translate-confirm-ok"]');
    const button = document.querySelector<HTMLButtonElement>('[data-testid="translate-start"]');
    return !!ok || (button?.textContent ?? "").includes("翻译中");
  });
  if (await ask.count()) {
    await page.locator(tid("translate-confirm-ok")).click();
  }
  await waitFor(
    page,
    "整篇译完",
    () =>
      document
        .querySelector('[data-testid="translate-start"]')
        ?.textContent?.includes("已全部译完") === true,
    { timeout: 180_000 },
  );
  await page.waitForTimeout(300);
}

export interface ViewOptions {
  /** 首页要带的附件（绝对路径）；不给就是空首页。 */
  attachments?: string[];
  /** 「科研助手」视图里点哪一个会话：按标题里的关键字找；不给就点第一个有历史的。 */
  sessionKeyword?: string;
  /** 打开列表里的第几篇（0 起）。要带备注、会话、译文的那一篇。 */
  paperIndex?: number;
  /** 或者按标题里的关键字找那一篇（优先于 paperIndex）。 */
  paperKeyword?: string;
}

/** 历史会话默认收起（v0.4.3/A2）：要动右栏的会话列表，先点头部展开（读者手点的那一下）。 */
export async function ensureHistoryOpen(page: Page): Promise<void> {
  await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="ai-panel"]');
    if (panel !== null && panel.querySelector('[data-testid="session-list"]') === null) {
      panel.querySelector<HTMLElement>('[data-testid="session-toggle"]')?.click();
    }
  });
}

/** 等工具箱里的会话出来（面板绑上下文时会自动打开最近用过的那个），等消息显示出来。
 *  R6-A/E1 起点会话行只在右栏切过去（中间区不动，不进聊天视图）。 */
export async function openConversation(page: Page, keyword?: string): Promise<void> {
  await selectToolboxTab(page, "ai");
  await ensureHistoryOpen(page);
  await waitFor(
    page,
    "会话列表",
    () => !!document.querySelector('[data-testid="session-list"] [data-testid="session-select"]'),
  );
  if (keyword) {
    // 指名要看哪一个会话：点它，右栏就切过去（不再像 R5-A/A1 那样绕聊天视图一圈）。
    const rows = page.locator('[data-testid="session-list"] [data-testid="session-select"]');
    await rows.filter({ hasText: keyword }).first().click();
    await waitFor(
      page,
      "切到那个会话",
      (text: string) =>
        (
          document.querySelector('[data-testid="session-list"] [aria-current="true"]')
            ?.textContent ?? ""
        ).includes(text),
      { arg: keyword },
    );
  }
  await waitFor(page, "对话消息", () => !!document.querySelector('[data-testid^="chat-message-"]'));
  await page.waitForTimeout(400);
}

/** 首页发一句话，落进聊天视图（R5-A/A1），等回答流完。 */
async function openChatFromHome(page: Page): Promise<void> {
  await goHome(page);
  await page.locator(tid("home-input")).fill("帮我梳理这个方向的做法");
  await page.locator(tid("home-send")).click();
  await waitFor(page, "聊天视图", () => !!document.querySelector('[data-testid="chat-view"]'));
  await waitForStableText(page, '[data-testid="chat-scroll"]', "回答");
  await page.waitForTimeout(300);
}

/**
 * 往对话输入框里拖几张图（三期 R5-A/A3）：图是页内现画的（canvas → PNG → File，尺寸逐张不同，
 * 最大的那张超过缩图上限），走的是真的 HTML5 drop 与真的缩图流程。拖完等缩略 chips 出来。
 */
export async function dropImages(page: Page, count: number): Promise<void> {
  await page.locator(tid("chat-form")).evaluate(
    (form, count) =>
      new Promise<void>((resolve, reject) => {
        const transfer = new DataTransfer();
        let left = count;
        for (let index = 0; index < count; index += 1) {
          const canvas = document.createElement("canvas");
          canvas.width = 900 + index * 700;
          canvas.height = 600;
          const context = canvas.getContext("2d");
          if (!context) {
            reject(new Error("没有 2D 画布"));
            return;
          }
          context.fillStyle = ["#ffd54a", "#4a90d9", "#4caf50", "#ef5350"][index % 4];
          context.fillRect(0, 0, canvas.width, canvas.height);
          context.fillStyle = "#222222";
          context.fillRect(40, 40, canvas.width - 80, 140);
          canvas.toBlob((blob) => {
            transfer.items.add(
              new File([blob ?? new Blob()], `拖进来的图${index + 1}.png`, { type: "image/png" }),
            );
            left -= 1;
            if (left === 0) {
              form.dispatchEvent(
                new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }),
              );
              resolve();
            }
          }, "image/png");
        }
      }),
    count,
  );
  await waitFor(
    page,
    "图片 chips",
    (count: number) =>
      document.querySelectorAll('[data-testid="chat-image-chip"]').length === count,
    { arg: count },
  );
}

/** 四档在按钮上显示的名字（三期 R5-A/A4；与 src/ai/permissionLevels.ts 同一份文案）。 */
const PERMISSION_LABELS: Record<string, string> = {
  ask: "请求批准",
  accept_edits: "接受编辑",
  approve_for_me: "替我批准",
  full_access: "完全访问",
};

/**
 * 把正在看的会话换到某一档，再把权限菜单点开（三期 R5-A/A4）：菜单里有四项、选中行的圆点、
 * 默认档的「默认」标与底部的说明；选到自动通过档时旁边还挂着常驻提示条。右栏面板与聊天
 * 视图里是同一个按钮（同一时刻只挂载一处），所以两处都能用。
 */
export async function openPermissionMenu(
  page: Page,
  level: "accept_edits" | "approve_for_me" | "full_access",
): Promise<void> {
  await page.locator(tid("permission-menu-toggle")).click();
  await waitFor(
    page,
    "权限菜单",
    () => !!document.querySelector('[data-testid="permission-menu"]'),
  );
  await page.locator(tid(`permission-option-${level}`)).click();
  await waitFor(
    page,
    "权限档换好",
    (label: string) =>
      document.querySelector('[data-testid="permission-current"]')?.textContent === label,
    { arg: PERMISSION_LABELS[level] },
  );
  await page.locator(tid("permission-menu-toggle")).click();
  await waitFor(
    page,
    "权限菜单再点开",
    () => !!document.querySelector('[data-testid="permission-menu"]'),
  );
  await page.waitForTimeout(300);
}

/**
 * 把应用点到某个关键视图。每一步都走界面上的真实入口；view 之间按「最少步数」接续
 * （调用方每个用例新开一个页面，所以都从首页出发）。
 */
export async function openView(
  page: Page,
  view: ViewName,
  options: ViewOptions = {},
): Promise<void> {
  const index = options.paperIndex ?? 0;
  if (TOOLBOX === "auto" && NO_TOOLBOX_VIEWS.includes(view)) {
    await collapseToolbox(page);
  }
  switch (view) {
    case "home":
      await goHome(page);
      if (options.attachments?.length) {
        await addAttachments(page, options.attachments);
      }
      return;
    case "library":
      await goHome(page);
      await openLibrary(page);
      await page.waitForTimeout(300);
      return;
    case "reader":
      await goHome(page);
      await openPaper(page, index, options.paperKeyword);
      return;
    case "tree":
      // R6-A/E2：阅读态的左栏混排树——目录与文献同层（目录行内展开、文献是叶子行，未分组的
      // 排根层）。开着文献点目录不再弹分栏，只是原地展开 / 收起。这里把一个根目录收起，
      // 量「半展开」的树。样本树：注意力机制（1）→ 注意力变体与效率优化（3）→ FlashAttention
      // （长标题），图神经网络（2）→ BERT，根层还有一篇未分组的 GAN。
      await goHome(page);
      await openPaper(page, index, options.paperKeyword);
      await waitFor(
        page,
        "树里的文献行",
        () => !!document.querySelector('[data-testid="tree-paper-1"]'),
      );
      // 正在读的那篇（Attention）亮着（目录链不再亮，UX1/G2）；收起另一个根目录（BERT 藏进去）。
      await page.locator(tid("collection-node-2")).click();
      await page.waitForTimeout(400);
      return;
    case "assistant":
      await goHome(page);
      await openPaper(page, index, options.paperKeyword);
      await openConversation(page, options.sessionKeyword);
      return;
    case "chat": {
      // 聊天视图（R5-A/A1，owner 意见 1b）：首页发一句话，落进整页的聊天视图
      // （右栏工具箱整体隐藏），等回答流完。
      await openChatFromHome(page);
      return;
    }
    case "chat-images": {
      // 聊天视图里带图（三期 R5-A/A3）：进聊天视图后拖一张图、文本里带 IMGFAIL 记号发出去
      // （假后端 / 假上游演「当前模型不支持图片」：缩略图压暗 + 一行说明）；再拖两张图连图
      // 带字发出去（消息里两张缩略图）；最后再拖一张留在输入框里（缩略 chips）。
      await openChatFromHome(page);
      await dropImages(page, 1);
      await page.locator(tid("chat-input")).fill("IMGFAIL 第一张图：这是我刚才截的实验界面");
      await page.locator(tid("chat-send")).click();
      await waitFor(
        page,
        "模型没看到图片的说明",
        () => !!document.querySelector('[data-testid="message-images-unseen"]'),
      );
      await waitForStableText(page, '[data-testid="chat-scroll"]', "回答");
      await dropImages(page, 2);
      await page.locator(tid("chat-input")).fill("这两张图有什么区别？哪一张的曲线是对齐的");
      await page.locator(tid("chat-send")).click();
      await waitFor(
        page,
        "带两条缩略图的提问",
        () => document.querySelectorAll('[data-testid="message-images"]')[1]?.children.length === 2,
      );
      await waitForStableText(page, '[data-testid="chat-scroll"]', "回答");
      await dropImages(page, 1);
      await page.waitForTimeout(300);
      return;
    }
    case "panel-permission":
      // 右栏里的会话权限（三期 R5-A/A4，owner 验收意见 18）：开着文献看右栏自动打开的那个会话，
      // 把它换到「替我批准」（面板顶部挂常驻提示条），再把菜单点开。提示条取最长的一档。
      await goHome(page);
      await openPaper(page, index, options.paperKeyword);
      await openConversation(page, options.sessionKeyword);
      await openPermissionMenu(page, "approve_for_me");
      return;
    case "chat-permission":
      // 聊天视图里的会话权限（三期 R5-A/A4）：首页发一句话落进聊天视图，换到「完全访问」
      // （输入框上方挂提示条），再把菜单点开——头部右侧要放得下状态、清空钮与菜单。
      await openChatFromHome(page);
      await openPermissionMenu(page, "full_access");
      return;
    case "assistant-permission":
      // 原型 page-3：科研助手要调写工具，面板上弹「等待你确认」。要真的 sidecar + 假上游按
      // 用户文本里的 TOOLNOTE 记号回一次 append_note 的工具调用，所以只在联调桥上跑。
      // 用户文本里的记号见 fake-upstream.py。
      await goHome(page);
      await openPaper(page, index, options.paperKeyword);
      await selectToolboxTab(page, "ai");
      await page.locator(tid("session-new")).click();
      // 新会话是异步建好再切过去的，切过去时会清一次草稿：等切完再打字。
      await page.waitForTimeout(800);
      await page.locator(tid("chat-input")).fill("TOOLNOTE 请把第 4 页的实验设置要点存成笔记");
      await waitFor(page, "发送按钮可用", () =>
        (
          document.querySelector('[data-testid="chat-input"]') as HTMLTextAreaElement | null
        )?.value.includes("TOOLNOTE"),
      );
      await page.locator(tid("chat-send")).click();
      await waitFor(
        page,
        "权限确认框",
        () => !!document.querySelector('[data-testid="permission-dialog"]'),
        { timeout: 120_000 },
      );
      await page.waitForTimeout(600);
      return;
    case "translate":
      await goHome(page);
      await openPaper(page, index, options.paperKeyword);
      await translateWholePaper(page);
      await page.evaluate(() =>
        document.querySelector('[data-testid="reader-scroll"]')?.scrollTo({ top: 0 }),
      );
      await page.waitForTimeout(500);
      return;
    case "selection": {
      await goHome(page);
      await openPaper(page, index, options.paperKeyword);
      // 和原型 page-5 一样：两段固定进对照栏，第三张翻译卡开着。
      await translateSelection(page, 0, 2, 7);
      await page.locator(tid("translate-overlay-pin")).click();
      // 固定后卡片自己收起：等它收完再选下一段。
      await page
        .locator(tid("translate-overlay"))
        .waitFor({ state: "detached", timeout: 3_000 })
        .catch(() => undefined);
      await waitFor(
        page,
        "对照栏",
        () => !!document.querySelector('[data-testid="translation-pin-rail"]'),
      );
      await translateSelection(page, 0, 10, 16);
      await page.locator(tid("translate-overlay-pin")).click();
      // 固定后卡片自己收起：等它收完再选下一段。
      await page
        .locator(tid("translate-overlay"))
        .waitFor({ state: "detached", timeout: 3_000 })
        .catch(() => undefined);
      await waitFor(
        page,
        "对照栏两段",
        () => document.querySelectorAll('[data-testid^="translation-pin-"]').length >= 2,
      );
      await translateSelection(page, 0, 20, 26);
      return;
    }
    case "settings":
      await goHome(page);
      await page.locator(tid("app-settings-open")).click();
      await waitFor(
        page,
        "设置页",
        () => !!document.querySelector('[data-testid="settings-page"]'),
      );
      await page.waitForTimeout(300);
      return;
    case "settings-modal":
      await openView(page, "settings");
      await page.locator(tid("provider-add")).click();
      await waitFor(
        page,
        "添加供应商弹窗",
        () => !!document.querySelector('[data-testid="provider-modal"]'),
      );
      await page.waitForTimeout(300);
      return;
    case "notes":
      await goHome(page);
      await openPaper(page, index, options.paperKeyword);
      await selectToolboxTab(page, "notes");
      await waitFor(
        page,
        "备注列表",
        () =>
          !!document.querySelector('[data-testid="notes-list"] [data-testid^="annotation-item-"]'),
      );
      await page.waitForTimeout(300);
      return;
    case "outline": {
      // 「脉络」标签默认的脉络一侧（P5B3/E4）：开着文献切到第三枚标签，等节目录出来
      // （样本 PDF 自带书签，走的是书签那一路）。
      await goHome(page);
      await openPaperBesideToolbox(page, index, options.paperKeyword);
      await selectToolboxTab(page, "knowledge");
      await waitFor(
        page,
        "节目录",
        () =>
          document.querySelectorAll('[data-testid="outline-list"] [data-testid^="outline-item-"]')
            .length > 0,
      );
      await page.waitForTimeout(300);
      return;
    }
    case "outline-headings": {
      // 没有 PDF 书签的文献：节目录从真实样本 PDF 抽出来的页文本里认标题（P5B3/E1；五期 E-2
      // 起是阅读器现抽的那一份，不用等页级缓存落库）。等阅读器走真实 PDF.js 抽取。
      await goHome(page);
      await openPaperBesideToolbox(page, index, "BERT: Pre-training");
      await waitFor(
        page,
        "BERT 页文本写好缓存",
        () =>
          (
            window as unknown as { __FAKE__?: { pageTextPapers?: number[] } }
          ).__FAKE__?.pageTextPapers?.includes(2) === true,
      );
      await selectToolboxTab(page, "knowledge");
      await waitFor(
        page,
        "从真实页文本认出的 BERT 节目录",
        () =>
          document
            .querySelector('[data-testid="outline-source"]')
            ?.textContent?.startsWith("从页文本认出的标题") === true &&
          document.querySelectorAll('[data-testid="outline-list"] [data-testid^="outline-item-"]')
            .length > 0,
      );
      await page.waitForTimeout(400);
      return;
    }
    case "outline-content": {
      // 每节内容的展开态（五期 E-2，P5E2/F2）：逐节点开目录最前面的几节，停在有「全部关系」的那一节
      // ——小结、要点、术语、我的标记都在，关系默认折叠，这里也点开。假后端给每个节回一条小结、两条要点。
      await openView(page, "outline", options);
      let found = false;
      for (let at = 0; at < 8 && !found; at += 1) {
        await page.locator('[data-testid="outline-list"] .op-row').nth(at).click();
        await waitFor(
          page,
          "脉络的展开块",
          () => !!document.querySelector(".op-item.is-open .op-detail"),
        );
        const toggle = page.locator('.op-item.is-open [data-testid^="outline-relations-toggle-"]');
        if ((await toggle.count()) > 0) {
          await toggle.first().click();
          found = true;
        } else {
          await page.locator('[data-testid="outline-list"] .op-row').nth(at).click();
        }
      }
      if (!found) {
        throw new Error("目录最前面的 8 节里没有带关系的节：假样本的图谱没落到任何一节");
      }
      await waitFor(
        page,
        "要点与关系都画出来",
        () =>
          document.querySelectorAll('.op-item.is-open [data-testid="outline-points"] .op-point')
            .length > 0 &&
          !!document.querySelector('.op-item.is-open [data-testid="outline-relations-open"]'),
      );
      await page.waitForTimeout(400);
      return;
    }
    case "outline-no-model": {
      // 没配模型（五期 E-2，P5E2/F3）：术语、标记、关系照常，状态行有「配置模型后生成要点」。
      // 样本里的开关由 overflow.test.ts 按视图名拨下去。
      await openView(page, "outline", options);
      await waitFor(
        page,
        "去设置的入口",
        () => !!document.querySelector('[data-testid="outline-digest-settings"]'),
      );
      await page.locator('[data-testid="outline-list"] .op-row').first().click();
      await waitFor(
        page,
        "骨架内容照常",
        () => !!document.querySelector(".op-item.is-open .op-detail"),
      );
      await page.waitForTimeout(400);
      return;
    }
    case "outline-auto-off": {
      // 设置里的「自动生成要点」关着（五期 E-2/F6）：与没配模型那一个视图同一种样子——术语、
      // 标记、关系照常，状态行的按钮换成「自动生成要点已关 · 去设置」。开关由 overflow.test.ts 拨。
      await openView(page, "outline", options);
      await waitFor(
        page,
        "去设置的入口",
        () =>
          document
            .querySelector('[data-testid="outline-digest-settings"]')
            ?.textContent?.includes("自动生成要点已关") ?? false,
      );
      await page.locator('[data-testid="outline-list"] .op-row').first().click();
      await waitFor(
        page,
        "骨架内容照常",
        () => !!document.querySelector(".op-item.is-open .op-detail"),
      );
      await page.waitForTimeout(400);
      return;
    }
    case "outline-split": {
      // 并排译文开着（整篇译完）：工具箱照常在，脉络栏可见；原文滚到中间，当前节照常跟着亮。
      await openView(page, "outline", options);
      await translateWholePaper(page);
      await waitFor(
        page,
        "并排下脉络栏还在",
        () =>
          document.querySelectorAll('[data-testid="outline-list"] [data-testid^="outline-item-"]')
            .length > 0,
      );
      await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('[data-testid="reader-scroll"]');
        if (scroller) {
          scroller.scrollTo({ top: scroller.scrollHeight / 2 });
        }
      });
      await waitFor(
        page,
        "并排下当前节跟着亮",
        () => !!document.querySelector('[data-testid="outline-list"] .op-item.is-current'),
      );
      await page.waitForTimeout(600);
      return;
    }
    case "knowledge":
      // 「脉络」标签的图谱一侧（四期 M2 的「知识」标签，P5B3/E4 起挪到这一侧）：切到图谱，
      // 等子图与三元组列表都画出来。
      await openView(page, "outline", options);
      await page.locator(tid("outline-side-graph")).click();
      await waitFor(
        page,
        "知识面板与三元组列表",
        () =>
          !!document.querySelector('[data-testid="knowledge-pane"]') &&
          !!document.querySelector(
            '[data-testid="knowledge-list"] [data-testid^="knowledge-row-"]',
          ),
      );
      await page.waitForTimeout(400);
      return;
    case "brain":
      // 科研大脑全库视图（四期 M3）：左栏按钮打开盖住式整页视图，量头部 + 总览条 + 画布。
      await goHome(page);
      await page.locator(tid("brain-open")).click();
      await waitFor(
        page,
        "科研大脑视图",
        () =>
          !!document.querySelector('[data-testid="brain-view"]') &&
          !!document
            .querySelector('[data-testid="brain-status-text"]')
            ?.textContent?.includes("已抽"),
      );
      await page.waitForTimeout(800);
      return;
    case "brain-detail":
      // 科研大脑 + 知识详情面板（v0.4 R2/T2）：组件暴露的 API 打开面板（画布上的
      // 节点位置随布局漂移，坐标点不准），量面板展开态。
      await openView(page, "brain", options);
      await page.evaluate(() => {
        const view = document.querySelector('[data-testid="brain-view"]');
        const exposed = (
          view as unknown as {
            __vueParentComponent?: { exposed?: Record<string, (arg: unknown) => unknown> };
          }
        ).__vueParentComponent?.exposed;
        exposed?.openDetailByKey?.("attention");
      });
      await waitFor(
        page,
        "知识详情面板",
        () => !!document.querySelector('[data-testid="knowledge-detail"].is-open'),
      );
      await page.waitForTimeout(400);
      return;
    case "knowledge-detail":
      // 知识工具箱 + 知识详情面板（v0.4 R2/T2）：点三元组行的主语开面板，量展开态。
      await openView(page, "knowledge", options);
      await page.locator(tid("triple-subject")).first().click();
      await waitFor(
        page,
        "知识详情面板",
        () => !!document.querySelector('[data-testid="knowledge-detail"].is-open'),
      );
      await page.waitForTimeout(400);
      return;
    case "knowledge-fullscreen":
      // 「知识」标签的 2D 全屏（四期 M2，v0.4.6 改 2D）：整页盖住阅读器，量的是头部（标题 + 搜索框 + ✕）
      // 与画布容器——WebGL 在无头环境起不来时组件显示错误行，照样量得出溢出。
      await openView(page, "knowledge");
      await page.locator(tid("knowledge-expand")).click();
      await waitFor(
        page,
        "知识全屏视图",
        () => !!document.querySelector('[data-testid="knowledge-fullscreen"]'),
      );
      await page.waitForTimeout(600);
      return;
  }
}
