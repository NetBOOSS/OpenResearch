import { describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import type { PageViewport } from "pdfjs-dist";
import PdfPage from "../PdfPage.vue";
import type { RenderablePage } from "../PdfPage.vue";

const mocks = vi.hoisted(() => ({ textLayerParams: vi.fn() }));

// 假的 pdf.js：只记下 TextLayer 拿到的参数（挂载元素 + viewport）。
vi.mock("../../../reader/pdfjs", () => ({
  loadPdf: vi.fn(),
  pdfjsLib: {
    TextLayer: class {
      constructor(params: unknown) {
        mocks.textLayerParams(params);
      }
      render() {
        return Promise.resolve();
      }
      cancel() {}
    },
  },
}));

function fakePage(): RenderablePage {
  return {
    pageNumber: 1,
    getViewport: ({ scale }) =>
      ({
        width: 600 * scale,
        height: 800 * scale,
        viewBox: [0, 0, 600, 800],
        scale,
      }) as PageViewport,
    render: () => ({ promise: Promise.resolve() }),
    streamTextContent: () =>
      new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
    cleanup: () => {},
  };
}

/** 最近一次交给 pdf.js TextLayer 的挂载元素。 */
function lastMount(): HTMLElement {
  const params = mocks.textLayerParams.mock.lastCall?.[0] as
    { container?: HTMLElement } | undefined;
  if (!params?.container) {
    throw new Error("pdf.js TextLayer 还没被构造过");
  }
  return params.container;
}

describe("PdfPage：文本层", () => {
  it("文本层的挂载元素上写着当前缩放（pdf.js 的字号公式 = 总缩放 × 字高，总缩放得我们来给）", async () => {
    mount(PdfPage, { props: { getPage: async () => fakePage(), pageNumber: 1, scale: 1.25 } });
    await flushPromises();
    expect(lastMount().style.getPropertyValue("--total-scale-factor")).toBe("1.25");
  });

  it("缩放后文本层重新生成，总缩放跟着换", async () => {
    const wrapper = mount(PdfPage, {
      props: { getPage: async () => fakePage(), pageNumber: 1, scale: 1.25 },
    });
    await flushPromises();
    const before = mocks.textLayerParams.mock.calls.length;
    await wrapper.setProps({ scale: 2 });
    await flushPromises();
    expect(mocks.textLayerParams.mock.calls.length).toBe(before + 1);
    expect(lastMount().style.getPropertyValue("--total-scale-factor")).toBe("2");
  });
});
