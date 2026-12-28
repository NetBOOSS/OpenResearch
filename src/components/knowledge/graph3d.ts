/**
 * 四期「科研大脑」：3d-force-graph 的封装（S2 spike 起家，M2 起产品全屏视图与 spike 基准共用）。
 *
 * 负责：建图与主题上色（背景透明用应用底色）、按文献来源着色、悬停卡片、
 * 点节点聚焦邻域（非邻域淡出）、相机工具（自动环绕 / 变焦脉冲 / 屏幕坐标换算）。
 * 帧率基准（bench.ts）只调这里的工具，不直接碰库对象。
 */

import ForceGraph3D from "3d-force-graph";
import type { ForceGraph3DInstance, LinkObject, NodeObject } from "3d-force-graph";
import * as THREE from "three";

/** 图数据的通用形状（S2 spike 起，M2 产品视图与 spike 基准共用）。 */
export interface SpkNode {
  key: string;
  name: string;
  /** 中文译名（五期 UX1/G3；没有为空串）。 */
  nameZh?: string;
  papers: number[];
  mentionCount: number;
}

export interface SpkLink {
  source: string;
  target: string;
  predicate: string;
  confidence: number;
  paperId: number;
  sourceSegment: number;
  sourcePage: number;
}

export interface SpkGraph {
  nodes: SpkNode[];
  links: SpkLink[];
  /** paper id → 标题（展示用）。 */
  titles: Map<number, string>;
}

/** 深浅两套配色：节点按文献来源着色，深色主题亮一点、浅色主题沉一点。 */
export interface Palette {
  papers: Map<number, string>;
  multi: string;
  link: string;
  linkFocused: string;
  nodeDim: string;
  bg: string;
}

/** 分段环纹球的纹理缓存：键是颜色组合（切主题换配色时键变，自然换纹理）。 */
const stripedTextures = new Map<string, THREE.Texture>();

