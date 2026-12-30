/**
 * 2D 力导向图谱引擎（v0.4.6 科研大脑 3D→2D）。
 *
 * 只吃 `GraphViewData`，不 import Tauri API、不访问数据库。d3-force 在 `setData` 时同步
 * 跑完布局后停表，空闲不持续占 CPU；交互帧只做投影、边/节点批绘与命中测试。
 *
 * 交互：左键拖平移、滚轮以指针为锚缩放、点空白取消；点节点选中；点边打开谓词浮层。
 * 边命中先让节点，再取屏幕距离最近的边；距离几乎并列时优先更短的边，降低交叉边误命中。
 */
import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type Simulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";
import {
  GRAPH_CATEGORY_COLORS,
  type GraphCategory,
  type GraphViewData,
  type GraphViewEdge,
  type GraphViewNode,
} from "./graphView";

export const GRAPH2D_LABEL_BUDGET = 120;
export const GRAPH2D_ZOOM_MIN = 0.2;
export const GRAPH2D_ZOOM_MAX = 3;
/** 边命中阈值（CSS px）：细边也留出可点区域，但不宽到隔行误选。 */
export const GRAPH2D_EDGE_HIT_PX = 6;
/** 交叉边距离差小于这个值时，优先更短的边。 */
export const GRAPH2D_EDGE_TIE_PX = 0.75;

export interface Graph2dPalette {
  bg: string;
  edge: string;
  edgeLit: string;
  edgeHover: string;
  nodeRing: string;
  label: string;
  labelLit: string;
  dimAlpha: number;
  hoverFill: string;
  selection: string;
}

export const GRAPH2D_DARK: Graph2dPalette = {
  bg: "#1f2228",
  edge: "rgba(148,163,184,0.22)",
  edgeLit: "rgba(96,165,250,0.95)",
  edgeHover: "rgba(255,255,255,0.9)",
  nodeRing: "rgba(255,255,255,0.26)",
  label: "rgba(226,232,240,0.72)",
  labelLit: "#ffffff",
  dimAlpha: 0.1,
  hoverFill: "rgba(255,255,255,0.16)",
  selection: "#ffffff",
};

export const GRAPH2D_LIGHT: Graph2dPalette = {
  bg: "#ffffff",
  edge: "rgba(71,85,105,0.24)",
  edgeLit: "rgba(37,99,235,0.95)",
  edgeHover: "rgba(15,23,42,0.9)",
  nodeRing: "rgba(15,23,42,0.28)",
  label: "rgba(51,65,85,0.82)",
  labelLit: "#0f172a",
  dimAlpha: 0.12,
  hoverFill: "rgba(15,23,42,0.1)",
  selection: "#0f172a",
};

interface EngineNode extends GraphViewNode, SimulationNodeDatum {
  x: number;
  y: number;
  radius: number;
  screenX: number;
  screenY: number;
  state: "idle" | "lit" | "dim";
  labelRank: number;
}

interface EngineEdge extends GraphViewEdge {
  sourceNode: EngineNode;
  targetNode: EngineNode;
  lit: boolean;
}

interface LayoutLink extends SimulationLinkDatum<EngineNode> {
  source: EngineNode;
  target: EngineNode;
}

export interface Graph2dMetrics {
  nodes: number;
  links: number;
  frames: number;
  lastFrameMs: number;
  maxFrameMs: number;
  avgFrameMs: number;
  scale: number;
  panX: number;
  panY: number;
}

export interface Graph2dCallbacks {
  onStatus?(text: string): void;
  onHover?(node: GraphViewNode | null, x: number, y: number): void;
  onSelect?(node: GraphViewNode | null): void;
  onSelectEdge?(edge: GraphViewEdge | null, x: number, y: number): void;
}

/** 点到线段的距离；边命中与交叉边测试共用。 */
export function distanceToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function nodeRadius(node: GraphViewNode): number {
  return clamp(
    3 + Math.sqrt(Math.max(1, node.mentionCount)) * 0.55 + Math.min(8, node.degree) * 0.16,
    3,
    10,
  );
}

