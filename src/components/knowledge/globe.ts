/**
 * 五期 v0.4 R2「地球情报网」式大脑视图的渲染引擎（原型 page-8 的产品化）。
 *
 * 与原 3d-force-graph 封装（graph3d.ts，spike 基准还在用）不同，这里自绘 canvas：
 * 深空底 + 星点背景；节点 = 神经元（辉光晕 + 亮核），细而微光的边；节点按 3D 弹簧
 * 布局摆在一颗「球」上，绕竖轴缓慢自转（原型同款投影：绕 Y 旋转 + 纵向压扁 + 按深度
 * 缩放与调透明度）。搜索命中触发**点亮涟漪**：命中节点先亮，相邻逐波点亮，无关区域
 * 暗化。悬停节点 / 拖拽 / 滚轮缩放时自转暂停，移开约一秒缓慢恢复。
 *
 * jsdom 里 canvas 没有 2d 上下文、没有真实尺寸：渲染相关全部判空早退，布局与交互
 * 逻辑照常可测（BrainView / KnowledgeFullscreen 的单测直接跑真引擎，不打桩）。
 */

/** 球体节点（视图数据形状，与 graph3d 的 SpkNode 对齐，便于两个视图搬数据）。 */
export interface GlobeNode {
  key: string;
  name: string;
  /** 中文译名（UX1/G3；没有为空串）。 */
  nameZh?: string;
  papers: number[];
  mentionCount: number;
}

export interface GlobeLink {
  source: string;
  target: string;
  predicate: string;
}

export interface GlobeData {
  nodes: GlobeNode[];
  links: GlobeLink[];
}

/** 深浅两套配色（原型 page-8 是深色定稿；浅色按同一语义适配）。 */
export interface GlobePalette {
  /** 画布底色（深空）。 */
  bg: string;
  star: string;
  edge: string;
  edgeLit: string;
  /** 辉光的 RGB 三元组字符串（如 "76,194,255"），透明度运行时调。 */
  glow: string;
  core: string;
  coreLit: string;
  label: string;
  labelLit: string;
  labelCn: string;
  labelCnLit: string;
  /** 与查询无关的节点暗化后的整体透明度。 */
  dimAlpha: number;
}

export const GLOBE_DARK: GlobePalette = {
  bg: "#0b0c11",
  star: "rgba(255,255,255,0.22)",
  edge: "rgba(150,190,220,0.14)",
  edgeLit: "rgba(76,194,255,0.6)",
  glow: "76,194,255",
  core: "rgba(215,232,244,0.78)",
  coreLit: "#ffffff",
  label: "rgba(255,255,255,0.62)",
  labelLit: "rgba(255,255,255,0.95)",
  labelCn: "rgba(255,255,255,0.38)",
  labelCnLit: "rgba(255,255,255,0.6)",
  dimAlpha: 0.07,
};

export const GLOBE_LIGHT: GlobePalette = {
  bg: "#e9edf4",
  star: "rgba(31,34,40,0.16)",
  edge: "rgba(31,64,94,0.16)",
  edgeLit: "rgba(0,110,190,0.55)",
  glow: "0,110,190",
  core: "rgba(23,42,66,0.8)",
  coreLit: "#0b3a66",
  label: "rgba(31,34,40,0.66)",
  labelLit: "rgba(10,25,41,0.95)",
  labelCn: "rgba(31,34,40,0.45)",
  labelCnLit: "rgba(10,25,41,0.7)",
  dimAlpha: 0.08,
};

/** 可复现的伪随机（种子固定则布局与星点固定）。 */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export interface LaidOutNode extends GlobeNode {
  degree: number;
  x: number;
  y: number;
  z: number;
}

/**
 * 球面布局：连通分量按斐波那契球面均匀铺锚点；分量内部从最高度节点出发按 BFS 深度
 * 一层层往外挂（父方向 + 种子抖动，归一化到分量半径内）。真实图谱常有一个巨型分量，
 * BFS 壳层让它自然长成一团有机的「神经元团」，而不是贴着球皮排点。
 */
