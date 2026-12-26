import assert from "node:assert/strict";
import { describe, it } from "node:test";

/**
 * 学术检索（二期 E4）的单测：不连外网——fetch 换成假实现，arXiv 的 Atom XML、
 * S2 的 429 重试、OpenAlex 的倒排索引摘要、限速与字段容错都在这里过一遍。
 */
import {
  abstractFromInverted,
  formatAcademic,
  parseArxiv,
  searchAcademic,
  setMinInterval,
} from "../src/academic.mjs";

/** 假 fetch：按 URL 前缀回预先排好的应答（{status, headers, body}），消耗一条。 */
function fakeFetch(script) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    const index = script.findIndex((item) => item.match === undefined || item.match(url));
    assert.notEqual(index, -1, `假 fetch 没排到这一条：${url}`);
    const [item] = script.splice(index, 1);
    return new Response(item.body, {
      status: item.status ?? 200,
      headers: item.headers ?? { "Content-Type": "application/json" },
    });
  };
  return { impl, calls };
}

const ARXIV_ATOM = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>ArXiv Query</title>
  <entry>
    <id>http://arxiv.org/abs/2401.12345v1</id>
    <updated>2024-01-20T00:00:00Z</updated>
    <published>2024-01-15T00:00:00Z</published>
    <title>Attention &amp;Friends: A Survey</title>
    <summary>
      We survey attention mechanisms
      across modalities.
    </summary>
    <author><name>张三</name></author>
    <author><name>Ada Lovelace</name></author>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2402.99999v1</id>
    <published>2024-02-01T00:00:00Z</published>
    <title>Another Paper</title>
    <summary>Short abstract.</summary>
    <author><name>Li Si</name></author>
  </entry>