function truncateLabel(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : text;
}

/**
 * 从候选边里取指针下最近的一条。节点优先由调用方处理；这里只在边之间排序。
 * 距离差在 `GRAPH2D_EDGE_TIE_PX` 内时取屏幕上更短的边，交叉点不再被长边抢走。
 */
export function pickNearestEdge<
  T extends {
    sourceNode: { screenX: number; screenY: number };
    targetNode: { screenX: number; screenY: number };
  },
>(edges: T[], x: number, y: number, threshold = GRAPH2D_EDGE_HIT_PX): T | null {
  let best: T | null = null;
  let bestDistance = threshold;
  let bestLength = Number.POSITIVE_INFINITY;
  for (const edge of edges) {
    const distance = distanceToSegment(
      x,
      y,
      edge.sourceNode.screenX,
      edge.sourceNode.screenY,
      edge.targetNode.screenX,
      edge.targetNode.screenY,
    );
    if (distance >= bestDistance && Math.abs(distance - bestDistance) > GRAPH2D_EDGE_TIE_PX) {
      continue;
    }
    const length = Math.hypot(
      edge.targetNode.screenX - edge.sourceNode.screenX,
      edge.targetNode.screenY - edge.sourceNode.screenY,
    );
    if (
      distance < bestDistance ||
      (Math.abs(distance - bestDistance) <= GRAPH2D_EDGE_TIE_PX && length < bestLength)
    ) {
      best = edge;
      bestDistance = distance;
      bestLength = length;
    }
  }
  return best;
}

export class Graph2dEngine {
  private readonly host: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly callbacks: Graph2dCallbacks;
  private palette: Graph2dPalette = GRAPH2D_DARK;
  private nodes: EngineNode[] = [];
  private links: EngineEdge[] = [];
  private hoverNode: EngineNode | null = null;
  private hoverEdge: EngineEdge | null = null;
  private dragging = false;
  private lastX = 0;
  private lastY = 0;
  private downX = 0;
  private downY = 0;
  private width = 0;
  private height = 0;
  private scale = 1;
  private panX = 0;
  private panY = 0;
  private homeScale = 1;
  private homePanX = 0;
  private homePanY = 0;
  private userMoved = false;
  private raf = 0;
  private animationFrame = 0;
  private animationStart = 0;
  private animationFrom = { scale: 1, panX: 0, panY: 0 };
  private animationTo = { scale: 1, panX: 0, panY: 0 };
  private timers: ReturnType<typeof setTimeout>[] = [];
  private observer: ResizeObserver | null = null;
  private disposed = false;
  private metrics: Graph2dMetrics = {
    nodes: 0,
    links: 0,
    frames: 0,
    lastFrameMs: 0,
    maxFrameMs: 0,
    avgFrameMs: 0,
    scale: 1,
    panX: 0,
    panY: 0,
  };

  constructor(
    host: HTMLElement,
    canvas: HTMLCanvasElement,
    data: GraphViewData,
    callbacks: Graph2dCallbacks = {},
    palette: Graph2dPalette = GRAPH2D_DARK,
  ) {
    this.host = host;
    this.canvas = canvas;
    this.callbacks = callbacks;
    this.palette = palette;
    this.setData(data);
    this.bind();
    this.resize();
    this.statusDefault();
  }

