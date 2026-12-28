/**
 * 四期「科研大脑」S2 spike：交互帧率基准。
 *
 * 自驱动跑四个阶段（每阶段默认 5 秒，0.5 秒一个采样窗）：
 * - idle：布局停住后的空转（基线）。
 * - orbit：OrbitControls 自动环绕（对应「旋转」）。
 * - zoom：相机距离按正弦脉冲推拉（对应「缩放」）。
 * - drag：在画布上合成 pointer 拖拽（对应「拖拽视角 + 悬停射线拾取」）。
 * - nodeDrag：按住度数最高的节点拖（对应「拖节点 + 仿真回热」，最重的一档）。
 *
 * 帧率用页面自己的 rAF 计数（与库内部渲染共用主线程，量到的是用户实际拿到的帧率）。
 */

import type { KgGraph } from "../../components/knowledge/graph3d";

export interface PhaseResult {
  phase: string;
  windows: number;
  avgFps: number;
  minFps: number;
}

const WINDOW_MS = 500;

/** rAF 帧计数器：每个采样窗结算一次 fps，回调拿去分桶。 */
class FrameSampler {
  private frames = 0;
  private windowStart = performance.now();
  private raf = 0;
  private sink: ((fps: number) => void) | null = null;

  start(sink: (fps: number) => void): void {
    this.sink = sink;
    const tick = () => {
      this.frames += 1;
      const now = performance.now();
      if (now - this.windowStart >= WINDOW_MS) {
        const fps = (this.frames * 1000) / (now - this.windowStart);
        this.sink?.(fps);
        this.frames = 0;
        this.windowStart = now;
      }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
    this.sink = null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 在画布上合成一次指针事件（WebKit 里 PointerEvent 可用）。 */
function pointer(canvas: HTMLCanvasElement, type: string, x: number, y: number): void {
  canvas.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 7,
      pointerType: "mouse",
      isPrimary: true,
      clientX: x,
      clientY: y,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
    }),
  );
}

/** 拖拽阶段：按住画布中心画圈（驱动视角旋转 + 悬停拾取）。 */
async function dragPhase(canvas: HTMLCanvasElement, ms: number): Promise<void> {
  const rect = canvas.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  pointer(canvas, "pointerdown", cx, cy);
  const started = performance.now();
  while (performance.now() - started < ms) {
    const t = performance.now() - started;
    pointer(canvas, "pointermove", cx + 140 * Math.cos(t / 300), cy + 100 * Math.sin(t / 300));
    await sleep(16);
  }
  pointer(canvas, "pointerup", cx, cy);
}

/** 节点拖拽阶段：按住最忙的节点小范围晃（拖节点会回热力导向仿真）。 */
async function nodeDragPhase(graph: KgGraph, key: string, ms: number): Promise<void> {
  const canvas = graph.canvas();
  const start = graph.screenPosition(key);
  if (!start) return;
  pointer(canvas, "pointerdown", start.x, start.y);
  const started = performance.now();
  while (performance.now() - started < ms) {
    const t = performance.now() - started;
    if (graph.screenPosition(key)) {
      pointer(
        canvas,
        "pointermove",
        start.x + 30 * Math.sin(t / 260),
        start.y + 22 * Math.cos(t / 260),
      );
    }
    await sleep(16);
  }
  const end = graph.screenPosition(key) ?? start;
  pointer(canvas, "pointerup", end.x, end.y);
}

export class Bench {
  private readonly sampler = new FrameSampler();
  private samples: number[] = [];
  private collecting = false;

  constructor(private readonly graph: KgGraph) {
    this.sampler.start((fps) => {
      if (this.collecting) this.samples.push(fps);
    });
  }

  dispose(): void {
    this.sampler.stop();
  }

  private async measure(
    phase: string,
    ms: number,
    drive: () => Promise<void> | void,
  ): Promise<PhaseResult> {
    this.samples = [];
    await sleep(WINDOW_MS); // 过窗：别把上一阶段的尾巴算进来
    this.collecting = true;
    await drive();
    if (ms > 0) await sleep(ms);
    this.collecting = false;
    const avg = this.samples.reduce((a, b) => a + b, 0) / Math.max(1, this.samples.length);
    const min = this.samples.length ? Math.min(...this.samples) : 0;
    return { phase, windows: this.samples.length, avgFps: avg, minFps: min };
  }

  /** 跑一轮完整基准。每阶段 5 秒（drag/nodeDrag 的动作时长即阶段时长）。 */
  async run(onPhase: (result: PhaseResult, all: PhaseResult[]) => void): Promise<PhaseResult[]> {
    const phaseMs = 5000;
    const results: PhaseResult[] = [];
    const canvas = this.graph.canvas();
    const busiest = this.graph.busiestNode();

    results.push(await this.measure("idle（空转基线）", phaseMs, () => undefined));
    onPhase(results[0], results);

    this.graph.setAutoRotate(true);
    results.push(await this.measure("orbit（自动环绕）", phaseMs, () => undefined));
    this.graph.setAutoRotate(false);
    onPhase(results[1], results);

    results.push(
      await this.measure("zoom（变焦脉冲）", phaseMs, () => {
        const started = performance.now();
        const zoomTick = () => {
          if (performance.now() - started > phaseMs + WINDOW_MS) return;
          this.graph.zoomPulse(performance.now() - started);
          requestAnimationFrame(zoomTick);
        };
        requestAnimationFrame(zoomTick);
      }),
    );
    onPhase(results[2], results);

    results.push(await this.measure("drag（视角拖拽）", 0, () => dragPhase(canvas, phaseMs)));
    onPhase(results[3], results);

    if (busiest) {
      results.push(
        await this.measure("nodeDrag（拖最忙节点）", 0, () =>
          nodeDragPhase(this.graph, busiest, phaseMs),
        ),
      );
      onPhase(results[4], results);
    }
    return results;
  }
}
