// @vitest-environment node
/**
 * v0.4.7 目录导入的桥侧取证：真实前端 + 真实 Rust 命令本体 + 临时库，不碰用户数据。
 *
 * 只在同时设了 PAPER_READER_BRIDGE、OVERFLOW_OUT_DIR、V047_EVIDENCE=1、V047_FILES_DIR 时跑
 * （平时一条 skip）。取证内容：
 * - A：四入口（工具条、目录行按钮、右键菜单、系统文件拖到目录节点）各自的落点目录读数；
 * - B：10 个混合文件（8 PDF + 2 非 PDF）：非 PDF 只提示并逐个列出；
 * - C：20 个 PDF：运行中计数 / 进度 / 停止后「未处理」读数；
 * - D：单篇失败重试、目录被删提示、首页拖入 PDF 进起名流程。
 *
 * 跑法：
 *   1. `cd src-tauri && cargo run --example m5_ui_bridge -- 18003 http://127.0.0.1:18000/v1 test-model $V047_DATA`
 *   2. `V047_EVIDENCE=1 PAPER_READER_BRIDGE=http://127.0.0.1:18003 \
 *      OVERFLOW_OUT_DIR=docs/reports/assets/v047-directory-import \
 *      V047_FILES_DIR=<准备好的 PDF 目录> pnpm vitest run src/__tests__/overflow/v047DirectoryImport.test.ts`
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright-core";
import { mkdirSync, copyFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BRIDGE, OUT_DIR, launchBrowser, openApp, shot, startVite, waitFor } from "./harness";

const RUN =
  BRIDGE !== "" &&
  OUT_DIR !== "" &&
  process.env.V047_EVIDENCE === "1" &&
  process.env.V047_FILES_DIR !== undefined;
const FILES = process.env.V047_FILES_DIR ?? "";
const FIXTURE = fileURLToPath(
  new URL("../../../src-tauri/tests/fixtures/1406.2661.pdf", import.meta.url),
);

const tid = (id: string) => `[data-testid="${id}"]`;

interface PaperRow {
  id: number;
  collectionId: number | null;
  title: string;
  filePath: string;
}

interface CollectionRow {
  id: number;
  name: string;
  parentId: number | null;
}

const readings: Record<string, unknown> = {};

async function callBridge<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`${BRIDGE}/invoke`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cmd, args }),
  });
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

function prepareFile(name: string, marker: string): string {
  const target = path.join(FILES, name);
  copyFileSync(FIXTURE, target);
  writeFileSync(target, `\n%v047-${marker}\n`, { flag: "a" });
  return target;
}

async function stubPicker(page: Page, paths: string[]): Promise<void> {
  await page.evaluate((picked) => {
    const win = window as unknown as {
      __TAURI_INTERNALS__: { invoke: (...args: unknown[]) => unknown };
      __V047_PICK?: string[];
      __V047_PICK_STUBBED?: boolean;
    };
    if (!win.__V047_PICK_STUBBED) {
      win.__V047_PICK_STUBBED = true;
      const original = win.__TAURI_INTERNALS__.invoke.bind(win.__TAURI_INTERNALS__);
      win.__TAURI_INTERNALS__.invoke = (...args: unknown[]) =>
        args[0] === "plugin:dialog|open"
          ? Promise.resolve(win.__V047_PICK ?? [])
          : original(...args);
    }
    win.__V047_PICK = picked;
  }, paths);
}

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
  await page.waitForTimeout(150);
}

async function centerOf(page: Page, id: string): Promise<{ x: number; y: number }> {
  return page.locator(tid(id)).evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 };
  });
}

async function physical(
  page: Page,
  point: { x: number; y: number },
): Promise<{ x: number; y: number }> {
  const ratio = await page.evaluate(() => window.devicePixelRatio || 1);
  return { x: point.x * ratio, y: point.y * ratio };
}

async function waitSummary(page: Page): Promise<string> {
  await waitFor(page, "导入汇总", () => !!document.querySelector('[data-testid="import-summary"]'));
  return page.locator(tid("import-summary")).innerText();
}

async function dismissPanel(page: Page): Promise<void> {
  const button = page.locator(tid("import-dismiss"));
  if ((await button.count()) > 0) {
    await button.click();
    await page.waitForTimeout(100);
  }
}

async function papers(): Promise<PaperRow[]> {
  return callBridge<PaperRow[]>("list_papers", { scope: { kind: "all" } });
}

async function collectionIdOf(fileName: string): Promise<number | null> {
  const rows = await papers();
  const hit = rows.find((row) => row.title !== "" && row.filePath.includes(fileName));
  return hit?.collectionId ?? null;
}

describe.skipIf(!RUN)("v0.4.7 目录导入（联调桥）", () => {
  let browser: Browser | null = null;
  let base = "";
  let vite: Awaited<ReturnType<typeof startVite>> | null = null;

  beforeAll(async () => {
    mkdirSync(OUT_DIR, { recursive: true });
    browser = await launchBrowser();
    vite = await startVite();
    base = vite.base;
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await vite?.server.close();
    if (OUT_DIR) {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        path.join(OUT_DIR, "v047-directory-import-bridge.json"),
        JSON.stringify(readings, null, 2),
      );
    }
  });

  it("A-D：四入口、混传、进度停止、重试、目录被删、首页拖入", async () => {
    expect(browser).not.toBeNull();
    const collectionA = await callBridge<CollectionRow>("create_collection", {
      parentId: null,
      name: "四入口",
    });
    const collectionB = await callBridge<CollectionRow>("create_collection", {
      parentId: null,
      name: "混传与进度",
    });
    const collectionD = await callBridge<CollectionRow>("create_collection", {
      parentId: null,
      name: "失败与重试",
    });

    const { page } = await openApp(browser!, base, "bridge");
    try {
      await waitFor(page, "首页", () => !!document.querySelector('[data-testid="home-view"]'));
      await page.locator(tid("scope-all")).click();
      await waitFor(
        page,
        "文献列表",
        () => !!document.querySelector('[data-testid="import-button"]'),
      );

      const entryReadings: Record<string, unknown> = {};

      // A1：选中目录后，工具条「导入文献」的落点是该目录。
      await page.locator(tid(`collection-node-${collectionA.id}`)).click();
      await stubPicker(page, [prepareFile("a-toolbar.pdf", "toolbar")]);
      await page.locator(tid("import-button")).click();
      entryReadings.toolbar = {
        summary: await waitSummary(page),
        collectionId: await collectionIdOf("a-toolbar.pdf"),
      };
      await shot(page, "a1-toolbar.png");
      await dismissPanel(page);

      // A2：目录行 hover 的 28×28「导入」按钮。
      await stubPicker(page, [prepareFile("a-row.pdf", "row")]);
      await page.locator(tid(`collection-import-${collectionA.id}`)).click();
      entryReadings.rowButton = {
        summary: await waitSummary(page),
        collectionId: await collectionIdOf("a-row.pdf"),
      };
      await shot(page, "a2-row-button.png");
      await dismissPanel(page);

      // A3：目录右键菜单「导入文献到此目录…」。
      await stubPicker(page, [prepareFile("a-menu.pdf", "menu")]);
      await page.locator(tid(`collection-node-${collectionA.id}`)).click({ button: "right" });
      await shot(page, "a3-context-menu.png");
      await page.locator(tid(`collection-menu-${collectionA.id}-import`)).click();
      entryReadings.contextMenu = {
        summary: await waitSummary(page),
        collectionId: await collectionIdOf("a-menu.pdf"),
      };
      await shot(page, "a3-context-menu-import.png");
      await dismissPanel(page);

      // A4：系统文件拖到目录节点（拖进 / 拖出 / 松手），按光标坐标命中。
      const dragTarget = await centerOf(page, `collection-node-${collectionB.id}`);
      const physicalPoint = await physical(page, dragTarget);
      await tauriDrag(page, "dragOver", { position: physicalPoint });
      const highlight = await page
        .locator(tid(`collection-node-${collectionB.id}`))
        .evaluate((element) => element.classList.contains("drop-hover"));
      await shot(page, "a4-drag-highlight.png");
      await tauriDrag(page, "dragDrop", {
        paths: [prepareFile("a-drag.pdf", "drag")],
        position: physicalPoint,
      });
      entryReadings.dropOnDirectory = {
        highlight,
        summary: await waitSummary(page),
        collectionId: await collectionIdOf("a-drag.pdf"),
      };
      await shot(page, "a4-drop-summary.png");
      await dismissPanel(page);
      readings.A = entryReadings;

      // B：10 个混合文件（8 PDF + 2 非 PDF）。
      const mixed = [
        "b01.pdf",
        "b02.pdf",
        "b03.pdf",
        "b04.pdf",
        "b05.pdf",
        "b06.pdf",
        "b07.pdf",
        "b08.pdf",
      ].map((name, index) => prepareFile(name, `mixed-${index}`));
      mixed.push(path.join(FILES, "notes.txt"));
      mixed.push(path.join(FILES, "cover.png"));
      writeFileSync(path.join(FILES, "notes.txt"), "not a pdf\n");
      writeFileSync(path.join(FILES, "cover.png"), "not an image\n");
      await page.locator(tid(`collection-node-${collectionB.id}`)).click();
      await stubPicker(page, mixed);
      await page.locator(tid("import-button")).click();
      const mixedSummary = await waitSummary(page);
      const mixedRejected = await page.locator(tid("import-rejected")).innerText();
      const mixedRows = await page.locator(tid("import-file-row")).count();
      readings.B = {
        summary: mixedSummary,
        rejected: mixedRejected,
        rows: mixedRows,
        collectionIds: (await papers())
          .filter((row) => row.filePath.includes("b0"))
          .map((row) => row.collectionId),
      };
      await shot(page, "b-mixed-files.png");
      await dismissPanel(page);

      // C：20 个 PDF 的进度与停止。
      const batch = Array.from({ length: 20 }, (_, index) =>
        prepareFile(`c-${String(index + 1).padStart(2, "0")}.pdf`, `batch-${index}`),
      );
      const beforeCount = (await papers()).length;
      await stubPicker(page, batch);
      await page.locator(tid("import-button")).click();
      let mid = "";
      for (let i = 0; i < 200 && mid === ""; i += 1) {
        await page.waitForTimeout(25);
        const count = await page.locator(tid("import-progress-count")).count();
        if (count > 0) {
          const text = await page.locator(tid("import-progress-count")).innerText();
          const match = /(\d+)\s*\/\s*(\d+)/u.exec(text);
          if (match && Number(match[1]) > 0 && Number(match[1]) < Number(match[2])) {
            mid = text;
            break;
          }
        }
      }
      const stopButton = page.locator(tid("import-stop"));
      if ((await stopButton.count()) > 0) {
        await stopButton.click();
      }
      const stopSummary = await waitSummary(page);
      const afterCount = (await papers()).length;
      readings.C = {
        midProgress: mid,
        summary: stopSummary,
        papersBefore: beforeCount,
        papersAfter: afterCount,
        added: afterCount - beforeCount,
      };
      await shot(page, "c-stop-summary.png");
      await dismissPanel(page);

      // E1：同一内容再导入到别的目录 → 重复提示所在目录 +「移动到本目录」只调 move_paper。
      const duplicateFile = prepareFile("dup.pdf", "duplicate");
      await page.locator(tid(`collection-node-${collectionA.id}`)).click();
      await stubPicker(page, [duplicateFile]);
      await page.locator(tid("import-button")).click();
      await waitSummary(page);
      await dismissPanel(page);

      await page.locator(tid(`collection-node-${collectionB.id}`)).click();
      await stubPicker(page, [duplicateFile]);
      await page.locator(tid("import-button")).click();
      const duplicateSummary = await waitSummary(page);
      const duplicateRow = await page.locator(tid("import-file-row")).innerText();
      const duplicateBefore = (await papers()).find((row) =>
        row.filePath.endsWith("dup.pdf"),
      )?.collectionId;
      await page.locator(tid("import-move-to-target")).click();
      await page.waitForTimeout(300);
      const duplicateAfter = (await papers()).find((row) =>
        row.filePath.endsWith("dup.pdf"),
      )?.collectionId;
      readings.E1 = {
        summary: duplicateSummary,
        row: duplicateRow,
        collectionBefore: duplicateBefore,
        collectionAfter: duplicateAfter,
      };
      await shot(page, "e1-duplicate-move.png");
      await dismissPanel(page);

      // E2：同名不同内容 → 第二份落库文件名带 8 位哈希前缀。
      const sameDirA = path.join(FILES, "same-a");
      const sameDirB = path.join(FILES, "same-b");
      mkdirSync(sameDirA, { recursive: true });
      mkdirSync(sameDirB, { recursive: true });
      const sameA = path.join(sameDirA, "same-name.pdf");
      const sameB = path.join(sameDirB, "same-name.pdf");
      copyFileSync(FIXTURE, sameA);
      writeFileSync(sameA, "\n%v047-same-a\n", { flag: "a" });
      copyFileSync(FIXTURE, sameB);
      writeFileSync(sameB, "\n%v047-same-b\n", { flag: "a" });
      await stubPicker(page, [sameA, sameB]);
      await page.locator(tid("import-button")).click();
      const sameSummary = await waitSummary(page);
      const sameNames = (await papers())
        .filter((row) => row.filePath.includes("same-name.pdf"))
        .map((row) => row.filePath);
      readings.E2 = { summary: sameSummary, filePaths: sameNames };
      await shot(page, "e2-same-name-hash-prefix.png");
      await dismissPanel(page);

      // E3：裸 PDF（只有 %PDF 头）→ 照常入库 + 「未能读取标题/作者」warn。
      await stubPicker(page, [path.join(FILES, "bare.pdf")]);
      await page.locator(tid("import-button")).click();
      const bareSummary = await waitSummary(page);
      const bareRow = await page.locator(tid("import-file-row")).innerText();
      readings.E3 = { summary: bareSummary, row: bareRow };
      await shot(page, "e3-metadata-missing.png");
      await dismissPanel(page);

      // D1：单篇失败重试（fake.pdf 不是 PDF → 失败 → 换成真 PDF → 重试成功）。
      const fake = path.join(FILES, "fake.pdf");
      writeFileSync(fake, "this is not a pdf\n");
      await page.locator(tid(`collection-node-${collectionD.id}`)).click();
      await stubPicker(page, [fake]);
      await page.locator(tid("import-button")).click();
      const failedSummary = await waitSummary(page);
      const failedRow = await page.locator(tid("import-file-row")).innerText();
      await shot(page, "d1-failed.png");
      copyFileSync(FIXTURE, fake);
      writeFileSync(fake, "\n%v047-retry-after-fix\n", { flag: "a" });
      await page.locator(tid("import-retry-one")).click();
      const retrySummary = await waitSummary(page);
      readings.D1 = {
        failedSummary,
        failedRow,
        retrySummary,
        collectionId: await collectionIdOf("fake.pdf"),
      };
      await shot(page, "d1-retry-success.png");
      await dismissPanel(page);

      // D2：选中目录后被删 → 导入失败并提示「目标目录不存在」。
      await page.locator(tid(`collection-node-${collectionD.id}`)).click();
      await callBridge("delete_collection", { id: collectionD.id });
      await stubPicker(page, [prepareFile("d-stale.pdf", "stale")]);
      await page.locator(tid("import-button")).click();
      const staleSummary = await waitSummary(page);
      const staleRow = await page.locator(tid("import-file-row")).innerText();
      readings.D2 = { summary: staleSummary, row: staleRow };
      await shot(page, "d2-collection-deleted.png");
      await dismissPanel(page);

      // D3：首页拖入 PDF → 进附件并弹起名确认框（同一条建目录 / 导入流程）。
      await page.locator(tid("sidebar-home-entry")).click();
      await waitFor(page, "首页", () => !!document.querySelector('[data-testid="home-view"]'));
      const homePoint = await centerOf(page, "home-composer");
      await tauriDrag(page, "dragDrop", {
        paths: [prepareFile("d-home-1.pdf", "home1"), prepareFile("d-home-2.pdf", "home2")],
        position: await physical(page, homePoint),
      });
      await waitFor(
        page,
        "目录名确认框",
        () => !!document.querySelector('[data-testid="home-name-confirm"]'),
      );
      const chips = await page.locator(tid("attach-chips")).innerText();
      readings.D3 = { chips, confirmVisible: true };
      await shot(page, "d3-home-drop.png");
      await page.locator(tid("home-dir-cancel")).click();

      // 断言只挑关键读数：其余落进 evidence JSON。
      expect(entryReadings.toolbar).toMatchObject({ collectionId: collectionA.id });
      expect(entryReadings.rowButton).toMatchObject({ collectionId: collectionA.id });
      expect(entryReadings.dropOnDirectory).toMatchObject({
        highlight: true,
        collectionId: collectionB.id,
      });
      expect(mixedSummary).toContain("成功 8");
      expect(mixedRejected).toContain("notes.txt");
      expect(mixedRows).toBe(8);
      expect(readings.B).toMatchObject({
        collectionIds: expect.any(Array),
      });
      expect(
        (readings.B as { collectionIds: number[] }).collectionIds.every(
          (id) => id === collectionB.id,
        ),
      ).toBe(true);
      expect(mid).not.toBe("");
      expect(stopSummary).toContain("未处理");
      expect(afterCount).toBeGreaterThan(beforeCount);
      expect(duplicateSummary).toContain("重复 1");
      expect(duplicateRow).toContain("四入口");
      expect(duplicateBefore).toBe(collectionA.id);
      expect(duplicateAfter).toBe(collectionB.id);
      expect(sameSummary).toContain("成功 2");
      expect(sameNames).toHaveLength(2);
      expect(sameNames.some((name) => name === "papers/same-name.pdf")).toBe(true);
      expect(
        sameNames.some((name) => /^[0-9a-f]{8}-same-name\.pdf$/u.test(name.replace("papers/", ""))),
      ).toBe(true);
      expect(bareRow).toContain("已导入，但未能读取标题/作者");
      expect(failedRow).toContain("不是有效的 PDF 文件");
      expect(retrySummary).toContain("成功 1");
      expect(staleRow).toContain("目标目录不存在");
      expect(chips).toContain("d-home-1.pdf");
    } finally {
      await page.close();
    }
  }, 300_000);
});
