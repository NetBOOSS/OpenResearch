/**
 * 学术检索（二期 E4）：arXiv / Semantic Scholar / OpenAlex 三个公开 API 的直调，
 * 跑在 sidecar 里（Node 出网），不经过工具桥、不依赖模型自带的搜索。
 *
 * 三件事都做了：
 * - **限速**：每个源有自己的最小调用间隔（arXiv 官方礼仪 3 秒；S2 匿名配额紧，1.1 秒；
 *   OpenAlex 200 毫秒）。模块内按源记住上次调用时刻，间隔不够就等。
 * - **重试**：网络错误、429、5xx 各重试两次（退避 1s / 3s；给了 Retry-After 且 ≤10s
 *   就照它等）。
 * - **字段容错**：每个字段单独取，缺的就是 null（arXiv 没有引用数、OpenAlex 的摘要要
 *   从倒排索引拼回来、S2 常缺 openAccessPdf），不让一条坏记录拖垮整次检索。
 */

/** 每个源的最小调用间隔（毫秒）。 */
const MIN_INTERVAL_MS = {
  arxiv: 3_000,
  semanticscholar: 1_100,
  openalex: 200,
};

/** 单个 HTTP 请求的超时。 */
const REQUEST_TIMEOUT_MS = 20_000;

/** 429 / 5xx / 网络错误的重试次数（退避 1s、3s）。 */
const RETRIES = 2;

/** 对外统一的 User-Agent（不含个人信息）。 */
const USER_AGENT = "paper-reader/0.1 (local research assistant)";

/** 上次调用时刻（按源），限速用。 */
const lastCallAt = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等到可以再调这个源（限速）。测试里可以把间隔改小：setMinInterval(source, ms)。 */
export function setMinInterval(source, ms) {
  MIN_INTERVAL_MS[source] = ms;
}

async function respectRate(source) {
  const interval = MIN_INTERVAL_MS[source] ?? 1_000;
  for (;;) {
    const last = lastCallAt.get(source) ?? 0;
    const wait = last + interval - Date.now();
    if (wait <= 0) {
      lastCallAt.set(source, Date.now());
      return;
    }
    await sleep(Math.min(wait, interval));
  }
}

/**
 * 带限速、超时与重试的 GET（要 JSON）。`fetchImpl` 给测试换假实现。
 * 返回解析好的对象；重试用尽仍失败就抛错（错误文案里带源站状态）。
 */
async function getJson(url, source, fetchImpl) {
  const doFetch = fetchImpl ?? ((target, init) => fetch(target, init));
  let lastError = "";
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) {
      await sleep(attempt === 1 ? 1_000 : 3_000);
    }
    await respectRate(source);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await doFetch(url, {
        signal: controller.signal,
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      });
      if (response.status === 429 || response.status >= 500) {
        const retryAfter = Number(response.headers?.get?.("retry-after") ?? "");
        lastError = `源站返回 ${response.status}`;
        if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 10) {
          await sleep(retryAfter * 1_000);
        }
        continue;
      }
      if (!response.ok) {
        throw new Error(`${source} 返回 ${response.status}`);
      }
      return await response.json();
    } catch (error) {
      lastError = error?.name === "AbortError" ? "请求超时" : String(error?.message ?? error);
      // 4xx 不重试（上面 ok=false 已抛）；走到这里的多是网络错误，重试。
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`${source} 检索失败（${lastError}），稍后再试或换一个源`);
}

/** 同上，但要文本（arXiv 的 Atom XML）。 */
async function getText(url, source, fetchImpl) {
  const doFetch = fetchImpl ?? ((target, init) => fetch(target, init));
  let lastError = "";
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) {
      await sleep(attempt === 1 ? 1_000 : 3_000);
    }
    await respectRate(source);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await doFetch(url, {
        signal: controller.signal,
        headers: { "User-Agent": USER_AGENT, Accept: "application/atom+xml" },
      });
      if (response.status === 429 || response.status >= 500) {
        lastError = `源站返回 ${response.status}`;
        continue;
      }
      if (!response.ok) {
        throw new Error(`arXiv 返回 ${response.status}`);
      }
      return await response.text();
    } catch (error) {
      lastError = error?.name === "AbortError" ? "请求超时" : String(error?.message ?? error);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`arXiv 检索失败（${lastError}），稍后再试或换一个源`);
}