/** 画一张 k 段等宽竖条纹的贴图（球面上呈经线分段 = 环色）。 */
function stripedTexture(colors: string[]): THREE.Texture {
  const key = colors.join("|");
  const cached = stripedTextures.get(key);
  if (cached) {
    return cached;
  }
  const width = 32 * colors.length;
  const height = 16;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (context) {
    colors.forEach((color, index) => {
      context.fillStyle = color;
      context.fillRect((width / colors.length) * index, 0, width / colors.length + 1, height);
    });
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  stripedTextures.set(key, texture);
  return texture;
}

/** 分段环纹球（半径公式与 three-forcegraph 默认球一致）。 */
function stripedSphere(colors: string[], radius: number): THREE.Mesh {
  return new THREE.Mesh(
    new THREE.SphereGeometry(radius, 16, 12),
    new THREE.MeshLambertMaterial({ map: stripedTexture(colors) }),
  );
}

export const DARK: Palette = {
  papers: new Map([
    [1, "#60a5fa"],
    [2, "#4ade80"],
    [3, "#f471b5"],
    [8, "#60a5fa"],
    [9, "#4ade80"],
  ]),
  multi: "#fbbf24",
  link: "rgba(255,255,255,0.14)",
  linkFocused: "rgba(255,255,255,0.55)",
  nodeDim: "rgba(255,255,255,0.10)",
  bg: "#1f2228",
};

export const LIGHT: Palette = {
  papers: new Map([
    [1, "#2563eb"],
    [2, "#16a34a"],
    [3, "#db2777"],
    [8, "#2563eb"],
    [9, "#16a34a"],
  ]),
  multi: "#b45309",
  link: "rgba(31,34,40,0.16)",
  linkFocused: "rgba(31,34,40,0.55)",
  nodeDim: "rgba(31,34,40,0.10)",
  bg: "#ffffff",
};

/** 3d-force-graph 会在节点/边对象上挂 x/y/z 与解析后的 source/target；这里用它的原生形状。 */
type FgNode = NodeObject & Partial<SpkNode> & { key?: string };
type FgLink = LinkObject<FgNode> & { spk?: SpkLink };

/** OrbitControls 里我们用到的最小面（库的 controls() 只给了 object）。 */
interface OrbitLike {
  autoRotate: boolean;
  autoRotateSpeed: number;
  update: () => void;
}

/** 边端点的 key：3d-force-graph 会把字符串端点替换成节点对象，两头都取得到。 */
function endpointKey(link: FgLink, side: "source" | "target"): string | undefined {
  const end = link[side];
  if (end === undefined) return undefined;
  if (typeof end === "object") return (end as FgNode).key ?? String(end.id ?? "");
  return String(end);
}

export class KgGraph {
  private readonly graph: ForceGraph3DInstance<FgNode, FgLink>;
  private readonly container: HTMLElement;
  private palette: Palette = DARK;
  private focus: Set<string> | null = null;
  private degree = new Map<string, number>();

  /** 悬停卡片回调（main.ts 提供 DOM 卡片的填充逻辑）。 */
  onHover: ((node: SpkNode | null, x: number, y: number) => void) | null = null;
  /** 点节点 / 点空白（node 为 null 时）的回调。 */
  onSelect: ((node: SpkNode | null) => void) | null = null;
  /** 多篇共现实体用「分段环纹球」替代默认球（M3：节点按来源文献着色）。 */
  private stripedMulti = false;

  /**
   * 多篇共现实体的着色改成分段环纹球：球面按来源文献等宽分段、每段取该文献的
   * 颜色（canvas 条纹纹理贴 MeshLambertMaterial）。单篇实体不动——返回 null 让
   * 库走默认纯色球。半径公式与库默认一致（cbrt(val)×nodeRelSize），两种球混排
   * 不突兀。只装一次 accessor；调第二次只是翻开关。
   */
  useStripedMultiNodes(on: boolean): void {
    this.stripedMulti = on;
    if (!on) {
      return;
    }
    // 库的运行时约定：accessor 返回 falsy（这里 null）时该节点走默认球；类型上
    // 不认 null，收窄成库要的形状。
    this.graph.nodeThreeObject(((node: FgNode) => {
      const papers = node.papers ?? [];
      if (!this.stripedMulti || papers.length <= 1) {
        return null;
      }
      const colors = papers.map((id: number) => this.palette.papers.get(id) ?? this.palette.multi);
      const radius = Math.cbrt(1 + Math.sqrt(node.mentionCount ?? 1)) * 4;
      return stripedSphere(colors, radius);
    }) as unknown as (node: FgNode) => THREE.Object3D);
  }

  constructor(container: HTMLElement, graph: SpkGraph) {
    this.container = container;
    for (const link of graph.links) {
      this.degree.set(link.source, (this.degree.get(link.source) ?? 0) + 1);
      this.degree.set(link.target, (this.degree.get(link.target) ?? 0) + 1);
    }
    this.graph = new ForceGraph3D(container, { controlType: "orbit" }) as ForceGraph3DInstance<
      FgNode,
      FgLink
    >;
    this.graph
      .graphData({ nodes: graph.nodes as FgNode[], links: graph.links as unknown as FgLink[] })
      .nodeId("key")
      .nodeVal((node) => 1 + Math.sqrt(node.mentionCount ?? 1))
      .nodeLabel((node) =>
        node.key
          ? `${node.name}${node.nameZh && node.nameZh !== node.name ? ` · ${node.nameZh}` : ""}（提及 ${node.mentionCount ?? 1} 次）`
          : "",
      )
      .nodeColor((node) => this.nodeColor(node))
      .nodeOpacity(0.85)
      .linkColor((link) => this.linkColor(link))
      .linkOpacity(0.9)
      .linkWidth(0.6)
      .linkDirectionalArrowLength(3)
      .linkDirectionalArrowRelPos(0.8)
      .linkVisibility((link) => this.linkVisible(link))
      .backgroundColor("rgba(0,0,0,0)")
      .showNavInfo(false)
      .warmupTicks(60)
      .onNodeHover((node, previous) => {
        container.style.cursor = node ? "pointer" : "grab";
        if (node === previous) return;
        const rect = container.getBoundingClientRect();
        this.onHover?.(
          this.toSpk(node),
          this.lastPointer.x - rect.left,
          this.lastPointer.y - rect.top,
        );
        if (!node) this.onHover?.(null, 0, 0);
      })
      .onNodeClick((node) => {
        const spk = this.toSpk(node);
        if (spk) this.onSelect?.(spk);
      })
      .onBackgroundClick(() => this.onSelect?.(null));
    this.trackPointer();
    this.resize();
  }

  private lastPointer = { x: 0, y: 0 };

  private trackPointer(): void {
    // onNodeHover 回调不带坐标，自己记一份指针位置供卡片跟随。
    this.container.addEventListener("pointermove", (event) => {
      this.lastPointer.x = event.clientX;
      this.lastPointer.y = event.clientY;
    });
  }

  private toSpk(node: FgNode | null): SpkNode | null {
    if (!node?.key) return null;
    return {
      key: node.key,
      name: node.name ?? node.key,
      papers: node.papers ?? [],
      mentionCount: node.mentionCount ?? 1,
    };
  }

  private nodeColor(node: FgNode): string {
    const key = node.key ?? "";
    if (this.focus && !this.focus.has(key)) return this.palette.nodeDim;
    const papers = node.papers ?? [];
    if (papers.length > 1) return this.palette.multi;
    return this.palette.papers.get(papers[0] ?? -1) ?? this.palette.multi;
  }

  private linkColor(link: FgLink): string {
    const source = endpointKey(link, "source");
    const target = endpointKey(link, "target");
    if (this.focus) {
      const inside =
        source !== undefined &&
        target !== undefined &&
        this.focus.has(source) &&
        this.focus.has(target);
      return inside ? this.palette.linkFocused : this.palette.link;
    }
    return this.palette.link;
  }

  private linkVisible(link: FgLink): boolean {
    if (!this.focus) return true;
    const source = endpointKey(link, "source");
    const target = endpointKey(link, "target");
    return (
      source !== undefined &&
      target !== undefined &&
      this.focus.has(source) &&
      this.focus.has(target)
    );
  }

  /** 切主题：改配色并刷新。背景保持透明（页面底色就是应用底色）。 */
  applyPalette(palette: Palette): void {
    this.palette = palette;
    this.graph.refresh();
  }

  /** 聚焦一个节点的 1-hop 邻域；null 复位。 */
  focusNeighborhood(key: string | null): { nodes: number; links: number } {
    if (!key) {
      this.focus = null;
      this.graph.refresh();
      this.zoomToFit();
      return { nodes: 0, links: 0 };
    }
    const graph = this.graph.graphData();
    const neighbors = new Set<string>([key]);
    let links = 0;
    for (const link of graph.links) {
      const source = endpointKey(link, "source");
      const target = endpointKey(link, "target");
      if (source === undefined || target === undefined) continue;
      if (source === key) {
        neighbors.add(target);
        links += 1;
      } else if (target === key) {
        neighbors.add(source);
        links += 1;
      }
    }
    this.focus = neighbors;
    this.graph.refresh();
    this.graph.zoomToFit(600, 80, (node) => node.key !== undefined && neighbors.has(node.key));
    return { nodes: neighbors.size, links };
  }

  zoomToFit(): void {
    this.graph.zoomToFit(600, 60);
  }

  resize(): void {
    const rect = this.container.getBoundingClientRect();
    this.graph.width(rect.width).height(rect.height);
  }

  canvas(): HTMLCanvasElement {
    return this.container.querySelector("canvas") as HTMLCanvasElement;
  }

  /** 自动环绕（基准的 orbit 阶段用；OrbitControls 的 autoRotate 需要每帧 update）。 */
  setAutoRotate(on: boolean): void {
    const controls = this.graph.controls() as unknown as OrbitLike;
    controls.autoRotate = on;
    controls.autoRotateSpeed = 1.2;
  }

  /** 按正弦脉冲改相机距离（基准的 zoom 阶段用）。depth 0 表示复位。 */
  zoomPulse(t: number): void {
    const distance = 420 * (1 + 0.45 * Math.sin(t / 900));
    this.graph.cameraPosition({ x: 0, y: 0, z: distance });
  }

  /** 节点当前屏幕坐标（合成指针事件定位节点用）。 */
  screenPosition(key: string): { x: number; y: number } | null {
    const node = this.graph.graphData().nodes.find((n) => n.key === key);
    if (!node || node.x === undefined || node.y === undefined || node.z === undefined) return null;
    const coords = this.graph.graph2ScreenCoords(node.x, node.y, node.z);
    return { x: coords.x, y: coords.y };
  }

  /** 度数最高的节点（节点拖拽阶段挑它，最重的情形）。 */
  busiestNode(): string | null {
    let best: string | null = null;
    let bestDegree = -1;
    for (const [key, degree] of this.degree) {
      if (degree > bestDegree) {
        best = key;
        bestDegree = degree;
      }
    }
    return best;
  }

  nodeDegree(key: string): number {
    return this.degree.get(key) ?? 0;
  }

  /** 相邻边列表（悬停卡片用）：返回 [谓词, 对端名, paperId]。 */
  incidentLinks(
    key: string,
    graph: SpkGraph,
  ): { predicate: string; other: string; paperId: number }[] {
    const out: { predicate: string; other: string; paperId: number }[] = [];
    for (const link of graph.links) {
      if (link.source === key)
        out.push({ predicate: link.predicate, other: link.target, paperId: link.paperId });
      else if (link.target === key)
        out.push({ predicate: link.predicate, other: link.source, paperId: link.paperId });
    }
    return out;
  }

  pause(): void {
    this.graph.pauseAnimation();
  }

  resume(): void {
    this.graph.resumeAnimation();
  }

  onEngineStop(callback: () => void): void {
    this.graph.onEngineStop(callback);
  }
}
