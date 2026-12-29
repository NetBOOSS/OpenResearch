import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEGREE_CAP,
  DEGREE_STEP,
  FOCUS_ZOOM,
  GLOBE_DARK,
  GLOBE_SQUASH,
  PAN_OVERFLOW,
  ZOOM_MAX,
  ZOOM_MIN,
  GlobeEngine,
  clampPan,
  glowRadius,
  nodeRadius,
  nodeSizeFactor,
  rippleLevels,
  wheelZoomFactor,
  type GlobeData,
} from "../globe";

/**
 * globe 引擎的交互回归（v0.4 R2 真窗口取证抓出来的 bug）：处理器曾以普通方法传给
 * addEventListener，this 落在宿主元素上，真窗口里每次 pointermove 都抛
 * `this.nodeAt is not a function`——悬停 / 点选 / 拖拽 / 缩放全瞎，而单测因为都走
 * 组件 emit 没经过 DOM 监听，全程绿灯。这里直接实例化引擎，用合成事件走**真实监听
 * 路径**：悬停命中、悬停期间自转停、移开恢复、点按选中；五期 B1 起再加镜头
 * （缩放上下限、以指针为锚、左键拖平移与夹取、聚焦居中）与节点按度数放大、命中范围。
 * 五期 PAN（主理人 v0.4.1 试用反馈）：左键拖就是平移，转球与压扁的手动入口去掉。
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

/** 宿主的假尺寸（jsdom 元素零尺寸，project() 会早退）。 */
const WIDTH = 600;
const HEIGHT = 400;

interface RuntimeNode {
  key: string;
  x: number;
  y: number;
  z: number;
  screenX: number;
  screenY: number;
  degree: number;
  depth: number;
  state: string;
}