export function layoutGlobe(
  nodes: GlobeNode[],
  links: GlobeLink[],
  seed = 42,
): Map<string, { x: number; y: number; z: number }> {
  const positions = new Map<string, { x: number; y: number; z: number }>();
  if (nodes.length === 0) {
    return positions;
  }
  const rnd = seededRandom(seed);
  const byKey = new Map<string, GlobeNode>();
  nodes.forEach((node) => byKey.set(node.key, node));
  const degree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  nodes.forEach((node) => adjacency.set(node.key, []));
  for (const link of links) {
    if (!byKey.has(link.source) || !byKey.has(link.target) || link.source === link.target) continue;
    degree.set(link.source, (degree.get(link.source) ?? 0) + 1);
    degree.set(link.target, (degree.get(link.target) ?? 0) + 1);
    adjacency.get(link.source)?.push(link.target);
    adjacency.get(link.target)?.push(link.source);
  }
  nodes.forEach((node) => degree.set(node.key, degree.get(node.key) ?? 0));

  // 连通分量（BFS）；分量锚点用斐波那契球面方向铺开。
  const seen = new Set<string>();
  const components: string[][] = [];
  for (const node of nodes) {
    if (seen.has(node.key)) continue;
    const component: string[] = [];
    const queue = [node.key];
    seen.add(node.key);
    while (queue.length > 0) {
      const key = queue.shift() as string;
      component.push(key);
      for (const next of adjacency.get(key) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    components.push(component);
  }
  const golden = Math.PI * (3 - Math.sqrt(5));
  components.forEach((component, index) => {
    const y = components.length === 1 ? 0 : 1 - (2 * (index + 0.5)) / components.length;
    const ring = Math.sqrt(Math.max(0, 1 - y * y));
    const angle = golden * index;
    const anchor = [Math.cos(angle) * ring, y, Math.sin(angle) * ring];

    // 分量内从度数最高的节点开始 BFS；深度越大离分量中心越远。
    const start = [...component].sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0))[0];
    const placed = new Map<string, number>([[start, 0]]);
    const queue = [start];
    let head = 0;
    while (head < queue.length) {
      const key = queue[head];
      head += 1;
      for (const next of adjacency.get(key) ?? []) {
        if (placed.has(next)) continue;
        placed.set(next, (placed.get(key) ?? 0) + 1);
        queue.push(next);
      }
    }
    for (const key of component) {
      const depth = placed.get(key) ?? 0;
      const radius = 0.42 + 0.16 * Math.min(depth, 3) + rnd() * 0.1;
      const jitter = () => (rnd() - 0.5) * 0.55;
      const x = anchor[0] * (0.9 - 0.1 * Math.min(depth, 2)) + jitter();
      const yy = anchor[1] * (0.9 - 0.1 * Math.min(depth, 2)) + jitter();
      const z = anchor[2] * (0.9 - 0.1 * Math.min(depth, 2)) + jitter();
      const length = Math.hypot(x, yy, z) || 1;
      const scale = (radius / length) * (length > 0 ? 1 : 0);
      positions.set(key, { x: x * scale, y: yy * scale, z: z * scale });
    }
  });
  return positions;
}

