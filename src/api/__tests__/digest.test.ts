import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import {
  kgSegmentSpans,
  outlineDigestFocus,
  outlineDigestPutInputs,
  outlineDigestRetry,
  outlineDigestStatus,
  outlineDigestSync,
} from "../digest";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.invoke.mockResolvedValue(undefined);
});

describe("脉络页每一节内容的 API（P5E2/F1、F3）：命令名与载荷同 Rust 端对得上", () => {
  it("分段范围：只带文献号", async () => {
    await kgSegmentSpans(9);
    expect(mocks.invoke).toHaveBeenCalledWith("kg_segment_spans", { paperId: 9 });
  });

  it("报节目录：节键、标题、层级、目录顺序、指纹，外加当前所在的节（没有就是 null）", async () => {
    const items = [
      { key: "0", title: "Introduction", level: 0, position: 0, fingerprint: "a1" },
      { key: "1", title: "Method", level: 0, position: 1, fingerprint: "b2" },
    ];
    await outlineDigestSync(9, items, "1");
    await outlineDigestSync(9, items, null);
    expect(mocks.invoke).toHaveBeenNthCalledWith(1, "outline_digest_sync", {
      paperId: 9,
      items,
      currentKey: "1",
    });
    expect(mocks.invoke).toHaveBeenNthCalledWith(2, "outline_digest_sync", {
      paperId: 9,
      items,
      currentKey: null,
    });
  });

  it("补送输入：只送节键、指纹、编号段落——每段的锚留在前端，不上后端", async () => {
    const sent = await outlineDigestPutInputs(9, [
      {
        key: "1",
        fingerprint: "b2",
        paragraphs: ["第一段。", "第二段。"],
        anchors: [
          { block: 3, page: 1, needle: "第一段。" },
          { block: 4, page: 1, needle: "第二段。" },
        ],
      },
    ]);
    expect(sent).toBeUndefined();
    expect(mocks.invoke).toHaveBeenCalledWith("outline_digest_put_inputs", {
      paperId: 9,
      inputs: [{ key: "1", fingerprint: "b2", paragraphs: ["第一段。", "第二段。"] }],
    });
  });

  it("读状态、重试、排到最前面", async () => {
    await outlineDigestStatus(9);
    await outlineDigestRetry(9, "1");
    await outlineDigestFocus(9, "2");
    expect(mocks.invoke).toHaveBeenNthCalledWith(1, "outline_digest_status", { paperId: 9 });
    expect(mocks.invoke).toHaveBeenNthCalledWith(2, "outline_digest_retry", {
      paperId: 9,
      key: "1",
    });
    expect(mocks.invoke).toHaveBeenNthCalledWith(3, "outline_digest_focus", {
      paperId: 9,
      key: "2",
    });
  });
});