describe("globe engine 指针交互（走真实 DOM 监听）", () => {
  let rafCallbacks: FrameRequestCallback[];
  let engine: GlobeEngine;
  let host: HTMLElement;
  let canvas: HTMLCanvasElement;
  let hover: { name: string | null; x: number; y: number } | null;
  let selected: string | null;
  let statuses: string[];

  /** 引擎里的活节点（改 degree / 屏幕坐标做夹具用）。 */
  function runtime(): RuntimeNode[] {
    return (engine as unknown as { nodes: RuntimeNode[] }).nodes;
  }

  /** 手动跑一帧（stub 掉 raf 之后的等价物），返回当帧投影的**副本**（前后两帧才比得出变化）。 */
  function frame(): RuntimeNode[] {
    for (const callback of rafCallbacks.splice(0)) callback(16);
    return runtime().map((item) => ({ ...item }));
  }

  function node(key: string): RuntimeNode {
    return runtime().find((item) => item.key === key)!;
  }

  function pointer(
    type: "pointerdown" | "pointermove" | "pointerup",
    clientX: number,
    clientY: number,
    shiftKey = false,
  ): void {
    host.dispatchEvent(new MouseEvent(type, { clientX, clientY, shiftKey, bubbles: true }));
  }

  /** 在 (clientX, clientY) 上滚 times 下，然后跑一帧。 */
  function wheel(clientX: number, clientY: number, deltaY: number, times = 1): void {
    for (let index = 0; index < times; index += 1) {
      host.dispatchEvent(
        new WheelEvent("wheel", { clientX, clientY, deltaY, bubbles: true, cancelable: true }),
      );
    }
    frame();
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
        width: WIDTH,
        height: HEIGHT,
        left: 0,
        top: 0,
        right: WIDTH,
        bottom: HEIGHT,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    hover = null;
    selected = null;
    statuses = [];
    document.body.appendChild(host);
    engine = new GlobeEngine(
      host,
      canvas,
      data,
      {
        onStatus: (text) => statuses.push(text),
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
    vi.useRealTimers();
    engine.dispose();
    host.remove();
    vi.unstubAllGlobals();
  });

  it("pointermove 命中节点：onHover 报节点与宿主相对坐标", () => {
    const projected = frame();
    const target = projected.find((item) => item.screenX > 40 && item.screenY > 30)!;
    expect(target).toBeDefined();
    pointer("pointermove", target.screenX, target.screenY);
    expect(hover?.name).toBe(data.nodes.find((item) => item.key === target.key)!.name);
    expect(hover?.x).toBeCloseTo(target.screenX, 5);
    expect(hover?.y).toBeCloseTo(target.screenY, 5);
    // 悬停中的节点标签点亮由渲染层读 hoverNode，这里顺带断言光标换成了 pointer。
    expect(host.style.cursor).toBe("pointer");
  });

  it("悬停期间自转停，移开约一秒后恢复", () => {
    // 无悬停时自转推进：取离轴最远的节点，两帧之间屏幕坐标必须动。
    const first = frame();
    const mover = first.reduce((a, b) =>
      Math.abs(b.screenX - WIDTH / 2) > Math.abs(a.screenX - WIDTH / 2) ? b : a,
    );
    const second = frame();
    const moved = second.find((item) => item.key === mover.key)!;
    expect(moved.screenX).not.toBe(mover.screenX);
    // 悬停住这个节点：下一帧坐标不再变（停转）。
    pointer("pointermove", moved.screenX, moved.screenY);
    const held = frame();
    expect(held.find((item) => item.key === mover.key)!.screenX).toBe(moved.screenX);
    // 移开：hover 清空；1 秒恢复窗内不自转，窗后恢复。
    pointer("pointermove", 5, 5);
    expect(hover?.name).toBeNull();
    const paused = frame();
    expect(paused.find((item) => item.key === mover.key)!.screenX).toBe(moved.screenX);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 1100);
    const resumed = frame();
    vi.useRealTimers();
    expect(resumed.find((item) => item.key === mover.key)!.screenX).not.toBe(moved.screenX);
  });

  it("点按（位移小于 4px）命中节点：onSelect 报 key", () => {
    const projected = frame();
    const target = projected.find((item) => item.screenX > 40 && item.screenY > 30)!;
    const at = { clientX: target.screenX, clientY: target.screenY };
    pointer("pointerdown", at.clientX, at.clientY);
    pointer("pointerup", at.clientX, at.clientY);
    expect(selected).toBe(target.key);
    // 拖拽（位移大）不算点选。
    pointer("pointerdown", at.clientX, at.clientY);
    pointer("pointerup", at.clientX + 30, at.clientY);
    expect(selected).toBe(target.key);
  });

  it("搜索点亮涟漪照常：无关区域先暗化，命中 → 一度 → 二度逐波点亮，状态行报完成", () => {
    // 只假 setTimeout：默认连 requestAnimationFrame 一起假掉的话，推进时间里会偷跑自转。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stateOf = (key: string) => node(key).state;
    engine.ignite("gpt");
    expect(stateOf("gpt")).toBe("idle");
    vi.advanceTimersByTime(130);
    expect(stateOf("rgcn"), "够不着的先暗化").toBe("dim");
    expect(stateOf("gpt")).toBe("idle");
    vi.advanceTimersByTime(140);
    expect(stateOf("gpt"), "t=270：命中先亮").toBe("lit");
    expect(stateOf("attention"), "一度还没亮").toBe("idle");
    vi.advanceTimersByTime(420);
    expect(stateOf("attention"), "t=690：一度亮").toBe("lit");
    expect(stateOf("bert")).toBe("idle");
    vi.advanceTimersByTime(420);
    expect(stateOf("bert"), "t=1110：二度亮").toBe("lit");
    expect(statuses[statuses.length - 1]).not.toContain("涟漪完成");
    vi.advanceTimersByTime(720);
    expect(statuses[statuses.length - 1]).toBe("命中 1 · 一度 1 · 二度 1 · 涟漪完成");
  });

  it("滚轮缩放：上限 4 倍、下限 0.65；横向滚动（deltaY 为 0）不缩放也不拦", () => {
    frame();
    const vertical = new WheelEvent("wheel", {
      clientX: 300,
      clientY: 200,
      deltaY: -100,
      bubbles: true,
      cancelable: true,
    });
    host.dispatchEvent(vertical);
    expect(vertical.defaultPrevented, "纵向滚动拦下（页面不跟着滚）").toBe(true);
    wheel(300, 200, -100, 40);
    expect(engine.view.zoom, "上限 4 倍").toBe(4);
    wheel(300, 200, 100, 80);
    expect(engine.view.zoom, "下限 0.65").toBe(0.65);
    const horizontal = new WheelEvent("wheel", {
      clientX: 300,
      clientY: 200,
      deltaY: 0,
      bubbles: true,
      cancelable: true,
    });
    host.dispatchEvent(horizontal);
    expect(horizontal.defaultPrevented, "横向滚动不拦").toBe(false);
    expect(engine.view.zoom).toBe(0.65);
  });

  it("放大后自转按比例放慢：屏幕上的漂移速度与 1 倍时一样", () => {
    const thetaOf = () => (engine as unknown as { theta: number }).theta;
    /** 越过滚轮后的暂停窗再跑一帧，量这一帧的转角。 */
    const stepPerFrame = () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 1000);
      const beforeTheta = thetaOf();
      frame();
      vi.useRealTimers();
      return thetaOf() - beforeTheta;
    };
    frame();
    const wide = stepPerFrame();
    wheel(300, 200, -100, 40);
    expect(engine.view.zoom).toBe(4);
    const deep = stepPerFrame();
    expect(wide, "1 倍：原型同款 0.0009").toBeCloseTo(0.0009, 12);
    expect(deep, "4 倍：转角是 1 倍的四分之一").toBeCloseTo(0.0009 / 4, 12);
  });

  it("缩放以指针为锚：指针底下的节点缩放前后不动", () => {
    const before = frame();
    const target = before.find(
      (item) => Math.abs(item.screenX - 300) < 80 && Math.abs(item.screenY - 200) < 60,
    )!;
    expect(target).toBeDefined();
    wheel(target.screenX, target.screenY, -100, 5);
    expect(engine.view.zoom).toBeCloseTo(Math.pow(1.08, 5), 10);
    const after = node(target.key);
    expect(Math.abs(after.screenX - target.screenX)).toBeLessThan(0.01);
    expect(Math.abs(after.screenY - target.screenY)).toBeLessThan(0.01);
  });

  it("左键拖 = 平移：整幅画面跟着走、转角不动；按不按 Shift 都一样；拖出范围会夹住", () => {
    // 先悬停住一个节点：自转停，量的只是平移（不然收尾那一帧自转会带进零点几像素）。
    const anchor = frame()[0];
    pointer("pointermove", anchor.screenX, anchor.screenY);
    expect(hover).not.toBeNull();
    const before = frame();
    const theta = (engine as unknown as { theta: number }).theta;
    pointer("pointerdown", 300, 200);
    expect(host.style.cursor).toBe("move");
    pointer("pointermove", 330, 215);
    pointer("pointermove", 350, 230);
    expect(host.style.cursor).toBe("move");
    pointer("pointerup", 350, 230);
    expect(engine.view).toEqual({ zoom: 1, panX: 50, panY: 30 });
    expect((engine as unknown as { theta: number }).theta).toBe(theta);
    const after = frame();
    for (const item of after) {
      const old = before.find((entry) => entry.key === item.key)!;
      expect(Math.abs(item.screenX - old.screenX - 50)).toBeLessThan(1e-9);
      expect(Math.abs(item.screenY - old.screenY - 30)).toBeLessThan(1e-9);
    }
    // 按着 Shift 拖：还是平移，一像素不多不少（老手势照用，不用特判）。
    pointer("pointerdown", 350, 230, true);
    expect(host.style.cursor).toBe("move");
    pointer("pointermove", 320, 230, true);
    pointer("pointerup", 320, 230, true);
    expect(engine.view).toEqual({ zoom: 1, panX: 20, panY: 30 });
    // 夹取：球心最多越出画面 PAN_OVERFLOW 那么多。
    pointer("pointerdown", 350, 230);
    pointer("pointermove", -5000, -5000);
    pointer("pointerup", -5000, -5000);
    expect(engine.view).toEqual({
      zoom: 1,
      panX: -WIDTH * (0.5 + PAN_OVERFLOW),
      panY: -HEIGHT * (0.5 + PAN_OVERFLOW),
    });
  });

  it("左键拖不转球、不压扁：每颗节点整体平移拖动量，纵横比与半径不变；放大后拖动量与平移量仍一比一", () => {
    // 先悬停住一个节点：自转停，量的只是拖动带来的变化。
    const anchor = frame()[0];
    pointer("pointermove", anchor.screenX, anchor.screenY);
    expect(hover).not.toBeNull();
    const thetaOf = () => (engine as unknown as { theta: number }).theta;
    /**
     * 每颗节点相对球心的偏移、深度与半径。纯平移的话拖动前后逐颗相同：转球会改横向偏移与深度，
     * 压扁会改纵向偏移（半径跟着深度变）。
     */
    const shape = () => {
      const { panX, panY } = engine.view;
      return frame().map((item) => ({
        key: item.key,
        dx: item.screenX - (WIDTH / 2 + panX),
        dy: item.screenY - (HEIGHT / 2 + panY),
        depth: item.depth,
        radius: nodeRadius(item.depth, item.degree),
      }));
    };
    const drag = (dx: number, dy: number, shiftKey = false) => {
      pointer("pointerdown", 300, 200, shiftKey);
      pointer("pointermove", 300 + dx, 200 + dy, shiftKey);
      pointer("pointerup", 300 + dx, 200 + dy, shiftKey);
    };

    // 1 倍：上下拖一大段——原先这一下会把球压扁，现在只是平移。
    const wide = shape();
    const theta = thetaOf();
    expect(Math.max(...wide.map((item) => Math.abs(item.dy)))).toBeGreaterThan(20);
    drag(60, 120);
    expect(engine.view).toEqual({ zoom: 1, panX: 60, panY: 120 });
    expect(thetaOf()).toBe(theta);
    expect(shape()).toEqual(wide);

    // 放大到 4 倍再拖：抓着的那一点还是跟着指针走，拖多少、球心挪多少。
    // 在画面正中放大（先重置）：以指针为锚的缩放不挪球心，平移量才有干净的起点。
    engine.reset();
    wheel(WIDTH / 2, HEIGHT / 2, -100, 40);
    expect(engine.view).toEqual({ zoom: 4, panX: 0, panY: 0 });
    const deep = shape();
    drag(-40, 25, true);
    expect(engine.view).toEqual({ zoom: 4, panX: -40, panY: 25 });
    expect(thetaOf()).toBe(theta);
    expect(shape()).toEqual(deep);
  });

  it("重置：缩放回 1、平移回 0，点亮一并清掉", () => {
    frame();
    wheel(200, 150, -100, 6);
    pointer("pointerdown", 200, 150);
    pointer("pointermove", 260, 190);
    pointer("pointerup", 260, 190);
    expect(engine.isDefaultView()).toBe(false);
    engine.ignite("gpt");
    engine.reset();
    expect(engine.view).toEqual({ zoom: 1, panX: 0, panY: 0 });
    expect(engine.isDefaultView()).toBe(true);
    expect(node("rgcn").state).toBe("idle");
    expect(statuses[statuses.length - 1]).toContain("自动旋转中");
  });

  it("聚焦：节点转到正面并平移到画面中心，缩放带到 1.8；非邻域淡出", () => {
    // 只假 setTimeout：默认连 requestAnimationFrame 一起假掉的话，转角动画收尾后的那一段
    // 推进时间里会偷跑十几步自转，节点就不在正中了。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // 挑最靠背面的那颗：转角、平移、缩放三样都得真动，这条用例才量得出东西。
    const nodeBefore = frame().reduce((a, b) => (b.depth < a.depth ? b : a));
    const horizontal = Math.hypot(nodeBefore.x, nodeBefore.z);
    expect(nodeBefore.depth, "聚焦前不在正面").toBeLessThan((horizontal + 1) / 2 - 0.1);
    expect(
      Math.abs(nodeBefore.screenX - WIDTH / 2) + Math.abs(nodeBefore.screenY - HEIGHT / 2) > 1,
      "聚焦前节点不在正中",
    ).toBe(true);
    engine.focusNode(nodeBefore.key);
    vi.advanceTimersByTime(800);
    frame();
    const focused = node(nodeBefore.key);
    expect(engine.view.zoom).toBe(FOCUS_ZOOM);
    // 转到正面：横向落在中轴（rx = 0），深度到它自己的最大值 (h + 1) / 2
    // （h = 节点到竖轴的水平距离，布局半径不到 1，所以不是整 1）；跑完这一帧自转只挪了一步。
    expect(Math.abs(focused.depth - (horizontal + 1) / 2)).toBeLessThan(0.01);
    expect(Math.abs(focused.screenX - WIDTH / 2)).toBeLessThan(0.5);
    expect(Math.abs(focused.screenY - HEIGHT / 2)).toBeLessThan(0.5);
    // 聚焦后节点在画面内。
    expect(focused.screenX).toBeGreaterThan(0);
    expect(focused.screenX).toBeLessThan(WIDTH);
    expect(focused.screenY).toBeGreaterThan(0);
    expect(focused.screenY).toBeLessThan(HEIGHT);
    // 自己点亮、邻域（三度以内）不淡出、够不着的淡出。
    const source = data.nodes.find((item) => item.key === nodeBefore.key)!;
    const { levels } = rippleLevels(data.nodes, data.links, [source]);
    expect(levels.size, "夹具里这颗节点有邻域").toBeGreaterThan(1);
    for (const item of runtime()) {
      expect(item.state, item.key).toBe(
        item.key === source.key ? "lit" : levels.has(item.key) ? "idle" : "dim",
      );
    }
    expect(engine.isDefaultView()).toBe(false);
    expect(statuses[statuses.length - 1]).toContain(`已聚焦「${source.name}」`);
  });

  it("命中范围跟着半径走：大节点旁边的小节点不误命中", () => {
    frame();
    const big = node("attention");
    const small = node("kgc");
    big.degree = 77;
    big.depth = 1;
    small.degree = 0;
    small.depth = 0.5;
    for (const item of runtime()) {
      item.screenX = -9999;
      item.screenY = -9999;
    }
    big.screenX = 300;
    big.screenY = 200;
    small.screenX = 312;
    small.screenY = 200;
    // 小节点圆心（离大节点 12px）：是小节点。
    pointer("pointermove", 312, 200);
    expect(hover?.name).toBe("KGC");
    // 大节点盘面上（离小节点 7px，不在小节点盘上）：是大节点。
    pointer("pointermove", 305, 200);
    expect(hover?.name).toBe("Attention");
    // 两颗都不在盘上：取最近的。
    pointer("pointermove", 316, 200);
    expect(hover?.name).toBe("KGC");
    // 大节点的命中范围比小节点大：把小节点挪到 350，离它 24px 已经出了它的范围，
    // 同样 24px 离大节点却还点得到。
    small.screenX = 350;
    pointer("pointermove", 324, 200);
    expect(hover?.name).toBe("Attention");
    pointer("pointermove", 374, 200);
    expect(hover?.name, "离小节点 24px 已经出了它的命中范围").toBeNull();
  });
});