/** 涟漪的广度分层：命中是第 0 层，沿边最多数 3 层；返回每个 key 的层号与各层计数。 */
export function rippleLevels(
  nodes: GlobeNode[],
  links: GlobeLink[],
  hits: GlobeNode[],
): { levels: Map<string, number>; counts: [number, number, number, number] } {
  const byKey = new Map(nodes.map((node) => [node.key, node]));
  const adjacency = new Map<string, string[]>();
  nodes.forEach((node) => adjacency.set(node.key, []));
  for (const link of links) {
    if (!byKey.has(link.source) || !byKey.has(link.target) || link.source === link.target) continue;
    adjacency.get(link.source)?.push(link.target);
    adjacency.get(link.target)?.push(link.source);
  }
  const levels = new Map<string, number>();
  const seen = new Set<string>();
  let frontier = hits.filter((node) => byKey.has(node.key)).map((node) => node.key);
  frontier.forEach((key) => {
    levels.set(key, 0);
    seen.add(key);
  });
  let level = 0;
  while (frontier.length > 0 && level < 3) {
    const next: string[] = [];
    for (const key of frontier) {
      for (const neighbour of adjacency.get(key) ?? []) {
        if (!seen.has(neighbour)) {
          seen.add(neighbour);
          levels.set(neighbour, level + 1);
          next.push(neighbour);
        }
      }
    }
    frontier = next;
    level += 1;
  }
  const counts: [number, number, number, number] = [hits.length, 0, 0, 0];
  levels.forEach((value) => {
    if (value > 0 && value <= 3) counts[value] += 1;
  });
  return { levels, counts };
}

interface EngineNode extends GlobeNode {
  degree: number;
  x: number;
  y: number;
  z: number;
  screenX: number;
  screenY: number;
  depth: number;
  state: "idle" | "lit" | "dim";
}

/** 自动自转的角速度（弧度/帧，原型同款 0.0009）。 */
export const AUTO_SPEED = 0.0009;
/** 涟漪的时间轴（毫秒）：暗化延时、每层点亮间隔、收尾的状态文案。 */
export const RIPPLE = { dimAt: 120, step: 420, base: 260, settle: 300 };
/** 标签预算：最多给多少个节点画双语标签（大图防糊），悬停 / 点亮的必画。 */
export const LABEL_BUDGET = 140;

export interface GlobeCallbacks {
  onStatus?(text: string): void;
  onHover?(node: GlobeNode | null, x: number, y: number): void;
  onSelect?(node: GlobeNode | null): void;
}

export class GlobeEngine {
  private readonly host: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private data: GlobeData;
  private readonly callbacks: GlobeCallbacks;
  private palette: GlobePalette = GLOBE_DARK;

  private nodes: EngineNode[] = [];
  private links: { source: EngineNode; target: EngineNode; lit: boolean }[] = [];
  private labeled = new Set<string>();
  private stars: { x: number; y: number; r: number }[] = [];

  private theta = 0.6;
  private squash = 0.62;
  private zoom = 1;
  private dragging = false;
  private hoverNode: EngineNode | null = null;
  private pausedUntil = 0;
  private lastX = 0;
  private lastY = 0;
  private downX = 0;
  private downY = 0;
  private raf = 0;
  private timeouts: ReturnType<typeof setTimeout>[] = [];
  private disposed = false;
  private glowSprite: HTMLCanvasElement | null = null;
  private glowKey = "";

  constructor(
    host: HTMLElement,
    canvas: HTMLCanvasElement,
    data: GlobeData,
    callbacks: GlobeCallbacks = {},
    palette: GlobePalette = GLOBE_DARK,
  ) {
    this.host = host;
    this.canvas = canvas;
    this.data = data;
    this.callbacks = callbacks;
    this.palette = palette;
    this.setData(data);
    this.bind();
    this.resize();
    this.scheduleFrame();
  }