  setData(data: GraphViewData): void {
    this.clearTimers();
    cancelAnimationFrame(this.animationFrame);
    this.animationFrame = 0;
    this.hoverNode = null;
    this.hoverEdge = null;
    this.userMoved = false;
    this.metrics = {
      nodes: data.nodes.length,
      links: data.links.length,
      frames: 0,
      lastFrameMs: 0,
      maxFrameMs: 0,
      avgFrameMs: 0,
      scale: 1,
      panX: 0,
      panY: 0,
    };
    const byKey = new Map<string, EngineNode>();
    const golden = Math.PI * (3 - Math.sqrt(5));
    this.nodes = data.nodes.map((node, index) => {
      const angle = index * golden;
      const radius = 90 + Math.sqrt(index + 1) * 28;
      const engineNode: EngineNode = {
        ...node,
        x: Math.cos(angle) * radius,
        y: Math.sin(angle) * radius,
        radius: nodeRadius(node),
        screenX: 0,
        screenY: 0,
        state: "idle",
        labelRank: index,
      };
      byKey.set(node.key, engineNode);
      return engineNode;
    });
    this.links = data.links
      .map((edge) => {
        const sourceNode = byKey.get(edge.source);
        const targetNode = byKey.get(edge.target);
        return sourceNode && targetNode ? { ...edge, sourceNode, targetNode, lit: false } : null;
      })
      .filter((edge): edge is EngineEdge => edge !== null);
    this.layout();
    [...this.nodes]
      .sort(
        (a, b) =>
          b.mentionCount - a.mentionCount || b.degree - a.degree || a.key.localeCompare(b.key),
      )
      .forEach((node, index) => {
        node.labelRank = index;
      });
    this.fitView();
    this.statusDefault();
    this.requestDraw();
  }

  /** d3-force 同步跑完布局后停表：空闲不占 CPU，交互帧只画。 */
  private layout(): void {
    if (this.nodes.length === 0) return;
    const layoutLinks: LayoutLink[] = this.links.map((edge) => ({
      source: edge.sourceNode,
      target: edge.targetNode,
    }));
    const simulation: Simulation<EngineNode, LayoutLink> = forceSimulation(this.nodes)
      .force(
        "link",
        forceLink<EngineNode, LayoutLink>(layoutLinks)
          .id((node) => node.key)
          .distance(this.nodes.length > 500 ? 46 : 58)
          .strength(0.45),
      )
      .force("charge", forceManyBody<EngineNode>().strength(this.nodes.length > 500 ? -55 : -80))
      .force("collide", forceCollide<EngineNode>((node) => node.radius + 4).iterations(1))
      .force("x", forceX<EngineNode>(0).strength(0.025))
      .force("y", forceY<EngineNode>(0).strength(0.025))
      .stop();
    const ticks = this.nodes.length > 500 ? 120 : 180;
    for (let index = 0; index < ticks; index += 1) simulation.tick();
  }

  setPalette(palette: Graph2dPalette): void {
    this.palette = palette;
    this.requestDraw();
  }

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