describe("globe 纯函数（镜头与节点大小）", () => {
  it("任务书给的数字用字面值钉死（别拿常量比自己）", () => {
    expect([ZOOM_MAX, ZOOM_MIN, FOCUS_ZOOM]).toEqual([4, 0.65, 1.8]);
    expect([DEGREE_STEP, DEGREE_CAP]).toEqual([0.3, 2.6]);
  });
  it("度数系数：1 + 0.3 × log2(1 + 度数)，封顶 2.6；悬停 / 点亮再加一档", () => {
    expect(nodeSizeFactor(0)).toBe(1);
    expect(nodeSizeFactor(1)).toBeCloseTo(1.3, 10);
    expect(nodeSizeFactor(7)).toBeCloseTo(1.9, 10);
    expect(nodeSizeFactor(1_000)).toBe(DEGREE_CAP);
    expect(nodeSizeFactor(77)).toBe(DEGREE_CAP);
    expect(nodeSizeFactor(77, true)).toBeCloseTo(DEGREE_CAP + 0.3, 10);
    // 单调：度数越大系数越大，封顶后不再长。
    let previous = 0;
    for (let degree = 0; degree <= 200; degree += 1) {
      const factor = nodeSizeFactor(degree);
      expect(factor).toBeGreaterThanOrEqual(previous);
      previous = factor;
    }
  });

  it("节点半径：度数大的比度数小的大；同一度数悬停 / 点亮更大；辉光同乘", () => {
    const hub = nodeRadius(0.5, 77);
    const mid = nodeRadius(0.5, 4);
    const leaf = nodeRadius(0.5, 1);
    const lonely = nodeRadius(0.5, 0);
    expect(hub).toBeGreaterThan(mid);
    expect(mid).toBeGreaterThan(leaf);
    expect(leaf).toBeGreaterThan(lonely);
    expect(hub / lonely).toBeCloseTo(DEGREE_CAP, 10);
    for (const degree of [0, 1, 9, 77]) {
      expect(nodeRadius(0.5, degree, true)).toBeGreaterThan(nodeRadius(0.5, degree));
      expect(glowRadius(0.5, degree) / glowRadius(0.5, 0)).toBeCloseTo(
        nodeRadius(0.5, degree) / nodeRadius(0.5, 0),
        10,
      );
    }
  });

  it("平移夹取：球心最多越出画面 PAN_OVERFLOW 那么多", () => {
    expect(clampPan(10, -20, 600, 400)).toEqual({ x: 10, y: -20 });
    expect(clampPan(999_999, -999_999, 600, 400)).toEqual({
      x: 600 * (0.5 + PAN_OVERFLOW),
      y: -400 * (0.5 + PAN_OVERFLOW),
    });
    // 压扁是球体的固定形状（原型同款 0.62），不随手势变。
    expect(GLOBE_SQUASH).toBe(0.62);
    // 聚焦要的纵向平移（纬度 ±1 × 半径 × 压扁系数）在夹取范围之内：聚焦总能居中。
    const radius = Math.min(600, 400) * 0.38 * FOCUS_ZOOM;
    const wanted = -radius * GLOBE_SQUASH;
    expect(clampPan(0, wanted, 600, 400).y).toBe(wanted);
  });

  it("滚轮倍率：一格（100 像素）是原型的 1.08 / 0.93，零碎 delta 按比例；横向滚动为 1", () => {
    expect(wheelZoomFactor(-100)).toBeCloseTo(1.08, 12);
    expect(wheelZoomFactor(100)).toBeCloseTo(0.93, 12);
    expect(wheelZoomFactor(-200)).toBeCloseTo(1.08 * 1.08, 12);
    expect(wheelZoomFactor(-4)).toBeGreaterThan(1);
    expect(wheelZoomFactor(-4)).toBeLessThan(1.08);
    expect(wheelZoomFactor(0)).toBe(1);
    // 行模式：3 行算一格。
    expect(wheelZoomFactor(-3, 1)).toBeCloseTo(1.08, 12);
  });
});
