import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GLOBE_DARK, GlobeEngine, type GlobeData } from "../globe";

/**
 * globe 引擎的交互回归（v0.4 R2 真窗口取证抓出来的 bug）：处理器曾以普通方法传给
 * addEventListener，this 落在宿主元素上，真窗口里每次 pointermove 都抛
 * `this.nodeAt is not a function`——悬停 / 点选 / 拖拽 / 缩放全瞎，而单测因为都走
 * 组件 emit 没经过 DOM 监听，全程绿灯。这里直接实例化引擎，用合成事件走**真实监听
 * 路径**：悬停命中、悬停期间自转停、移开恢复、点按选中。
 */

const data: GlobeData = {
  nodes: [
    { key: "attention", name: "Attention", nameZh: "注意力", papers: [1], mentionCount: 9 },
    { key: "bert", name: "BERT", nameZh: "", papers: [1], mentionCount: 5 },
    { key: "gpt", name: "GPT", nameZh: "", papers: [2], mentionCount: 4 },
    { key: "rgcn", name: "R-GCN", nameZh: "关系图卷积", papers: [3], mentionCount: 2 },
    { key: "kgc", name: "KGC", nameZh: "", papers: [3], mentionCount: 1 },
  ],
  links: [
    { source: "attention", target: "bert", predicate: "基于" },
    { source: "attention", target: "gpt", predicate: "采用" },
    { source: "rgcn", target: "kgc", predicate: "评估于" },
  ],
};

describe("globe engine 指针交互（走真实 DOM 监听）", () => {
  let rafCallbacks: FrameRequestCallback[];
  let engine: GlobeEngine;
  let host: HTMLElement;
  let canvas: HTMLCanvasElement;
  let hover: { name: string | null; x: number; y: number } | null;
  let selected: string | null;

  /** 手动跑一帧（stub 掉 raf 之后的等价物），返回当帧的运行时节点投影。 */
  function frame(): Array<{ key: string; screenX: number; screenY: number }> {
    for (const callback of rafCallbacks.splice(0)) callback(16);
    return (
      engine as unknown as {
        nodes: Array<{ key: string; screenX: number; screenY: number }>;
      }
    ).nodes.map(({ key, screenX, screenY }) => ({ key, screenX, screenY }));
  }

  beforeEach(() => {
    rafCallbacks = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      rafCallbacks.push(callback);
      return rafCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    host = document.createElement("div");
    canvas = document.createElement("canvas");
    host.appendChild(canvas);
    // jsdom 元素零尺寸：project() 会早退，给个假矩形让投影与命中都按它算。
    host.getBoundingClientRect = () =>
      ({
        width: 600,
        height: 400,
        left: 0,
        top: 0,
        right: 600,
        bottom: 400,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    hover = null;
    selected = null;
    document.body.appendChild(host);
    engine = new GlobeEngine(
      host,
      canvas,
      data,
      {
        onStatus: () => {},
        onHover: (node, x, y) => {
          hover = { name: node?.name ?? null, x, y };
        },
        onSelect: (node) => {
          selected = node?.key ?? null;
        },
      },
      GLOBE_DARK,
    );
  });

  afterEach(() => {
    engine.dispose();
    host.remove();
    vi.unstubAllGlobals();
  });

  it("pointermove 命中节点：onHover 报节点与宿主相对坐标", () => {
    const projected = frame();
    const target = projected.find((node) => node.screenX > 40 && node.screenY > 30)!;
    expect(target).toBeDefined();
    host.dispatchEvent(
      new MouseEvent("pointermove", {
        clientX: target.screenX,
        clientY: target.screenY,
        bubbles: true,
      }),
    );
    expect(hover?.name).toBe(data.nodes.find((node) => node.key === target.key)!.name);
    expect(hover?.x).toBeCloseTo(target.screenX, 5);
    expect(hover?.y).toBeCloseTo(target.screenY, 5);
    // 悬停中的节点标签点亮由渲染层读 hoverNode，这里顺带断言光标换成了 pointer。
    expect(host.style.cursor).toBe("pointer");
  });

  it("悬停期间自转停，移开约一秒后恢复", () => {
    // 无悬停时自转推进：取离轴最远的节点，两帧之间屏幕坐标必须动。
    const first = frame();
    const mover = first.reduce((a, b) =>
      Math.abs(b.screenX - 300) > Math.abs(a.screenX - 300) ? b : a,
    );
    const second = frame();
    const moved = second.find((node) => node.key === mover.key)!;
    expect(moved.screenX).not.toBe(mover.screenX);
    // 悬停住这个节点：下一帧坐标不再变（停转）。
    host.dispatchEvent(
      new MouseEvent("pointermove", {
        clientX: moved.screenX,
        clientY: moved.screenY,
        bubbles: true,
      }),
    );
    const held = frame();
    expect(held.find((node) => node.key === mover.key)!.screenX).toBe(moved.screenX);
    // 移开：hover 清空；1 秒恢复窗内不自转，窗后恢复。
    host.dispatchEvent(new MouseEvent("pointermove", { clientX: 5, clientY: 5, bubbles: true }));
    expect(hover?.name).toBeNull();
    const paused = frame();
    expect(paused.find((node) => node.key === mover.key)!.screenX).toBe(moved.screenX);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 1100);
    const resumed = frame();
    vi.useRealTimers();
    expect(resumed.find((node) => node.key === mover.key)!.screenX).not.toBe(moved.screenX);
  });

  it("点按（位移小于 4px）命中节点：onSelect 报 key", () => {
    const projected = frame();
    const target = projected.find((node) => node.screenX > 40 && node.screenY > 30)!;
    const at = { clientX: target.screenX, clientY: target.screenY };
    host.dispatchEvent(new MouseEvent("pointerdown", at));
    host.dispatchEvent(new MouseEvent("pointerup", at));
    expect(selected).toBe(target.key);
    // 拖拽（位移大）不算点选。
    host.dispatchEvent(new MouseEvent("pointerdown", { clientX: at.clientX, clientY: at.clientY }));
    host.dispatchEvent(
      new MouseEvent("pointerup", { clientX: at.clientX + 30, clientY: at.clientY }),
    );
    expect(selected).toBe(target.key);
  });
});