  /** 换数据（视图重新载入图谱时）：重建布局与标签预算，清掉涟漪状态。 */
  setData(data: GlobeData): void {
    this.data = data;
    const positions = layoutGlobe(data.nodes, data.links, 42);
    const degree = new Map<string, number>();
    for (const link of data.links) {
      degree.set(link.source, (degree.get(link.source) ?? 0) + 1);
      degree.set(link.target, (degree.get(link.target) ?? 0) + 1);
    }
    this.nodes = data.nodes.map((node) => ({
      ...node,
      degree: degree.get(node.key) ?? 0,
      x: positions.get(node.key)?.x ?? 0,
      y: positions.get(node.key)?.y ?? 0,
      z: positions.get(node.key)?.z ?? 0,
      screenX: 0,
      screenY: 0,
      depth: 0.5,
      state: "idle" as const,
    }));
    const byKey = new Map(this.nodes.map((node) => [node.key, node]));
    this.links = data.links
      .filter((link) => byKey.has(link.source) && byKey.has(link.target))
      .map((link) => ({
        source: byKey.get(link.source) as EngineNode,
        target: byKey.get(link.target) as EngineNode,
        lit: false,
      }));
    // 标签预算：提及最多的前 LABEL_BUDGET 个常显，其余靠悬停 / 点亮时临时画。
    const budget = [...this.nodes]
      .sort((a, b) => b.mentionCount - a.mentionCount || a.key.localeCompare(b.key))
      .slice(0, LABEL_BUDGET);
    this.labeled = new Set(budget.map((node) => node.key));
    this.hoverNode = null;
    this.clearTimers();
    this.statusDefault();
  }

  setPalette(palette: GlobePalette): void {
    this.palette = palette;
    this.glowKey = "";
  }

  private statusDefault(): void {
    this.callbacks.onStatus?.(`节点 ${this.nodes.length} · 边 ${this.links.length} · 自动旋转中`);
  }

  private clearTimers(): void {
    for (const timer of this.timeouts) clearTimeout(timer);
    this.timeouts = [];
    this.nodes.forEach((node) => (node.state = "idle"));
    this.links.forEach((link) => (link.lit = false));
  }

  /** 搜索点亮涟漪：命中先亮 → 相邻逐波点亮 → 无关区域暗化 → 状态条报「涟漪完成」。 */
  ignite(query: string): void {
    const q = query.trim().toLowerCase();
    if (q === "") {
      this.callbacks.onStatus?.("输入要点亮的实体名，或点「重置」恢复默认");
      return;
    }
    const hits = this.nodes.filter(
      (node) =>
        node.name.toLowerCase().includes(q) || (node.nameZh ?? "").toLowerCase().includes(q),
    );
    if (hits.length === 0) {
      this.callbacks.onStatus?.(`未找到「${query.trim()}」`);
      return;
    }
    this.clearTimers();
    const { levels, counts } = rippleLevels(this.data.nodes, this.data.links, hits);
    const byKey = new Map(this.nodes.map((node) => [node.key, node]));
    const later = (fn: () => void, delay: number) => {
      const timer = setTimeout(() => {
        if (!this.disposed) fn();
      }, delay);
      this.timeouts.push(timer);
    };
    later(() => {
      for (const node of this.nodes) {
        if (!levels.has(node.key)) node.state = "dim";
      }
    }, RIPPLE.dimAt);
    levels.forEach((value, key) => {
      const node = byKey.get(key);
      if (!node) return;
      later(
        () => {
          node.state = "lit";
          for (const link of this.links) {
            const other =
              link.source === node ? link.target : link.target === node ? link.source : null;
            if (other && (levels.get(other.key) ?? 9) === value - 1) link.lit = true;
          }
        },
        RIPPLE.base + value * RIPPLE.step,
      );
    });
    later(
      () =>
        this.callbacks.onStatus?.(
          `命中 ${counts[0]} · 一度 ${counts[1]} · 二度 ${counts[2]} · 涟漪完成`,
        ),
      RIPPLE.base + 3 * RIPPLE.step + RIPPLE.settle,
    );
  }

