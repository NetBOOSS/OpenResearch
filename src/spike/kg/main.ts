/**
 * 四期「科研大脑」S2 spike 页入口（kg-spike.html）。
 *
 * 用法（开发服务器提供，vite build 不打包，不是应用的一部分）：
 *   pnpm dev
 *   浏览器或 Tauri 真窗口打开 http://localhost:1420/kg-spike.html
 * 参数：?data=stress|real（压测 500×1500 / 真实抽取子图）
 *       ?theme=dark|light　?autobench=1（载入后自动跑一轮基准）
 *
 * 交互（owner 要看的三件）：悬停出卡片（实体名 + 来源文献 + 相关边）、
 * 点节点聚焦邻域（非邻域淡出，点空白复位）、节点按文献来源着色。
 */

import { Bench, type PhaseResult } from "./bench";
import { loadReal, stressLoad } from "./data";
import type { SpkGraph, SpkNode } from "../../components/knowledge/graph3d";
import { DARK, KgGraph, LIGHT, type Palette } from "../../components/knowledge/graph3d";

const params = new URLSearchParams(location.search);

function el<T extends HTMLElement>(selector: string): T {
  const found = document.querySelector(selector);
  if (!found) throw new Error(`missing ${selector}`);
  return found as T;
}

const container = el<HTMLElement>("#graph");
const statusLine = el<HTMLElement>("#status");
const card = el<HTMLElement>("#card");
const banner = el<HTMLElement>("#banner");
const results = el<HTMLElement>("#results");

let graph: KgGraph;
let bench: Bench;
let data: SpkGraph;
let paletteName: "dark" | "light" = params.get("theme") === "light" ? "light" : "dark";

function setStatus(text: string): void {
  statusLine.textContent = text;
}

function applyTheme(): void {
  document.documentElement.dataset.theme = paletteName;
  const palette: Palette = paletteName === "light" ? LIGHT : DARK;
  document.body.style.background = palette.bg;
  graph.applyPalette(palette);
}

function titleOf(paperId: number): string {
  return data.titles.get(paperId) ?? `文献 ${paperId}`;
}

function paperLabel(node: SpkNode): string {
  if (node.papers.length === 0) return "来源未知";
  if (node.papers.length > 1) return `${node.papers.map(titleOf).join("、")}（跨文献）`;
  return titleOf(node.papers[0]);
}

/** 悬停卡片：实体名 + 来源文献 + 提及数 + 相关边（最多列 6 条）。 */
function showCard(node: SpkNode, x: number, y: number): void {
  const related = graph.incidentLinks(node.key, data);
  const rows = related
    .slice(0, 6)
    .map(
      (link) => `<tr><td>${escapeHtml(link.other)}</td><td>${escapeHtml(link.predicate)}</td></tr>`,
    )
    .join("");
  const more = related.length > 6 ? `<p class="card-more">…共 ${related.length} 条相关边</p>` : "";
  card.innerHTML =
    `<h3>${escapeHtml(node.name)}</h3>` +
    `<p class="card-meta">${escapeHtml(paperLabel(node))} · 提及 ${node.mentionCount} 次 · 度 ${graph.nodeDegree(node.key)}</p>` +
    `<table><thead><tr><th>相关实体</th><th>谓词</th></tr></thead><tbody>${rows}</tbody></table>${more}`;
  card.hidden = false;
  const rect = container.getBoundingClientRect();
  card.style.left = `${Math.min(x + 16, rect.width - 260)}px`;
  card.style.top = `${Math.min(y + 16, rect.height - 160)}px`;
}

