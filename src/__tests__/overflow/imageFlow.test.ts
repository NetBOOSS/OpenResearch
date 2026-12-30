// @vitest-environment node
/**
 * 对话带图（三期 R5-A/A3）在联调桥上实测：真实前端 + 真实命令本体 + 真 sidecar（pi）+ 临时库 +
 * 本地假上游（OpenAI 兼容，不联网）。只在设了 PAPER_READER_BRIDGE 时才真跑，平时是一条跳过。
 *
 * - 拖进输入框的图（浏览器里的 HTML5 拖放）→ 真的缩图 → 真的 pi sidecar → 上游收到 OpenAI 兼容的
 *   content 数组（文字 + image_url 的 data URL）；提问带着图入库；关掉再开还看得到。
 * - 只发图不写字：标题「图片提问」，正文是空的，图照发。
 * - 另外三条进路各走一遍：粘贴、「+」选、应用里的拖放（系统拖放只给路径 → 后端按文件头读成
 *   base64 → 前端缩图）；缩略 chips 可以删；落在输入框外的不收。
 * - 读不出来的图、不是图片的文件：报一句人话，什么都不加。
 * - 模型不支持图片（用户文本带 IMGFAIL 记号，假上游回 400）：主应用去掉图重问（第二个请求里
 *   没有图），界面提示、缩略图压暗，库里记 imagesSeen = false。
 * - 记住了：之后再带图发，不再先失败一次。
 *
 * 用例之间有先后，按顺序跑、别并发。倒数第二条要求模型是第一次拒图——要在新起的联调桥上跑
 * （「这个模型不支持图片」记在桥的进程里，重跑前先重启桥）。
 * 环境变量：PAPER_READER_BRIDGE、OVERFLOW_UPSTREAM_LOG（假上游的请求日志，fake_upstream.py 的
 * 第二个参数）、OVERFLOW_OUT_DIR（存证目录）。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { BRIDGE, OUT_DIR, VIEWPORT, launchBrowser, shot, startVite, waitFor } from "./harness";
import { dropImages, ensureHistoryOpen, waitForStableText } from "./views";

const tid = (id: string) => `[data-testid="${id}"]`;

/** 假上游请求日志里的一条（fake_upstream.py 写的）。图片只记格式、base64 长度与摘要，不记正文。 */
interface UpstreamEntry {
  t: string;
  kind: string;
  status: number;
  user: string;
  images?: { inLastUser: ImageDescription[]; total: number };
}

interface ImageDescription {
  mime: string;
  chars: number;
  sha256: string;
}

interface MessageRow {
  id: number;
  role: string;
  content: string;
  images: string;
  imagesSeen: boolean;
}

interface SessionRow {
  id: number;
  title: string;
}

interface StoredImage {
  mimeType: string;
  data: string;
}