  /** 定位一个实体：把它的经度转到正面，然后点亮它的邻域（一度）。 */
  focusNode(key: string): void {
    const node = this.nodes.find((item) => item.key === key);
    if (!node) {
      this.callbacks.onStatus?.(`没有找到「${key}」`);
      return;
    }
    // 节点方向 (x, z) 转到正面：目标转角让它在投影里 x≈0 且朝向观察者。
    const target = Math.atan2(node.x, node.z) - Math.PI / 2;
    let diff = target - this.theta;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    const start = this.theta;
    const steps = 36;
    const rotations: Array<[number, number]> = [];
    for (let index = 1; index <= steps; index += 1) {
      const t = index / steps;
      const eased = 1 - (1 - t) * (1 - t);
      rotations.push([(t * 600) | 0, start + diff * eased]);
    }
    const { levels, counts } = rippleLevels(this.data.nodes, this.data.links, [
      this.toGlobeNode(node),
    ]);
    // 先清旧涟漪（状态复位、旧定时器作废），再排这一轮的转角与点亮。
    this.clearTimers();
    for (const [delay, value] of rotations) {
      const timer = setTimeout(() => {
        if (!this.disposed) this.theta = value;
      }, delay);
      this.timeouts.push(timer);
    }
    const later = (fn: () => void, delay: number) => {
      const timer = setTimeout(() => {
        if (!this.disposed) fn();
      }, delay);
      this.timeouts.push(timer);
    };
    later(() => {
      for (const item of this.nodes) {
        item.state = levels.has(item.key) ? "idle" : "dim";
      }
      const self = this.nodes.find((item) => item.key === key);
      if (self) self.state = "lit";
      for (const link of this.links) {
        link.lit = (levels.get(link.source.key) ?? 9) + (levels.get(link.target.key) ?? 9) === 1;
      }
    }, 620);
    later(
      () =>
        this.callbacks.onStatus?.(`已聚焦「${node.name}」 · 一度 ${counts[1]}　——　点「重置」恢复`),
      700,
    );
  }

  reset(): void {
    this.clearTimers();
    this.statusDefault();
  }

  private toGlobeNode(node: EngineNode): GlobeNode {
    return {
      key: node.key,
      name: node.name,
      nameZh: node.nameZh,
      papers: node.papers,
      mentionCount: node.mentionCount,
    };
  }

  // ── 交互 ──

  private bind(): void {
    this.host.addEventListener("pointerdown", this.onPointerDown);
    this.host.addEventListener("pointermove", this.onPointerMove);
    this.host.addEventListener("pointerleave", this.onPointerLeave);
    this.host.addEventListener("pointerup", this.onPointerUp);
    this.host.addEventListener("pointercancel", this.onPointerUp);
    this.host.addEventListener("wheel", this.onWheel, { passive: false });
    if (typeof ResizeObserver !== "undefined") {
      this.observer = new ResizeObserver(() => this.resize());
      this.observer.observe(this.host);
    }
  }

  private observer: ResizeObserver | null = null;

  // 指针处理器一律箭头字段：addEventListener 直接收方法引用，普通方法会把 this
  // 绑到宿主元素上（真窗口里每个 pointermove 都抛 TypeError，悬停/点选/拖拽全瞎）。
  private onPointerDown = (event: PointerEvent): void => {
    this.dragging = true;
    this.lastX = event.clientX;
    this.lastY = event.clientY;
    this.downX = event.clientX;
    this.downY = event.clientY;
    this.host.style.cursor = "grabbing";
    try {
      this.host.setPointerCapture(event.pointerId);
    } catch {
      // 指针已释放等：忽略（原型同款兜底）。
    }
  };

  private onPointerMove = (event: PointerEvent): void => {
    if (this.dragging) {
      this.theta += (event.clientX - this.lastX) * 0.006;
      this.squash = Math.max(
        0.22,
        Math.min(0.95, this.squash - (event.clientY - this.lastY) * 0.004),
      );
      this.lastX = event.clientX;
      this.lastY = event.clientY;
      return;
    }
    const hit = this.nodeAt(event.clientX, event.clientY);
    this.setHover(hit);
  };

  private onPointerLeave = (): void => {
    this.setHover(null);
    this.pausedUntil = Date.now() + 1000;
  };

