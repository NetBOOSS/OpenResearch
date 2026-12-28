/**
 * 四期「科研大脑」S2 spike：图谱数据源。
 *
 * 两个来源：
 * - 压测数据（stressLoad）：确定性伪随机生成 500 节点 / 1500 边、三个「文献来源」
 *   聚簇，用来量交互帧率的上限档。
 * - 真实数据（loadReal）：读 S1 抽取证据 p4s-graph-both.json（合并双篇的子图），
 *   文献标题从 p4s-triples-*.json 补。文件没生成时返回 null，界面提示先跑 S1。
 */

/** 节点（key 是归一实体名；真实数据里跨文献同名实体会带多个 paper）。 */
export interface SpkNode {
  key: string;
  name: string;
  papers: number[];
  mentionCount: number;
}

/** 边（真实数据来自三元组；压测数据是采样的中文谓词）。 */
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
  /** paper id → 标题（真实数据用；压测数据里也有假标题）。 */
  titles: Map<number, string>;
}

/** mulberry32：确定性伪随机（同一个种子永远出同一份数据，便于复测）。 */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STRESS_PREDICATES = ["使用", "提出", "基于", "属于", "包含", "解决", "扩展", "优于", "评估"];
const KINDS = ["Method", "Dataset", "Metric", "Concept", "Task"];

/** 压测图：500 节点 / 1500 边（999 条簇内 + 501 条跨簇），三簇各染一个来源。 */
export function stressLoad(seed = 42): SpkGraph {
  const random = prng(seed);
  const titles = new Map<number, string>([
    [1, "压测文献 A"],
    [2, "压测文献 B"],
    [3, "压测文献 C"],
  ]);
  const nodes: SpkNode[] = [];
  for (let i = 0; i < 500; i += 1) {
    const cluster = i % 3;
    nodes.push({
      key: `n${i}`,
      name: `${KINDS[i % KINDS.length]}-${i}`,
      papers: [cluster + 1],
      mentionCount: 1 + Math.floor(random() * 19),
    });
  }
  const pick = (cluster: number) => {
    // 簇内随机挑一个：同簇节点是 cluster + 3k（k ∈ [0,165]）。
    return cluster + 3 * Math.floor(random() * 166);
  };
  const links: SpkLink[] = [];
  const seen = new Set<string>();
  const push = (source: number, target: number, paperId: number) => {
    const dedupe = source < target ? `${source}-${target}` : `${target}-${source}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    links.push({
      source: `n${source}`,
      target: `n${target}`,
      predicate: STRESS_PREDICATES[Math.floor(random() * STRESS_PREDICATES.length)],
      confidence: 0.5 + random() * 0.45,
      paperId,
      sourceSegment: 1 + Math.floor(random() * 30),
      sourcePage: 1 + Math.floor(random() * 20),
    });
  };
  // 簇内：每个节点连两条，共 ~1000 条（少量去重后 999）。
  for (let i = 1; i < 500; i += 1) {
    const cluster = i % 3;
    push(i, pick(cluster), cluster + 1);
    push(i, pick(cluster), cluster + 1);
  }
  // 跨簇：把三个簇织到一起，补足 1500。
  for (let i = 0; links.length < 1500; i += 1) {
    const from = i % 500;
    const to = (from + 167 + Math.floor(random() * 166)) % 500;
    push(from, to, nodes[from].papers[0]);
  }
  return { nodes, links, titles };
}

/** 读真实抽取证据。文件缺失或坏掉返回 null（调用方降级到压测数据并提示）。 */
export async function loadReal(): Promise<SpkGraph | null> {
  try {
    const [both, t8, t9] = await Promise.all([
      fetch("docs/reports/assets/p4s-graph-both.json").then((r) => {
        if (!r.ok) throw new Error(`graph ${r.status}`);
        return r.json() as Promise<{
          nodes: { key: string; name: string; papers: number[]; mention_count: number }[];
          links: {
            source: string;
            target: string;
            predicate: string;
            predicate_norm: string;
            confidence: number;
            paper_id: number;
            source_segment: number;
            source_page: number;
          }[];
        }>;
      }),
      fetch("docs/reports/assets/p4s-triples-8.json")
        .then((r) => (r.ok ? (r.json() as Promise<{ title: string }>) : null))
        .catch(() => null),
      fetch("docs/reports/assets/p4s-triples-9.json")
        .then((r) => (r.ok ? (r.json() as Promise<{ title: string }>) : null))
        .catch(() => null),
    ]);
    const titles = new Map<number, string>();
    if (t8?.title) titles.set(8, t8.title);
    if (t9?.title) titles.set(9, t9.title);
    return {
      nodes: both.nodes.map((node) => ({
        key: node.key,
        name: node.name,
        papers: node.papers,
        mentionCount: node.mention_count,
      })),
      links: both.links.map((link) => ({
        source: link.source,
        target: link.target,
        predicate: link.predicate,
        confidence: link.confidence,
        paperId: link.paper_id,
        sourceSegment: link.source_segment,
        sourcePage: link.source_page,
      })),
      titles,
    };
  } catch {
    return null;
  }
}