</feed>`;

describe("arXiv 的 Atom XML", () => {
  it("条目解析：标题实体解码、作者、年份、链接一律 https、PDF 链接由 abs 换成 pdf", () => {
    const items = parseArxiv(ARXIV_ATOM);
    assert.equal(items.length, 2);
    assert.equal(items[0].title, "Attention &Friends: A Survey");
    assert.equal(items[0].authors, "张三, Ada Lovelace");
    assert.equal(items[0].year, 2024);
    // Atom 里给的是 http://arxiv.org/…；有的网络到 80 端口不通，链接要升级成 https。
    assert.equal(items[0].pdfUrl, "https://arxiv.org/pdf/2401.12345v1");
    assert.equal(items[0].link, "https://arxiv.org/abs/2401.12345v1");
    assert.equal(items[0].externalId, "2401.12345v1");
    assert.equal(items[0].citationCount, null, "arXiv 不提供引用数");
    assert.ok(items[0].abstract.includes("survey attention mechanisms"));
    // 第二条同样升级。
    assert.equal(items[1].link, "https://arxiv.org/abs/2402.99999v1");
  });

  it("searchAcademic('arxiv') 走限速与重试配置，取回并格式化", async () => {
    setMinInterval("arxiv", 1);
    const { impl, calls } = fakeFetch([
      {
        match: (url) => url.includes("export.arxiv.org"),
        body: ARXIV_ATOM,
        headers: { "Content-Type": "application/atom+xml" },
      },
    ]);
    const result = await searchAcademic("arxiv", "attention survey", 5, impl);
    assert.equal(result.items.length, 2);
    assert.match(calls[0].url, /^https:\/\/export\.arxiv\.org\/api\/query\?/);
    assert.match(calls[0].url, /search_query=all:attention%20survey/);
    assert.match(calls[0].url, /max_results=5/);
    const text = formatAcademic(result);
    assert.match(text, /arXiv 检索「attention survey」命中 2 条/);
    assert.match(text, /《Attention &Friends: A Survey》/);
    assert.match(text, /该源不提供引用数/);
    assert.match(text, /PDF（入库用 pdf_url）：https:\/\/arxiv.org\/pdf\//);
    assert.match(text, /数据来源 arXiv，抓取时间/);
  });
});

describe("Semantic Scholar", () => {
  it("429 一次后重试成功；字段缺了容错成 null", async () => {
    setMinInterval("semanticscholar", 1);
    const tooMany = {
      match: (url) => url.includes("api.semanticscholar.org"),
      status: 429,
      body: JSON.stringify({ message: "Too Many Requests" }),
      headers: { "Retry-After": "0", "Content-Type": "application/json" },
    };
    const ok = {
      match: (url) => url.includes("api.semanticscholar.org"),
      body: JSON.stringify({
        data: [
          {
            title: "ResNet Revisited",
            authors: [{ name: "Kaiming He" }],
            year: 2023,
            abstract: null,
            externalIds: { ArXiv: "2301.00001", DOI: "10.0000/x" },
            citationCount: 1234,
            openAccessPdf: { url: "https://example.org/paper.pdf" },
            url: "https://www.semanticscholar.org/paper/abc",
          },
        ],
      }),
    };
    const { impl, calls } = fakeFetch([tooMany, ok]);
    const result = await searchAcademic("semanticscholar", "resnet", 3, impl);
    assert.equal(calls.length, 2, "429 之后要重试一次");
    assert.equal(result.items[0].title, "ResNet Revisited");
    assert.equal(result.items[0].abstract, null);
    assert.equal(result.items[0].citationCount, 1234);
    assert.equal(result.items[0].pdfUrl, "https://example.org/paper.pdf");
    assert.equal(result.items[0].externalId, "arXiv:2301.00001");
    const text = formatAcademic(result);
    assert.match(text, /被引 1234 次（Semantic Scholar）/);
    assert.match(text, /该源没给摘要/);
  });
});

describe("OpenAlex", () => {
  it("倒排索引拼回摘要；没有 OA PDF 时如实说", async () => {
    setMinInterval("openalex", 1);
    const { impl, calls } = fakeFetch([
      {
        match: (url) => url.includes("api.openalex.org"),
        body: JSON.stringify({
          results: [
            {
              display_name: "A Graph Paper",
              authorships: [
                { author: { display_name: "Wu" } },
                { author: { display_name: "Zhao" } },
              ],
              publication_year: 2025,
              abstract_inverted_index: {
                We: [0],
                propose: [1],
                a: [2],
                method: [3],
              },
              cited_by_count: 7,
              doi: "https://doi.org/10.1000/xyz",
              best_oa_location: null,
              id: "https://openalex.org/W1",
            },
          ],
        }),
      },
    ]);
    const result = await searchAcademic("openalex", "graph", 5, impl);
    assert.match(calls[0].url, /per-page=5/);
    assert.equal(result.items[0].authors, "Wu, Zhao");
    assert.equal(result.items[0].abstract, "We propose a method");
    assert.equal(result.items[0].citationCount, 7);
    assert.equal(result.items[0].pdfUrl, null);
    assert.equal(result.items[0].link, "https://doi.org/10.1000/xyz");
    const text = formatAcademic(result);
    assert.match(text, /这个源没有给开放获取的 PDF 链接/);
  });

  it("倒排索引的空洞与坏值不炸（缺的词位留空、非整数位置忽略）", () => {
    const text = abstractFromInverted({ hello: [0], world: [2], bad: ["x"] });
    assert.equal(text, "hello world");
    assert.equal(abstractFromInverted(null), null);
    assert.equal(abstractFromInverted({}), null);
  });
});

describe("参数与错误", () => {
  it("不认识的源、空关键词报错；限速让同源的第二次调用等一拍", async () => {
    await assert.rejects(
      searchAcademic("google", "x", 5, async () => {}),
      /不认识的源/,
    );
    await assert.rejects(
      searchAcademic("arxiv", "  ", 5, async () => {}),
      /query 不能为空/,
    );

    setMinInterval("openalex", 120);
    const started = Date.now();
    const { impl } = fakeFetch([
      { match: (url) => url.includes("api.openalex.org"), body: JSON.stringify({ results: [] }) },
      { match: (url) => url.includes("api.openalex.org"), body: JSON.stringify({ results: [] }) },
    ]);
    await searchAcademic("openalex", "a", 1, impl);
    await searchAcademic("openalex", "b", 1, impl);
    assert.ok(Date.now() - started >= 100, "第二次调用要被限速挡一拍");
    setMinInterval("openalex", 200);
  });
});