function hideCard(): void {
  card.hidden = true;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

function showBanner(text: string): void {
  banner.textContent = text;
  banner.hidden = !text;
}

function renderResults(all: PhaseResult[]): void {
  const rows = all
    .map(
      (r) =>
        `<tr><td>${escapeHtml(r.phase)}</td><td>${r.windows}</td><td>${r.avgFps.toFixed(1)}</td><td>${r.minFps.toFixed(1)}</td>` +
        `<td class="${r.minFps >= 30 ? "ok" : "bad"}">${r.minFps >= 30 ? "达标" : "低于 30"}</td></tr>`,
    )
    .join("");
  results.innerHTML = `<table><thead><tr><th>阶段</th><th>采样窗</th><th>平均 fps</th><th>最低 fps</th><th>判读</th></tr></thead><tbody>${rows}</tbody></table>`;
  results.dataset.done = "1";
}

async function main(): Promise<void> {
  const wantReal = params.get("data") === "real";
  setStatus("载入数据…");
  let real: SpkGraph | null = null;
  if (wantReal) {
    real = await loadReal();
    if (!real) setStatus("真实数据还没就绪（先跑 S1 的 ignored 测试），已降级到压测数据");
  }
  data = real ?? stressLoad();
  setStatus(
    `数据：${real ? "真实抽取子图" : "压测合成"}　节点 ${data.nodes.length}　边 ${data.links.length}`,
  );

  graph = new KgGraph(container, data);
  bench = new Bench(graph);
  applyTheme();

  graph.onHover = (node, x, y) => {
    if (node) showCard(node, x, y);
    else hideCard();
  };
  graph.onSelect = (node) => {
    if (!node) {
      graph.focusNeighborhood(null);
      showBanner("");
      return;
    }
    const range = graph.focusNeighborhood(node.key);
    showBanner(
      `已聚焦「${node.name}」的邻域：${range.nodes} 节点 / ${range.links} 边　——　点击空白处复位`,
    );
  };

  window.addEventListener("resize", () => graph.resize());

  el<HTMLButtonElement>("#theme-toggle").addEventListener("click", () => {
    paletteName = paletteName === "dark" ? "light" : "dark";
    applyTheme();
    setStatus(`主题：${paletteName === "dark" ? "深" : "浅"}`);
  });
  el<HTMLButtonElement>("#bench").addEventListener("click", () => {
    void runBench();
  });
  el<HTMLButtonElement>("#reset").addEventListener("click", () => {
    graph.focusNeighborhood(null);
    showBanner("");
  });

  if (params.get("autobench") === "1" || params.get("demo") === "1") {
    setStatus("等待布局稳定…");
    const settled = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 12000);
      graph.onEngineStop(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    await settled;
    await runBench();
  }

  if (params.get("demo") === "1") {
    // 演示模式：基准跑完后自动悬停最忙节点（出卡片），再聚焦它的邻域，
    // 供真窗口截图取证（不需要人手点鼠标）。
    await sleep(800);
    const key = graph.busiestNode();
    if (key) {
      const canvas = graph.canvas();
      const position = graph.screenPosition(key);
      if (position) {
        canvas.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            clientX: position.x,
            clientY: position.y,
            pointerId: 3,
            pointerType: "mouse",
          }),
        );
      }
      await sleep(1200);
      const node = data.nodes.find((n: { key: string }) => n.key === key);
      if (node) graph.onSelect?.(node);
      setStatus(`演示：悬停「${node?.name ?? key}」出卡片 + 点击聚焦邻域`);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let benchRunning = false;

async function runBench(): Promise<void> {
  if (benchRunning) return;
  benchRunning = true;
  graph.focusNeighborhood(null);
  showBanner("");
  hideCard();
  delete results.dataset.done;
  try {
    const all = await bench.run((result) => {
      setStatus(
        `基准中：${result.phase}　avg ${result.avgFps.toFixed(1)} / min ${result.minFps.toFixed(1)} fps`,
      );
    });
    renderResults(all);
    const worst = Math.min(...all.map((r) => r.minFps));
    setStatus(`基准完成：最低阶段 ${worst.toFixed(1)} fps（阈值 30）——表格见下方`);
  } finally {
    benchRunning = false;
  }
}

void main();