const UPSTREAM_LOG = process.env.OVERFLOW_UPSTREAM_LOG ?? "";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 现做一张真 PNG（签名 + IHDR + IDAT + IEND）：写成文件给后端读，或喂给粘贴 / 选择框。 */
function makePng(width: number, height: number): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    return value >>> 0;
  });
  const crc32 = (bytes: Buffer) => {
    let value = 0xffffffff;
    for (const byte of bytes) {
      value = table[(value ^ byte) & 0xff] ^ (value >>> 8);
    }
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 位深
  header[9] = 2; // 颜色类型：真彩色
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0; // 过滤器：无
    for (let x = 0; x < width; x += 1) {
      const at = row + 1 + x * 3;
      // 平缓的渐变（每行几乎一样）：压出来的文件小，缩图之后仍是 PNG，不会转成 JPEG。
      raw[at] = Math.round((x * 255) / (width - 1));
      raw[at + 1] = Math.round((y * 255) / (height - 1));
      raw[at + 2] = 160;
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** base64 的 PNG 里读宽高（IHDR 在第 16–23 字节）。 */
function pngSize(base64: string): { width: number; height: number } {
  const bytes = Buffer.from(base64, "base64");
  expect(bytes.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** 和假上游日志里同一个口径的摘要（sha256 前 12 位，算的是不带前缀的 base64）。 */
const sha12 = (base64: string) => createHash("sha256").update(base64).digest("hex").slice(0, 12);

/** 日志里一组图片描述的摘要，按顺序。 */
const digestsOf = (images: ImageDescription[] | undefined) =>
  (images ?? []).map((image) => image.sha256);

if (!BRIDGE || !UPSTREAM_LOG) {
  it.skip("对话带图需要联调桥与假上游日志（设 PAPER_READER_BRIDGE、OVERFLOW_UPSTREAM_LOG 才跑，见文件头）", () => {});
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

  const upstreamEntries = async (): Promise<UpstreamEntry[]> =>
    (await readFile(UPSTREAM_LOG, "utf8"))
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as UpstreamEntry);

  /** 日志里一条用例关心的那几样。 */
  const brief = (entries: UpstreamEntry[]) =>
    entries.map((entry) => ({
      kind: entry.kind,
      status: entry.status,
      user: entry.user,
      images: entry.images,
    }));

  /** 标题里带这几个字的会话里最新的一个（同一个桥上重跑过的话旧会话还在）。 */
  async function newestSession(titlePart: string): Promise<SessionRow> {
    const sessions = await callBridge<SessionRow[]>("list_chat_sessions", { paperId: null });
    const newest = sessions
      .filter((item) => item.title.includes(titlePart))
      .sort((a, b) => b.id - a.id)[0];
    if (!newest) throw new Error(`库里没有标题带「${titlePart}」的会话`);
    return newest;
  }

  const messagesOf = (sessionId: number) =>
    callBridge<MessageRow[]>("list_chat_messages", { sessionId });

  const storedImagesOf = (message: MessageRow | undefined): StoredImage[] =>
    message === undefined || message.images === ""
      ? []
      : (JSON.parse(message.images) as StoredImage[]);

  const textOf = (page: Page, id: string) => page.locator(tid(id)).first().innerText();

  describe.skipIf(browser === null)("对话带图 · 联调桥", () => {
    let base = "";
    /** 临时目录：给「应用里的拖放」放几个真文件。 */
    let dir = "";
    const files: Record<string, string> = {};

    beforeAll(async () => {
      const vite = await startVite();
      base = vite.base;
      (readings as { vite?: unknown }).vite = vite.server;
      dir = await mkdtemp(path.join(os.tmpdir(), "p3r5a-imageflow-"));
      const fixtures: Array<[string, Buffer]> = [
        ["小截图.png", makePng(640, 400)],
        ["大截图.png", makePng(2000, 1200)],
        ["坏图.png", Buffer.from("%PDF-1.7 这不是图片，只是扩展名叫 png\n")],
        ["论文.pdf", Buffer.from("%PDF-1.7\n%%EOF\n")],
      ];
      for (const [name, bytes] of fixtures) {
        const file = path.join(dir, name);
        await writeFile(file, bytes);
        files[name] = file;
      }
    }, 60_000);

    afterAll(async () => {
      await browser?.close();
      const vite = (readings as { vite?: { close: () => Promise<void> } }).vite;
      delete readings.vite;
      await vite?.close();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
      if (OUT_DIR) {
        await writeFile(path.join(OUT_DIR, "imageflow.json"), JSON.stringify(readings, null, 2));
      }
    });

    /**
     * 开一个新页面。scale 是 devicePixelRatio：应用里的拖放报的是物理像素，Retina 屏（2 倍）
     * 上和页面量的坐标差一倍，所以专门用 2 倍的页面走一遍那条路。
     */
    async function openPage(scale = 1): Promise<Page> {
      if (!browser) throw new Error("浏览器没起来");
      const context = await browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: scale,
        locale: "zh-CN",
      });
      const page = await context.newPage();
      await page.goto(`${base}smoke-bridge.html?bridge=${encodeURIComponent(BRIDGE)}`, {
        waitUntil: "load",
      });
      await waitFor(page, "首页", () => !!document.querySelector('[data-testid="home-view"]'));
      return page;
    }

    /** 等助手的回答写完（字先有、再不再变）。 */
    async function waitAnswer(page: Page): Promise<void> {
      await waitForStableText(page, '[data-testid="chat-scroll"]', "回答", 1500);
      await page.waitForTimeout(400);
    }

    /** 新开一个页面：首页发一句话进聊天视图，等回答流完。 */
    async function openInChat(seed: string, scale = 1): Promise<Page> {
      const page = await openPage(scale);
      await page.locator(tid("home-input")).fill(seed);
      await page.locator(tid("home-send")).click();
      await waitFor(page, "聊天视图", () => !!document.querySelector('[data-testid="chat-view"]'));
      await waitAnswer(page);
      return page;
    }

    /** 输入框（表单）中心在页面坐标里的位置。 */
    const composerCenter = (page: Page) =>
      page.locator(tid("chat-form")).evaluate((form) => {
        const rect = form.getBoundingClientRect();
        return { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 };
      });

    const composerHas = (page: Page, className: string) =>
      page
        .locator(tid("chat-form"))
        .evaluate((form, name) => form.classList.contains(name), className);

    /**
     * 一次系统拖放（应用里才有）：垫片页记着前端自己注册的 tauri://drag-* 监听，这里把事件喂给
     * 它们，走的还是应用里那条拖放处理链路（后端读文件 → 前端缩图）。position 是物理像素。
     */
    async function tauriDrag(
      page: Page,
      type: "dragEnter" | "dragOver" | "dragDrop" | "dragLeave",
      payload: Record<string, unknown>,
    ): Promise<void> {
      await page.evaluate(
        ({ type, payload }) => {
          const names: Record<string, string> = {
            dragEnter: "tauri://drag-enter",
            dragOver: "tauri://drag-over",
            dragDrop: "tauri://drag-drop",
            dragLeave: "tauri://drag-leave",
          };
          const name = names[type];
          const internals = (
            window as unknown as {
              __BRIDGE_EVENTS__: {
                callbacks: Map<number, (event: unknown) => void>;
                listens: Array<{ event: string; handler: number }>;
              };
            }
          ).__BRIDGE_EVENTS__;
          for (const item of internals.listens) {
            if (item.event !== name) continue;
            internals.callbacks.get(item.handler)?.({ event: name, id: item.handler, payload });
          }
        },
        { type, payload },
      );
      // 读文件、缩图是异步的：调用方用 waitFor 等具体的结果。
      await page.waitForTimeout(150);
    }

    /** 往输入框里粘贴；返回这次粘贴有没有被拦下（有图就拦，纯文字不拦）。 */
    async function paste(
      page: Page,
      item: { name: string; mimeType: string; base64: string } | { text: string },
    ): Promise<boolean> {
      return page.locator(tid("chat-input")).evaluate((input, item) => {
        const transfer = new DataTransfer();
        if ("text" in item) {
          transfer.setData("text/plain", item.text);
        } else {
          const binary = atob(item.base64);
          const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
          transfer.items.add(new File([bytes], item.name, { type: item.mimeType }));
        }
        const event = new ClipboardEvent("paste", {
          clipboardData: transfer,
          bubbles: true,
          cancelable: true,
        });
        // 有的浏览器不从构造参数里收 clipboardData：直接挂在事件上。
        if (event.clipboardData !== transfer) {
          Object.defineProperty(event, "clipboardData", { value: transfer });
        }
        input.dispatchEvent(event);
        return event.defaultPrevented;
      }, item);
    }

    it("带图发送：图片以 OpenAI 兼容的 image_url 到达上游，提问带着图入库，关掉再开还看得到", async () => {
      const page = await openInChat("IMAGEOK 帮我看看这两张实验截图");
      try {
        const before = (await upstreamEntries()).length;
        // 第一张 900×600（不用缩，原样发）；第二张 1600×600（最长边超过 1568，要缩）。
        await dropImages(page, 2);
        const chips = await page
          .locator(`${tid("chat-view")} ${tid("chat-image-chip")} img`)
          .evaluateAll((images) =>
            images.map((image) => (image as HTMLImageElement).src.slice(0, 30)),
          );
        const placeholder = await page.locator(tid("chat-input")).getAttribute("placeholder");
        await shot(page, "imageflow-1-chips.png");
        await page.locator(tid("chat-input")).fill("这两张图有什么区别");
        await page.locator(tid("chat-send")).click();
        await waitFor(
          page,
          "带两条缩略图的提问",
          () =>
            document.querySelectorAll('[data-testid="message-images"]')[0]?.children.length === 2,
        );
        await waitAnswer(page);

        // 上游：这一个请求里有两张图（data URL）；没有别的重试。
        const turn = (await upstreamEntries()).slice(before);
        expect(turn.map((entry) => `${entry.kind}:${entry.status}`)).toEqual(["chat:200"]);
        const sent = turn[0]?.images?.inLastUser ?? [];
        expect(turn[0]?.images?.total).toBe(2);
        expect(sent.map((image) => image.mime)).toEqual(["image/png", "image/png"]);
        expect(sent[0]?.sha256).not.toBe(sent[1]?.sha256);
        // 日志里只有格式、长度与摘要：没有 base64 正文。
        expect(JSON.stringify(turn)).not.toMatch(/iVBOR/);

        // 库里：这条提问带着两张图、模型看得到；两张都缩到了最长边不超过 1568。
        const session = await newestSession("IMAGEOK");
        const messages = await messagesOf(session.id);
        const stored = storedImagesOf(messages[2]);
        const sizes = stored.map((image) => pngSize(image.data));
        expect(messages.map((message) => message.role)).toEqual([
          "user",
          "assistant",
          "user",
          "assistant",
        ]);
        expect(messages[2]?.content).toBe("这两张图有什么区别");
        expect(stored.map((image) => image.mimeType)).toEqual(["image/png", "image/png"]);
        expect(sizes).toEqual([
          { width: 900, height: 600 },
          { width: 1568, height: 588 },
        ]);
        expect(messages[2]?.imagesSeen).toBe(true);
        // 存下来的就是发出去的那两张（摘要一致）；没带图的消息 images 是空串。
        expect(stored.map((image) => sha12(image.data))).toEqual(digestsOf(sent));
        expect(messages.slice(0, 2).map((message) => message.images)).toEqual(["", ""]);
        await shot(page, "imageflow-2-after.png");

        // 接着只发文字再问一句：上一轮的图还在历史里，随请求一起带过去。
        const beforeFollowUp = (await upstreamEntries()).length;
        await page.locator(tid("chat-input")).fill("再总结一句");
        await page.locator(tid("chat-send")).click();
        await waitAnswer(page);
        const followUp = (await upstreamEntries()).slice(beforeFollowUp);
        readings.withImages = {
          session,
          placeholderWithImages: placeholder,
          chips,
          upstream: brief(turn),
          stored: {
            count: stored.length,
            sizes,
            base64Chars: stored.map((image) => image.data.length),
            sha256: digestsOf(sent),
          },
          messageContent: messages[2]?.content,
          followUp: { upstream: brief(followUp) },
        };
        expect(chips).toEqual(["data:image/png;base64,iVBORw0K", "data:image/png;base64,iVBORw0K"]);
        expect(placeholder).toContain("配一句话，或直接发送");
        expect(followUp.map((entry) => `${entry.kind}:${entry.status}`)).toEqual(["chat:200"]);
        expect(followUp[0]?.images?.inLastUser).toEqual([]);
        expect(followUp[0]?.images?.total).toBe(2);
      } finally {
        await page.context().close();
      }

      // 关掉再开（新页面）：右栏历史会话里点开它，两张缩略图还在，点开能看大图。
      const again = await openPage();
      try {
        // 历史会话默认收起（v0.4.3/A2）：要先展开才找得到这一条。
        await ensureHistoryOpen(again);
        const session = await newestSession("IMAGEOK");
        const row = `[data-testid="ai-panel"] [data-session-id="${session.id}"] [data-testid="session-select"]`;
        await waitFor(
          again,
          "右栏会话列表里的这一条",
          (selector) => !!document.querySelector(selector),
          {
            arg: row,
          },
        );
        const rows = await again
          .locator('[data-testid="ai-panel"] [data-testid="session-select"]')
          .evaluateAll((items) =>
            items.map((item) => (item.textContent ?? "").replace(/\s+/g, " ").trim()),
          );
        await again.locator(row).click();
        // R6-A/E1：点会话行只在右栏切过去；缩略图就在右栏的消息里看（不进聊天视图）。
        await waitFor(
          again,
          "右栏切到那个会话",
          (selector: string) =>
            document.querySelector(selector)?.getAttribute("aria-current") === "true",
          { arg: row },
        );
        await waitFor(
          again,
          "重开后两张缩略图",
          () =>
            document.querySelectorAll('[data-testid="message-images"]')[0]?.children.length === 2 &&
            [...document.querySelectorAll('[data-testid="message-image"] img')].every(
              (image) => (image as HTMLImageElement).naturalWidth > 0,
            ),
        );
        await again.waitForTimeout(300);
        const loaded = await again
          .locator('[data-testid="message-image"] img')
          .evaluateAll((images) =>
            images.map((image) => {
              const element = image as HTMLImageElement;
              return `${element.naturalWidth}×${element.naturalHeight}`;
            }),
          );
        const unseenNotes = await again.locator(tid("message-images-unseen")).count();
        const shown = await again.locator(tid("chat-scroll")).innerText();

        // 大图预览：点缩略图铺满暗层，Esc 关掉。
        await again.locator(tid("message-image")).first().click();
        await again.locator(tid("image-lightbox")).waitFor({ state: "visible" });
        await again.waitForTimeout(200);
        const lightboxSize = await again
          .locator(`${tid("image-lightbox")} img`)
          .evaluate((image) => {
            const element = image as HTMLImageElement;
            return `${element.naturalWidth}×${element.naturalHeight}`;
          });
        await shot(again, "imageflow-3-lightbox.png");
        await again.keyboard.press("Escape");
        await again.locator(tid("image-lightbox")).waitFor({ state: "detached" });
        await shot(again, "imageflow-3-reopen-panel.png");

        readings.reopen = {
          panelSessionCount: rows.length,
          panelSessions: rows.slice(0, 8),
          thumbnailsLoaded: loaded,
          unseenNotes,
          panelShowsQuestion: shown.includes("这两张图有什么区别"),
          lightboxSize,
        };
        expect(loaded).toEqual(["900×600", "1568×588"]);
        expect(unseenNotes).toBe(0);
        expect(shown).toContain("这两张图有什么区别");
        expect(lightboxSize).toBe("900×600");
      } finally {
        await again.context().close();
      }
    }, 240_000);

    it("只发图不写字（右栏新会话）：标题「图片提问」，正文是空的，图照发", async () => {
      const page = await openPage();
      try {
        const before = (await upstreamEntries()).length;
        // 新会话是异步建好再切过去的，切过去时会清一次草稿：等切完再拖图。
        await page.locator(tid("session-new")).click();
        await page.waitForTimeout(800);
        await dropImages(page, 1);
        await page.locator(tid("chat-send")).click();
        await waitFor(
          page,
          "带一条缩略图的提问",
          () =>
            document.querySelectorAll('[data-testid="message-images"]')[0]?.children.length === 1,
        );
        await waitAnswer(page);

        const turn = (await upstreamEntries()).slice(before);
        const session = await newestSession("图片提问");
        const messages = await messagesOf(session.id);
        const userTextBlocks = await page.locator(`${tid("chat-message-user")} .user-text`).count();
        // 右栏的消息区不高：把提问那一条滚回视野里再存图（右栏的历史会话区也一并入镜）。
        await page.locator(tid("chat-message-user")).first().scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        const thumbnailLoaded = await page
          .locator(`${tid("chat-message-user")} ${tid("message-image")} img`)
          .evaluate((image) => (image as HTMLImageElement).naturalWidth);
        await shot(page, "imageflow-4-image-only.png");
        readings.imageOnly = {
          session,
          upstream: brief(turn),
          userMessageContent: messages[0]?.content,
          userMessageImages: storedImagesOf(messages[0]).length,
          userMessageImagesSeen: messages[0]?.imagesSeen,
          userTextBlocks,
          thumbnailLoaded,
          answerHead: messages[1]?.content.slice(0, 40),
        };
        expect(turn.map((entry) => `${entry.kind}:${entry.status}`)).toEqual(["chat:200"]);
        expect(turn[0]?.images?.total).toBe(1);
        // 模型收到的是一句替读者说明的话，不是空白。
        expect(turn[0]?.user).toContain("我只发了图片，没有写文字");
        expect(session.title).toBe("图片提问");
        expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
        expect(messages[0]?.content).toBe("");
        expect(storedImagesOf(messages[0])).toHaveLength(1);
        expect(messages[0]?.imagesSeen).toBe(true);
        expect(messages[1]?.content).not.toBe("");
        // 界面上：提问气泡里只有缩略图，没有空的正文块。
        expect(userTextBlocks).toBe(0);
        expect(thumbnailLoaded).toBe(900);
      } finally {
        await page.context().close();
      }
    }, 180_000);

    it("粘贴、「+」选、应用里的拖放（后端按文件头读文件）：三条进路都到上游；chips 可以删；落在输入框外的不收", async () => {
      // 2 倍屏：系统拖放报的物理像素是页面坐标的两倍。
      const page = await openInChat("THREEWAYS 三条进路各来一张", 2);
      try {
        const before = (await upstreamEntries()).length;
        const center = await composerCenter(page);
        const over = { x: center.x * 2, y: center.y * 2 };
        const far = { x: 8, y: 8 };

        // 粘贴：剪贴板里有图就收图；纯文字的粘贴不拦，照旧交给输入框。
        const pasted = await paste(page, {
          name: "粘贴的截图.png",
          mimeType: "image/png",
          base64: makePng(640, 400).toString("base64"),
        });
        const typed = await paste(page, { text: "补一句" });
        await waitFor(
          page,
          "粘贴的 chip",
          () => document.querySelectorAll('[data-testid="chat-image-chip"]').length === 1,
        );

        // 「+」选：背后的选择框（真应用里是系统文件框，这里直接给它文件）。
        await page.locator(tid("chat-image-input")).setInputFiles({
          name: "选的图.png",
          mimeType: "image/png",
          buffer: makePng(800, 500),
        });
        await waitFor(
          page,
          "选进来的 chip",
          () => document.querySelectorAll('[data-testid="chat-image-chip"]').length === 2,
        );

        // 应用里的拖放：拖着东西悬在输入框上才描边；落在输入框外的不收。
        await tauriDrag(page, "dragEnter", {
          type: "dragEnter",
          paths: [files["大截图.png"]],
          position: far,
        });
        const outlineWhenOutside = await composerHas(page, "drag-over");
        await tauriDrag(page, "dragOver", { type: "dragOver", position: over });
        const outlineWhenOver = await composerHas(page, "drag-over");
        await shot(page, "imageflow-5-drag-over.png");
        await tauriDrag(page, "dragDrop", {
          type: "dragDrop",
          paths: [files["大截图.png"]],
          position: far,
        });
        await page.waitForTimeout(400);
        const chipsAfterOutsideDrop = await page.locator(tid("chat-image-chip")).count();
        await tauriDrag(page, "dragDrop", {
          type: "dragDrop",
          paths: [files["大截图.png"]],
          position: over,
        });
        await waitFor(
          page,
          "拖进来的 chip",
          () => document.querySelectorAll('[data-testid="chat-image-chip"]').length === 3,
        );
        const outlineAfterDrop = await composerHas(page, "drag-over");

        // 缩略 chips 可以逐张删：删掉粘贴的那一张。
        await page.locator(tid("chat-image-remove")).first().click();
        await waitFor(
          page,
          "删掉一张 chip",
          () => document.querySelectorAll('[data-testid="chat-image-chip"]').length === 2,
        );
        await shot(page, "imageflow-5-three-ways.png");
        await page.locator(tid("chat-input")).fill("THREEWAYS 这两张对比一下");
        await page.locator(tid("chat-send")).click();
        await waitFor(
          page,
          "带两条缩略图的提问",
          () =>
            document.querySelectorAll('[data-testid="message-images"]')[0]?.children.length === 2,
        );
        await waitAnswer(page);

        const turn = (await upstreamEntries()).slice(before);
        const session = await newestSession("THREEWAYS");
        const messages = await messagesOf(session.id);
        const stored = storedImagesOf(messages[2]);
        const sizes = stored.map((image) => pngSize(image.data));
        const sent = turn[0]?.images?.inLastUser ?? [];
        readings.threeWays = {
          deviceScaleFactor: await page.evaluate(() => window.devicePixelRatio),
          pasteWithImagePrevented: pasted,
          pasteTextPrevented: typed,
          outlineWhenOutside,
          outlineWhenOver,
          outlineAfterDrop,
          chipsAfterOutsideDrop,
          upstream: brief(turn),
          stored: {
            count: stored.length,
            sizes,
            base64Chars: stored.map((image) => image.data.length),
          },
        };
        expect(pasted).toBe(true);
        expect(typed).toBe(false);
        expect(outlineWhenOutside).toBe(false);
        expect(outlineWhenOver).toBe(true);
        expect(outlineAfterDrop).toBe(false);
        expect(chipsAfterOutsideDrop).toBe(2);
        // 一个请求，两张图：「+」选的那张原样发（800×500），拖进来的那张 2000×1200 缩到 1568×941。
        expect(turn.map((entry) => `${entry.kind}:${entry.status}`)).toEqual(["chat:200"]);
        expect(turn[0]?.images?.total).toBe(2);
        expect(sent.map((image) => image.mime)).toEqual(["image/png", "image/png"]);
        expect(sizes).toEqual([
          { width: 800, height: 500 },
          { width: 1568, height: 941 },
        ]);
        expect(stored.map((image) => sha12(image.data))).toEqual(digestsOf(sent));
        expect(messages[2]?.content).toBe("THREEWAYS 这两张对比一下");
        expect(messages[2]?.imagesSeen).toBe(true);
      } finally {
        await page.context().close();
      }
    }, 180_000);

    it("读不出来、不是图片：报一句人话，什么都不加", async () => {
      const page = await openInChat("BADFILES 这几种文件加不进来");
      try {
        const center = await composerCenter(page);
        const at = { x: center.x, y: center.y };
        const errors: Record<string, string> = {};
        const errorText = () => textOf(page, "chat-error");
        const waitError = (what: string, part: string) =>
          waitFor(
            page,
            what,
            (part) =>
              (document.querySelector('[data-testid="chat-error"]')?.textContent ?? "").includes(
                part,
              ),
            { arg: part },
          );

        // 扩展名叫 .png、内容不是图片：后端按文件头认出来，报格式不支持。
        await tauriDrag(page, "dragDrop", {
          type: "dragDrop",
          paths: [files["坏图.png"]],
          position: at,
        });
        await waitError("坏图的提示", "暂不支持这种图片格式");
        errors.corrupt = await errorText();
        await page.locator(tid("chat-error-dismiss")).click();

        // 拖进来的是文献：对话里只收图片，提示去文献列表导入。
        await tauriDrag(page, "dragDrop", {
          type: "dragDrop",
          paths: [files["论文.pdf"]],
          position: at,
        });
        await waitError("文献的提示", "对话里只能加图片");
        errors.paper = await errorText();
        await shot(page, "imageflow-6-paper-dropped.png");
        await page.locator(tid("chat-error-dismiss")).click();

        // 文件已经不在了。
        await tauriDrag(page, "dragDrop", {
          type: "dragDrop",
          paths: [path.join(dir, "已经不在了.png")],
          position: at,
        });
        await waitError("文件不在的提示", "读不到这个文件");
        errors.missing = await errorText();
        await page.locator(tid("chat-error-dismiss")).click();

        // 「+」选了个文献（系统文件框按 accept 过滤，这里是硬塞）。
        await page.locator(tid("chat-image-input")).setInputFiles({
          name: "论文.pdf",
          mimeType: "application/pdf",
          buffer: Buffer.from("%PDF-1.7\n"),
        });
        await waitError("选了文献的提示", "对话里只能加图片");
        errors.pickedPaper = await errorText();

        const chips = await page.locator(tid("chat-image-chip")).count();
        const sendDisabled = await page.locator(tid("chat-send")).isDisabled();
        readings.badFiles = { ...errors, chips, sendDisabled };
        expect(errors.corrupt).toContain("坏图.png：");
        expect(errors.paper).toContain("文献请拖到文献列表里导入");
        expect(errors.pickedPaper).toContain("文献请从首页或文献列表导入");
        expect(errors.missing).toContain("已经不在了.png：");
        expect(chips).toBe(0);
        expect(sendDisabled).toBe(true);
      } finally {
        await page.context().close();
      }
    }, 120_000);

    it("read_image_file（桥上直调）：按文件头认格式，读回来的就是文件内容", async () => {
      const read = (file: string) =>
        callBridge<StoredImage>("read_image_file", { path: file }).catch((error: unknown) =>
          String(error),
        );
      const png = await read(files["小截图.png"]);
      const wrongExtension = await read(files["坏图.png"]);
      const directory = await read(dir);
      const missing = await read(path.join(dir, "没有这个文件.png"));
      readings.readImageFile = {
        png: typeof png === "object" ? { mimeType: png.mimeType, chars: png.data.length } : png,
        wrongExtension,
        directory,
        missing,
      };
      expect(png).toEqual({
        mimeType: "image/png",
        data: makePng(640, 400).toString("base64"),
      });
      expect(String(wrongExtension)).toContain("暂不支持这种图片格式");
      expect(String(directory)).toContain("这是一份目录或别的特殊文件，不是图片");
      expect(String(missing)).toContain("读不到这个文件");
    }, 60_000);

    it("模型不支持图片（IMGFAIL）：上游先收到带图的请求并回 400，主应用去掉图重问；界面标「模型没有看到」", async () => {
      const page = await openInChat("IMGFAIL 这张图说明了什么");
      try {
        const before = (await upstreamEntries()).length;
        await dropImages(page, 1);
        await page.locator(tid("chat-input")).fill("IMGFAIL 第二张图：曲线为什么是平的");
        await page.locator(tid("chat-send")).click();
        await waitFor(
          page,
          "模型没看到图片的说明",
          () => !!document.querySelector('[data-testid="message-images-unseen"]'),
        );
        await waitAnswer(page);

        // 上游：第一个请求带着图、回了 400；紧接着同一个问题的请求没有图、回了正文。
        const turn = (await upstreamEntries()).slice(before);
        const notice = await textOf(page, "chat-degraded");
        const dimmed = await page
          .locator(tid("message-images"))
          .evaluate((element) => element.classList.contains("unseen"));
        const note = await textOf(page, "message-images-unseen");
        const answerBackend = await page.locator(tid("chat-message-backend")).last().innerText();
        await shot(page, "imageflow-7-unsupported.png");

        const session = await newestSession("IMGFAIL 这张图说明了什么");
        const messages = await messagesOf(session.id);
        readings.unsupported = {
          session,
          upstream: brief(turn),
          notice,
          dimmed,
          note,
          answerBackend,
          storedImages: storedImagesOf(messages[2]).length,
          imagesSeen: messages[2]?.imagesSeen,
          content: messages[2]?.content,
        };
        expect(turn.map((entry) => `${entry.kind}:${entry.status}`)).toEqual([
          "imgfail:400",
          "chat:200",
        ]);
        expect(turn[0]?.images?.total).toBe(1);
        expect(turn[1]?.images).toBeUndefined();
        expect(turn[1]?.user).toContain("IMGFAIL 第二张图");
        // 提示后面跟服务商的原话（去掉状态码和 JSON 外壳）。
        expect(notice).toBe(
          "当前模型不支持图片，已去掉图片、只按文字重新提问。（image content is not supported by this model）",
        );
        expect(dimmed).toBe(true);
        expect(note).toBe("模型没有看到这些图片（当前模型或通道不支持图片）");
        // 这一轮不是降级：回答照常是科研助手答的。
        expect(answerBackend).toBe("科研助手");
        // 图照常入库（界面照常显示），记「模型没看到」。
        expect(storedImagesOf(messages[2])).toHaveLength(1);
        expect(messages[2]?.imagesSeen).toBe(false);
        expect(messages[2]?.content).toBe("IMGFAIL 第二张图：曲线为什么是平的");
      } finally {
        await page.context().close();
      }
    }, 180_000);

    it("记住了：之后再带图发，不再先失败一次（请求里直接没有图）", async () => {
      const page = await openInChat("REMEMBER 上一轮已经知道这个模型不看图");
      try {
        const before = (await upstreamEntries()).length;
        await dropImages(page, 1);
        await page.locator(tid("chat-input")).fill("那这张呢");
        await page.locator(tid("chat-send")).click();
        await waitFor(
          page,
          "模型没看到图片的说明",
          () => !!document.querySelector('[data-testid="message-images-unseen"]'),
        );
        await waitAnswer(page);

        const turn = (await upstreamEntries()).slice(before);
        const notice = await textOf(page, "chat-degraded");
        const session = await newestSession("REMEMBER");
        const messages = await messagesOf(session.id);
        const unseenNotes = await page.locator(tid("message-images-unseen")).count();
        readings.remembered = {
          session,
          upstream: brief(turn),
          notice,
          unseenNotes,
          storedImages: storedImagesOf(messages[2]).length,
          imagesSeen: messages[2]?.imagesSeen,
        };
        // 带图的这一句只有一个请求：没有 400，请求里没有图。
        expect(turn.map((entry) => `${entry.kind}:${entry.status}`)).toEqual(["chat:200"]);
        expect(turn[0]?.images).toBeUndefined();
        expect(turn[0]?.user).toBe("那这张呢");
        expect(notice).toBe("当前模型不支持图片，这次没有发送图片，只按文字提问。");
        expect(unseenNotes).toBe(1);
        expect(storedImagesOf(messages[2])).toHaveLength(1);
        expect(messages[2]?.imagesSeen).toBe(false);
      } finally {
        await page.context().close();
      }
    }, 180_000);
  });
}