  private onPointerUp = (event: PointerEvent): void => {
    const moved = Math.hypot(event.clientX - this.downX, event.clientY - this.downY);
    if (this.dragging && moved < 4) {
      // 点按（不是拖拽）：命中节点就选中，空白算取消。
      const hit = this.nodeAt(event.clientX, event.clientY);
      this.callbacks.onSelect?.(hit ? this.toGlobeNode(hit) : null);
    }
    this.dragging = false;
    this.host.style.cursor = this.hoverNode ? "pointer" : "grab";
  };

  private onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    this.zoom = Math.max(0.65, Math.min(1.5, this.zoom * (event.deltaY < 0 ? 1.08 : 0.93)));
    this.pausedUntil = Date.now() + 800;
  };

  /** 屏幕坐标 → 命中的节点（核心圈与双语标签都在命中范围内，原型同款阈值）。 */
  private nodeAt(clientX: number, clientY: number): EngineNode | null {
    const rect = this.host.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    let best: EngineNode | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const node of this.nodes) {
      const coreDistance = Math.hypot(node.screenX - px, node.screenY - py);
      const threshold = 26;
      if (coreDistance < threshold && coreDistance < bestDistance) {
        bestDistance = coreDistance;
        best = node;
      }
    }
    return best;
  }

  private setHover(node: EngineNode | null): void {
    if (this.hoverNode === node) return;
    this.hoverNode = node;
    this.host.style.cursor = node ? "pointer" : this.dragging ? "grabbing" : "grab";
    if (node) {
      // 屏幕坐标就是相对宿主的（画布铺满宿主）。
      this.callbacks.onHover?.(this.toGlobeNode(node), node.screenX, node.screenY);
    } else {
      this.callbacks.onHover?.(null, 0, 0);
      this.pausedUntil = Date.now() + 1000;
    }
  }

  // ── 渲染 ──

  resize(): void {
    const rect = this.host.getBoundingClientRect();
    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    if (width <= 0 || height <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.ensureStars(width, height);
  }

  private ensureStars(width: number, height: number): void {
    if (this.stars.length > 0) return;
    const rnd = seededRandom(7);
    for (let index = 0; index < 70; index += 1) {
      this.stars.push({
        x: rnd() * width,
        y: rnd() * height,
        r: 0.4 + rnd() * 0.9,
      });
    }
  }

  /** 辉光贴图（径向渐变 sprite）缓存；换配色重建。 */
  private glowCanvas(): HTMLCanvasElement | null {
    const key = this.palette.glow;
    if (this.glowSprite && this.glowKey === key) return this.glowSprite;
    const sprite = document.createElement("canvas");
    sprite.width = 64;
    sprite.height = 64;
    const context = sprite.getContext("2d");
    if (!context) return null;
    const gradient = context.createRadialGradient(32, 32, 0, 32, 32, 32);
    gradient.addColorStop(0, `rgba(${this.palette.glow},0.9)`);
    gradient.addColorStop(0.45, `rgba(${this.palette.glow},0.22)`);
    gradient.addColorStop(1, `rgba(${this.palette.glow},0)`);
    context.fillStyle = gradient;
    context.fillRect(0, 0, 64, 64);
    this.glowSprite = sprite;
    this.glowKey = key;
    return sprite;
  }

  private scheduleFrame(): void {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(() => {
      if (this.disposed) return;
      this.tick();
      this.scheduleFrame();
    });
  }

  private tick(): void {
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!this.dragging && !this.hoverNode && Date.now() > this.pausedUntil && !reduce) {
      this.theta += AUTO_SPEED;
    }
    this.project();
  }

  private project(): void {
    const rect = this.host.getBoundingClientRect();
    const width = rect.width;
    const height = rect.height;
    if (width <= 0 || height <= 0) return;
    const cx = width / 2;
    const cy = height / 2;
    const radius = Math.min(width, height) * 0.38 * this.zoom;
    const cos = Math.cos(this.theta);
    const sin = Math.sin(this.theta);
    for (const node of this.nodes) {
      const rx = node.x * cos + node.z * sin;
      const rz = -node.x * sin + node.z * cos;
      node.depth = (rz + 1) / 2;
      node.screenX = cx + rx * radius;
      node.screenY = cy + node.y * radius * this.squash;
    }
    this.draw(width, height);
  }

  private draw(width: number, height: number): void {
    const context = this.canvas.getContext("2d");
    if (!context) return;
    const dpr = window.devicePixelRatio || 1;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.fillStyle = this.palette.bg;
    context.fillRect(0, 0, width, height);
    context.fillStyle = this.palette.star;
    for (const star of this.stars) {
      if (star.x > width || star.y > height) continue;
      context.beginPath();
      context.arc(star.x, star.y, star.r, 0, Math.PI * 2);
      context.fill();
    }
    const glow = this.glowCanvas();
    // 边：先画（在节点下层）。lit 的微光、暗化的几乎看不见。
    context.lineWidth = 1;
    for (const link of this.links) {
      const dim = link.source.state === "dim" || link.target.state === "dim";
      context.strokeStyle = link.lit ? this.palette.edgeLit : this.palette.edge;
      context.globalAlpha = dim ? 0.25 : 1;
      context.beginPath();
      context.moveTo(link.source.screenX, link.source.screenY);
      context.lineTo(link.target.screenX, link.target.screenY);
      context.stroke();
    }
    context.globalAlpha = 1;
    // 节点：远的先画（按深度升序）。
    const ordered = [...this.nodes].sort((a, b) => a.depth - b.depth);
    for (const node of ordered) {
      const scale = 0.5 + node.depth * 0.8;
      const base = 0.28 + node.depth * 0.72;
      const alpha =
        node.state === "dim"
          ? this.palette.dimAlpha
          : node.state === "lit"
            ? Math.max(0.9, base)
            : base;
      const glowRadius = 15 * scale + 9;
      if (glow && node.state !== "dim") {
        context.globalAlpha = alpha * (node.state === "lit" ? 0.85 : 0.5);
        context.drawImage(
          glow,
          node.screenX - glowRadius,
          node.screenY - glowRadius,
          glowRadius * 2,
          glowRadius * 2,
        );
      }
      context.globalAlpha = alpha;
      context.beginPath();
      context.arc(node.screenX, node.screenY, 2.2 * scale + 0.7, 0, Math.PI * 2);
      context.fillStyle =
        node.state === "lit" || this.hoverNode === node ? this.palette.coreLit : this.palette.core;
      context.fill();
      // 标签：常显预算内 + 悬停 / 点亮的节点；双语（英文主 + 中文小字副标）。
      const labeled = this.labeled.has(node.key) || node.state === "lit" || this.hoverNode === node;
      if (labeled && node.state !== "dim") {
        const lit = node.state === "lit" || this.hoverNode === node;
        context.fillStyle = lit ? this.palette.labelLit : this.palette.label;
        context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        context.textAlign = "left";
        context.textBaseline = "middle";
        context.fillText(node.name, node.screenX + 9, node.screenY - 4);
        if (node.nameZh && node.nameZh !== node.name) {
          context.fillStyle = lit ? this.palette.labelCnLit : this.palette.labelCn;
          context.font = "9px system-ui, -apple-system, sans-serif";
          context.fillText(node.nameZh, node.screenX + 9, node.screenY + 8);
        }
      }
    }
    context.globalAlpha = 1;
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.clearTimers();
    this.observer?.disconnect();
    this.observer = null;
    this.host.removeEventListener("pointerdown", this.onPointerDown);
    this.host.removeEventListener("pointermove", this.onPointerMove);
    this.host.removeEventListener("pointerleave", this.onPointerLeave);
    this.host.removeEventListener("pointerup", this.onPointerUp);
    this.host.removeEventListener("pointercancel", this.onPointerUp);
    this.host.removeEventListener("wheel", this.onWheel);
  }
}