/** XML 实体解码（arXiv 标题摘要里常见 &amp; 之类）。 */
function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/** 拿标签里的文本（跨行、含实体；找不到返回 null）。 */
function tag(block, name) {
  const match = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  return match ? decodeEntities(match[1]).replace(/\s+/g, " ").trim() : null;
}

/**
 * arXiv 的接口和条目链接一律走 https：Atom 里给的 `id` 是 `http://arxiv.org/abs/…`，
 * 而有的网络到 arxiv.org 的 80 端口不通（实测连接超时，443 正常），http 链接交给
 * import_papers 下载必失败。
 */
function httpsArxiv(url) {
  return url.replace(/^http:\/\/(export\.)?arxiv\.org\//i, "https://$1arxiv.org/");
}

/** arXiv 的 Atom XML → 统一结果。 */
export function parseArxiv(xml) {
  const out = [];
  for (const entry of xml.match(/<entry>[\s\S]*?<\/entry>/g) ?? []) {
    const id = tag(entry, "id");
    if (!id) {
      continue;
    }
    const title = tag(entry, "title");
    if (!title) {
      continue;
    }
    const authors = [...entry.matchAll(/<name>([\s\S]*?)<\/name>/g)]
      .map((match) => decodeEntities(match[1]).trim())
      .filter(Boolean);
    const published = tag(entry, "published");
    const link = httpsArxiv(id.startsWith("http") ? id : `https://arxiv.org/abs/${id}`);
    out.push({
      source: "arxiv",
      title,
      authors: authors.join(", "),
      year: published ? Number(published.slice(0, 4)) : null,
      abstract: tag(entry, "summary"),
      citationCount: null,
      pdfUrl: link.replace("/abs/", "/pdf/"),
      link,
      externalId: link.split("/abs/").pop() ?? link,
    });
  }
  return out;
}

/** OpenAlex 的倒排索引摘要 → 正文。 */
export function abstractFromInverted(index) {
  if (!index || typeof index !== "object") {
    return null;
  }
  const words = [];
  for (const [word, positions] of Object.entries(index)) {
    if (!Array.isArray(positions)) {
      continue;
    }
    for (const position of positions) {
      if (Number.isInteger(position) && position >= 0 && position < 10_000) {
        words[position] = word;
      }
    }
  }
  const text = words.filter((word) => word !== undefined).join(" ");
  return text === "" ? null : text;
}

/** S2 / OpenAlex 的 JSON → 统一结果（字段容错：缺的是 null）。 */
function fromSemanticScholar(paper) {
  const external = paper?.externalIds ?? {};
  return {
    source: "semanticscholar",
    title: typeof paper?.title === "string" ? paper.title : "",
    authors: Array.isArray(paper?.authors)
      ? paper.authors
          .map((author) => author?.name)
          .filter(Boolean)
          .join(", ")
      : "",
    year: Number.isFinite(paper?.year) ? paper.year : null,
    abstract:
      typeof paper?.abstract === "string" && paper.abstract.trim() !== "" ? paper.abstract : null,
    citationCount: Number.isFinite(paper?.citationCount) ? paper.citationCount : null,
    pdfUrl: typeof paper?.openAccessPdf?.url === "string" ? paper.openAccessPdf.url : null,
    link:
      paper?.url ?? (typeof external?.DOI === "string" ? `https://doi.org/${external.DOI}` : null),
    externalId: external?.ArXiv ? `arXiv:${external.ArXiv}` : (paper?.paperId ?? null),
  };
}

function fromOpenAlex(work) {
  const authors = Array.isArray(work?.authorships)
    ? work.authorships
        .map((authorship) => authorship?.author?.display_name)
        .filter(Boolean)
        .slice(0, 8)
        .join(", ")
    : "";
  return {
    source: "openalex",
    title: typeof work?.display_name === "string" ? work.display_name : "",
    authors,
    year: Number.isFinite(work?.publication_year) ? work.publication_year : null,
    abstract: abstractFromInverted(work?.abstract_inverted_index),
    citationCount: Number.isFinite(work?.cited_by_count) ? work.cited_by_count : null,
    pdfUrl:
      typeof work?.best_oa_location?.pdf_url === "string" ? work.best_oa_location.pdf_url : null,
    link:
      typeof work?.doi === "string" && work.doi.startsWith("https://")
        ? work.doi
        : (work?.id ?? null),
    externalId: typeof work?.id === "string" ? work.id : null,
  };
}

/** 一次检索的参数（`fetchImpl` 给测试换假实现）。 */
export async function searchAcademic(source, query, limit = 8, fetchImpl = undefined) {
  const capped = Math.min(Math.max(Math.round(limit), 1), 10);
  const trimmed = String(query ?? "").trim();
  if (trimmed === "") {
    throw new Error("query 不能为空");
  }
  let items = [];
  if (source === "arxiv") {
    const url =
      `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(trimmed)}` +
      `&start=0&max_results=${capped}`;
    items = parseArxiv(await getText(url, source, fetchImpl));
  } else if (source === "semanticscholar") {
    const fields = "title,authors,year,abstract,externalIds,citationCount,openAccessPdf,url";
    const url =
      `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(trimmed)}` +
      `&limit=${capped}&fields=${fields}`;
    const json = await getJson(url, source, fetchImpl);
    items = (json?.data ?? []).map(fromSemanticScholar);
  } else if (source === "openalex") {
    const url = `https://api.openalex.org/works?search=${encodeURIComponent(trimmed)}&per-page=${capped}`;
    const json = await getJson(url, source, fetchImpl);
    items = (json?.results ?? []).map(fromOpenAlex);
  } else {
    throw new Error(`不认识的源：${source}（arxiv / semanticscholar / openalex）`);
  }
  return { source, query: trimmed, fetchedAt: new Date().toISOString(), items };
}

/** 结果里给模型看的一段摘要（超长截断）。 */
function brief(text, chars) {
  const all = Array.from(String(text ?? ""));
  if (all.length <= chars) {
    return all.join("");
  }
  return `${all.slice(0, chars).join("")}…`;
}

/** 检索结果 → 给模型看的文本（引用数带来源与抓取时间，设计 7.4）。 */
export function formatAcademic(result) {
  const sourceNames = {
    arxiv: "arXiv",
    semanticscholar: "Semantic Scholar",
    openalex: "OpenAlex",
  };
  const sourceName = sourceNames[result.source] ?? result.source;
  if (result.items.length === 0) {
    return (
      `${sourceName} 检索「${result.query}」没有命中。换个关键词（或换一种语言）再试。` +
      `（数据来源 ${sourceName}，抓取时间 ${result.fetchedAt}）`
    );
  }
  const lines = [
    `${sourceName} 检索「${result.query}」命中 ${result.items.length} 条（数据来源 ${sourceName}，抓取时间 ${result.fetchedAt}）：`,
  ];
  result.items.forEach((item, index) => {
    const year = item.year === null ? "年份未知" : item.year;
    const authors = item.authors === "" ? "作者未知" : item.authors;
    const citations =
      item.citationCount === null
        ? "该源不提供引用数"
        : `被引 ${item.citationCount} 次（${sourceName}）`;
    lines.push(
      `${index + 1}. 《${item.title}》`,
      `   作者：${authors}；${year}；${citations}`,
      `   摘要：${item.abstract === null ? "（该源没给摘要）" : brief(item.abstract, 300)}`,
      `   链接：${item.link ?? "无"}`,
    );
    if (item.pdfUrl !== null) {
      lines.push(`   PDF（入库用 pdf_url）：${item.pdfUrl}`);
    } else {
      lines.push(`   PDF：这个源没有给开放获取的 PDF 链接`);
    }
  });
  lines.push(
    "（入库时把上面每条的 title / authors / year / source / pdf_url 原样带给 import_papers；" +
      "引用数在报告里要注明数据来源与抓取时间。）",
  );
  return lines.join("\n");
}