  private onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    this.dragging = true;
    this.lastX = event.clientX;
    this.lastY = event.clientY;
    this.downX = event.clientX;
    this.downY = event.clientY;
    this.host.style.cursor = "grabbing";
    try {
      this.host.setPointerCapture(event.pointerId);
    } catch {
      // 指针已释放等：忽略。
    }
  };

  private onPointerMove = (event: PointerEvent): void => {
    if (this.dragging) {
      this.panX += event.clientX - this.lastX;
      this.panY += event.clientY - this.lastY;
      this.lastX = event.clientX;
      this.lastY = event.clientY;
      this.userMoved = true;
      this.requestDraw();
      return;
    }
    const rect = this.host.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const node = this.nodeAt(x, y);
    this.setHover(node, node ? null : this.edgeAt(x, y));
  };

  private onPointerLeave = (): void => {
    if (!this.dragging) this.setHover(null, null);
  };

  private onPointerUp = (event: PointerEvent): void => {
    const wasDragging = this.dragging;
    this.dragging = false;
    try {
      this.host.releasePointerCapture(event.pointerId);
    } catch {
      // 没捕获过等：忽略。
    }
    const moved = Math.hypot(event.clientX - this.downX, event.clientY - this.downY);
    const rect = this.host.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (wasDragging && moved < 4) {
      const node = this.nodeAt(x, y);
      if (node) {
        this.callbacks.onSelect?.(this.toViewNode(node));
        this.callbacks.onSelectEdge?.(null, 0, 0);
      } else {
        const edge = this.edgeAt(x, y);
        if (edge) {
          const mid = this.edgeMidpoint(edge);
          this.callbacks.onSelect?.(null);
          this.callbacks.onSelectEdge?.(
            {
              key: edge.key,
              source: edge.source,
              target: edge.target,
              predicate: edge.predicate,
              predicateNorm: edge.predicateNorm,
              confidence: edge.confidence,
              relationId: edge.relationId,
              edited: edge.edited,
              page: edge.page,
              segment: edge.segment,
              origins: edge.origins,
            },
            mid.x,
            mid.y,
          );
        } else {
          this.callbacks.onSelect?.(null);
          this.callbacks.onSelectEdge?.(null, 0, 0);
        }
      }
    } else {
      this.setHover(this.nodeAt(x, y), null);
    }
    this.host.style.cursor = this.hoverNode || this.hoverEdge ? "pointer" : "grab";
  };

  private onWheel = (event: WheelEvent): void => {
    if (event.deltaY === 0) return;
    event.preventDefault();
    const factor = Math.exp(-event.deltaY * 0.0015);
    const next = clamp(this.scale * factor, GRAPH2D_ZOOM_MIN, GRAPH2D_ZOOM_MAX);
    if (next === this.scale) return;
    const rect = this.host.getBoundingClientRect();
    const anchorX = event.clientX - rect.left;
    const anchorY = event.clientY - rect.top;
    const ratio = next / this.scale;
    this.panX = anchorX - (anchorX - this.panX) * ratio;
    this.panY = anchorY - (anchorY - this.panY) * ratio;
    this.scale = next;
    this.userMoved = true;
    this.requestDraw();
  };

  private nodeAt(x: number, y: number): EngineNode | null {
    let best: EngineNode | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const node of this.nodes) {
      const distance = Math.hypot(node.screenX - x, node.screenY - y);
      const radius = Math.max(6, node.radius * this.scale);
      if (distance <= radius + 4 && distance < bestDistance) {
        best = node;
        bestDistance = distance;
      }
    }
    return best;
  }

  private edgeAt(x: number, y: number): EngineEdge | null {
    return pickNearestEdge(this.links, x, y);
  }

  private setHover(node: EngineNode | null, edge: EngineEdge | null): void {
    if (this.hoverNode === node && this.hoverEdge === edge) return;
    this.hoverNode = node;
    this.hoverEdge = edge;
    this.host.style.cursor = node || edge ? "pointer" : "grab";
    if (node) {
      this.callbacks.onHover?.(this.toViewNode(node), node.screenX, node.screenY);
    } else {
      this.callbacks.onHover?.(null, 0, 0);
    }
    this.requestDraw();
  }

  private toViewNode(node: EngineNode): GraphViewNode {
    return {
      key: node.key,
      name: node.name,
      nameZh: node.nameZh,
      entityType: node.entityType,
      category: node.category,
      papers: node.papers,
      mentionCount: node.mentionCount,
      degree: node.degree,
    };
  }

  /** 搜索点亮：命中先亮，邻域逐层亮，无关节点暗化。 */
  ignite(query: string): void {
    const needle = query.trim().toLowerCase();
    if (needle === "") {
      this.callbacks.onStatus?.("输入要点亮的实体名，或点「重置」恢复默认");
      return;
    }
    const hits = this.nodes.filter(
      (node) =>
        node.name.toLowerCase().includes(needle) || node.nameZh.toLowerCase().includes(needle),
    );
    if (hits.length === 0) {
      this.callbacks.onStatus?.(`未找到「${query.trim()}」`);
      return;
    }
    this.clearTimers();
    const { levels, counts } = this.neighborhood(
      hits.map((node) => this.toViewNode(node)),
      3,
    );
    const byKey = new Map(this.nodes.map((node) => [node.key, node]));
    this.timers.push(
      setTimeout(() => {
        if (this.disposed) return;
        for (const node of this.nodes) {
          if (!levels.has(node.key)) node.state = "dim";
        }
        for (const link of this.links) link.lit = false;
        this.requestDraw();
      }, 80),
    );
    levels.forEach((value, key) => {
      const node = byKey.get(key);
      if (!node) return;
      this.timers.push(
        setTimeout(
          () => {
            if (this.disposed) return;
            node.state = "lit";
            for (const link of this.links) {
              const sourceLevel = levels.get(link.sourceNode.key);
              const targetLevel = levels.get(link.targetNode.key);
              if (
                sourceLevel !== undefined &&
                targetLevel !== undefined &&
                Math.abs(sourceLevel - targetLevel) === 1
              ) {
                link.lit = true;
              }
            }
            this.requestDraw();
          },
          160 + value * 140,
        ),
      );
    });
    this.timers.push(
      setTimeout(
        () => {
          if (!this.disposed) {
            this.callbacks.onStatus?.(
              `命中 ${counts[0]} · 一度 ${counts[1]} · 二度 ${counts[2]} · 涟漪完成`,
            );
          }
        },
        160 + 3 * 140 + 120,
      ),
    );
  }

  /** 聚焦：平移缩放到节点，点亮一度邻域。 */
  focusNode(key: string): void {
    const node = this.nodes.find((item) => item.key === key);
    if (!node) {
      this.callbacks.onStatus?.(`没有找到「${key}」`);
      return;
    }
    this.clearTimers();
    const { levels, counts } = this.neighborhood([this.toViewNode(node)], 1);
    for (const item of this.nodes) {
      item.state = levels.has(item.key) ? "idle" : "dim";
    }
    node.state = "lit";
    for (const link of this.links) {
      link.lit =
        (levels.get(link.sourceNode.key) ?? 9) + (levels.get(link.targetNode.key) ?? 9) === 1;
    }
    const targetScale = clamp(Math.max(1.15, this.scale * 1.15), 0.8, 1.8);
    this.animateTo(
      targetScale,
      this.width / 2 - node.x * targetScale,
      this.height / 2 - node.y * targetScale,
    );
    this.callbacks.onStatus?.(`已聚焦「${node.name}」 · 一度 ${counts[1]}　——　点「重置」恢复`);
  }

  /** 重置：清掉点亮与暗化、平移缩放回适配视图。 */
  reset(): void {
    this.clearTimers();
    cancelAnimationFrame(this.animationFrame);
    this.animationFrame = 0;
    for (const node of this.nodes) node.state = "idle";
    for (const link of this.links) link.lit = false;
    this.hoverNode = null;
    this.hoverEdge = null;
    this.userMoved = false;
    this.fitView();
    this.statusDefault();
    this.requestDraw();
  }

  isDefaultView(): boolean {
    return (
      Math.abs(this.scale - this.homeScale) < 0.001 &&
      Math.abs(this.panX - this.homePanX) < 1 &&
      Math.abs(this.panY - this.homePanY) < 1
    );
  }

  get view(): { scale: number; panX: number; panY: number } {
    return { scale: this.scale, panX: this.panX, panY: this.panY };
  }

  getMetrics(): Graph2dMetrics {
    return { ...this.metrics, scale: this.scale, panX: this.panX, panY: this.panY };
  }

  /** 节点屏幕坐标（取证脚本点节点用）。 */
  screenPosition(key: string): { x: number; y: number } | null {
    this.project();
    const node = this.nodes.find((item) => item.key === key);
    return node ? { x: node.screenX, y: node.screenY } : null;
  }

  /** 边中点屏幕坐标（取证脚本点边用）。 */
  edgeAnchor(key: string): { x: number; y: number } | null {
    this.project();
    const edge = this.links.find((item) => item.key === key);
    return edge ? this.edgeMidpoint(edge) : null;
  }

  /** 清掉悬停（宿主从脚本直接打开详情时，别把边高亮和悬停卡片留在画布上）。 */
  clearHover(): void {
    this.setHover(null, null);
  }

  private edgeMidpoint(edge: EngineEdge): { x: number; y: number } {
    return {
      x: (edge.sourceNode.screenX + edge.targetNode.screenX) / 2,
      y: (edge.sourceNode.screenY + edge.targetNode.screenY) / 2,
    };
  }

  private neighborhood(
    hits: GraphViewNode[],
    maxHops: number,
  ): {
    levels: Map<string, number>;
    counts: [number, number, number, number];
  } {
    const byKey = new Map(this.nodes.map((node) => [node.key, node]));
    const adjacency = new Map<string, string[]>();
    for (const node of this.nodes) adjacency.set(node.key, []);
    for (const edge of this.links) {
      if (!byKey.has(edge.source) || !byKey.has(edge.target) || edge.source === edge.target)
        continue;
      adjacency.get(edge.source)?.push(edge.target);
      adjacency.get(edge.target)?.push(edge.source);
    }
    const levels = new Map<string, number>();
    const seen = new Set<string>();
    let frontier = hits.filter((node) => byKey.has(node.key)).map((node) => node.key);
    frontier.forEach((key) => {
      levels.set(key, 0);
      seen.add(key);
    });
    let level = 0;
    while (frontier.length > 0 && level < maxHops) {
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

  private animateTo(scale: number, panX: number, panY: number): void {
    cancelAnimationFrame(this.animationFrame);
    this.animationStart = performance.now();
    this.animationFrom = { scale: this.scale, panX: this.panX, panY: this.panY };
    this.animationTo = { scale, panX, panY };
    const step = (now: number): void => {
      if (this.disposed) return;
      const t = Math.min(1, (now - this.animationStart) / 360);
      const eased = 1 - (1 - t) * (1 - t);
      this.scale =
        this.animationFrom.scale + (this.animationTo.scale - this.animationFrom.scale) * eased;
      this.panX =
        this.animationFrom.panX + (this.animationTo.panX - this.animationFrom.panX) * eased;
      this.panY =
        this.animationFrom.panY + (this.animationTo.panY - this.animationFrom.panY) * eased;
      this.requestDraw();
      if (t < 1) {
        this.animationFrame = requestAnimationFrame(step);
      } else {
        this.animationFrame = 0;
      }
    };
    this.animationFrame = requestAnimationFrame(step);
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  private statusDefault(): void {
    this.callbacks.onStatus?.(
      `节点 ${this.nodes.length} · 边 ${this.links.length} · 拖动平移 · 滚轮缩放 · 点边看谓词`,
    );
  }

  resize(): void {
    const rect = this.host.getBoundingClientRect();
    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    if (width <= 0 || height <= 0) return;
    this.width = width;
    this.height = height;
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    if (!this.userMoved) {
      this.fitView();
    }
    this.requestDraw();
  }

  private fitView(): void {
    if (this.width <= 0 || this.height <= 0 || this.nodes.length === 0) {
      this.homeScale = this.scale;
      this.homePanX = this.panX;
      this.homePanY = this.panY;
      return;
    }
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const node of this.nodes) {
      minX = Math.min(minX, node.x - node.radius);
      minY = Math.min(minY, node.y - node.radius);
      maxX = Math.max(maxX, node.x + node.radius);
      maxY = Math.max(maxY, node.y + node.radius);
    }
    const padding = 64;
    const width = Math.max(1, maxX - minX);
    const height = Math.max(1, maxY - minY);
    const scale = Math.min(
      (this.width - padding * 2) / width,
      (this.height - padding * 2) / height,
      2.2,
    );
    this.scale = clamp(scale, GRAPH2D_ZOOM_MIN, GRAPH2D_ZOOM_MAX);
    this.panX = this.width / 2 - ((minX + maxX) / 2) * this.scale;
    this.panY = this.height / 2 - ((minY + maxY) / 2) * this.scale;
    this.homeScale = this.scale;
    this.homePanX = this.panX;
    this.homePanY = this.panY;
    this.userMoved = false;
  }

  private requestDraw(): void {
    if (this.raf !== 0 || this.disposed) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.project();
      this.draw();
    });
  }

  private project(): void {
    for (const node of this.nodes) {
      node.screenX = this.panX + node.x * this.scale;
      node.screenY = this.panY + node.y * this.scale;
    }
  }

  private draw(): void {
    const context = this.canvas.getContext("2d");
    if (!context) return;
    if (typeof Path2D === "undefined") return;
    const start = performance.now();
    const dpr = window.devicePixelRatio || 1;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.fillStyle = this.palette.bg;
    context.fillRect(0, 0, this.width, this.height);
    context.lineCap = "round";

    // 边分两批：普通边一条 path，点亮 / 悬停 / 选中的边单独描，减少 3000 边时的 draw call。
    const normal = new Path2D();
    const lit = new Path2D();
    for (const edge of this.links) {
      const active = edge.lit || edge === this.hoverEdge;
      const path = active ? lit : normal;
      path.moveTo(edge.sourceNode.screenX, edge.sourceNode.screenY);
      path.lineTo(edge.targetNode.screenX, edge.targetNode.screenY);
    }
    context.strokeStyle = this.palette.edge;
    context.lineWidth = 1.1;
    context.stroke(normal);
    context.strokeStyle = this.palette.edgeLit;
    context.lineWidth = 2;
    context.stroke(lit);
    if (this.hoverEdge) {
      context.strokeStyle = this.palette.edgeHover;
      context.lineWidth = 2.6;
      context.beginPath();
      context.moveTo(this.hoverEdge.sourceNode.screenX, this.hoverEdge.sourceNode.screenY);
      context.lineTo(this.hoverEdge.targetNode.screenX, this.hoverEdge.targetNode.screenY);
      context.stroke();
    }

    // 节点按分类排序后一次 fillStyle 画一段，1000 节点也只换几次色。
    const ordered = [...this.nodes].sort((a, b) => a.category.localeCompare(b.category));
    let currentCategory: GraphCategory | null = null;
    for (const node of ordered) {
      if (node.category !== currentCategory) {
        currentCategory = node.category;
        context.fillStyle = GRAPH_CATEGORY_COLORS[node.category];
      }
      const emphasized = node.state === "lit" || node === this.hoverNode;
      context.globalAlpha = node.state === "dim" ? this.palette.dimAlpha : 1;
      const radius = Math.max(2.2, node.radius * this.scale);
      context.beginPath();
      context.arc(node.screenX, node.screenY, radius, 0, Math.PI * 2);
      context.fill();
      if (emphasized) {
        context.strokeStyle = this.palette.selection;
        context.lineWidth = 1.4;
        context.stroke();
      }
    }
    context.globalAlpha = 1;

    // 标签预算：缩小时只画前 40 个，放大 / 悬停 / 点亮时补画。
    const budget = this.scale < 0.35 ? 20 : this.scale < 0.7 ? 60 : GRAPH2D_LABEL_BUDGET;
    context.textAlign = "left";
    context.textBaseline = "middle";
    context.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
    for (const node of ordered) {
      const emphasized = node.state === "lit" || node === this.hoverNode;
      if (node.state === "dim") continue;
      if (node.labelRank >= budget && !emphasized) continue;
      const radius = Math.max(2.2, node.radius * this.scale);
      context.fillStyle = emphasized ? this.palette.labelLit : this.palette.label;
      context.fillText(
        truncateLabel(node.name, this.scale > 1.2 ? 28 : 20),
        node.screenX + radius + 5,
        node.screenY,
      );
    }
    const elapsed = performance.now() - start;
    this.metrics.frames += 1;
    this.metrics.lastFrameMs = elapsed;
    this.metrics.maxFrameMs = Math.max(this.metrics.maxFrameMs, elapsed);
    this.metrics.avgFrameMs =
      (this.metrics.avgFrameMs * (this.metrics.frames - 1) + elapsed) / this.metrics.frames;
    this.metrics.scale = this.scale;
    this.metrics.panX = this.panX;
    this.metrics.panY = this.panY;
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    cancelAnimationFrame(this.animationFrame);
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
