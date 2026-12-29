import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCssFile, parseRules } from "../../../testUtils/cssRules";

/**
 * 设置页的视觉合同 = prototype/shared.css「设置页（页面 5）」一段 + page-6.html（三期 R4/T8）。
 * 这里对着原型核：原型每条规则里的每条声明，src/components/settings/settings.css 里对应的规则
 * 都要有、值一样。真软件有意不照抄的属性逐条列在 MAPPED 里并写明理由——没列的多了差异，
 * 这里会红；列了却其实一样的也会红（说明理由过期了，该从表里删掉）。
 */

const prototype = parseCssFile(resolve(process.cwd(), "prototype/shared.css")).rules;
const app = parseCssFile(resolve(process.cwd(), "src/components/settings/settings.css")).rules;
/** 基础件（按钮 / 标签 / 输入框 / 进度条）是全站的，三期 R4/T1 起放在 style.css。 */
const global = parseCssFile(resolve(process.cwd(), "src/style.css")).rules;

/** 一处有意不照抄：原型里的哪个属性，为什么不抄。 */
type Deviation = readonly [property: string, reason: string];

/** [原型里的规则, 真软件里对应的规则, 有意不照抄的属性]。两条规则同名时第二个参数省略。 */
type Mapping = readonly [
  prototypeSelector: string,
  appSelector: string,
  deviations: readonly Deviation[],
];

/** 名称、地址过长要截断：截断写在 .preset2 > .pv-name / .pv-url 那一条上，容器改成 block。 */
const ELLIPSIS_ON_THE_LINE_ITSELF =
  "截断写在另一条规则 .preset2 > .pv-name / .pv-url 上（容器改成 block）";

const MAPPED: readonly Mapping[] = [
  // ── 页面 ──
  [".set-scroll", ".set-scroll", []],
  [
    ".set-head",
    ".set-head",
    [
      [
        "padding",
        "页头多了一枚返回按钮（✕），做成一行：眉题和标题在左、按钮在右，底部留白相应加宽",
      ],
    ],
  ],
  [".set-head h2", ".set-head h2", []],
  [".set-section", ".set-section", []],
  [".set-section:last-child", ".set-section:last-child", []],
  [".set-sec-head", ".set-sec-head", []],
  [".set-sec-head h3", ".set-sec-head h3", []],
  [".meta-note", ".meta-note", []],

  // ── 模型服务：一行一家 ──
  [
    ".provider-row",
    ".provider-row",
    [
      [
        "gap",
        "行下面还要放「测试失败的完整原因」（原型没有那一行）：列间距照旧 14，行间距收紧到 6",
      ],
    ],
  ],
  [".provider-row:last-child", ".provider-row:last-child", []],
  [
    ".pv-name",
    ".pv-name",
    [
      [
        "gap",
        "名称加标签放不下一行时标签掉到第二行：列间距照旧 8，行间距收紧到 2（与右边模型名那一行对齐）",
      ],
    ],
  ],
  [
    ".pv-url",
    ".pv-url",
    [
      ["overflow", "这一格真软件里是两行（地址 + 模型名）：截断写在每一行（.pv-line）上"],
      ["white-space", "同上：写在 .pv-line 上"],
      ["text-overflow", "同上：写在 .pv-line 上"],
    ],
  ],
  [".pv-key", ".pv-key", []],
  [".pv-test", ".pv-test", []],
  [".pv-result", ".pv-result", []],

  // ── 添加供应商 · 模态弹窗 ──
  [".modal-dialog", ".modal-dialog", []],
  [".modal-dialog::backdrop", ".modal-backdrop", []],
  [".modal-head", ".modal-head", []],
  [".modal-title", ".modal-title", []],
  [".modal-sec", ".modal-sec", []],
  [".preset-scroll", ".preset-scroll", []],
  [".preset-scroll::-webkit-scrollbar", ".preset-scroll::-webkit-scrollbar", []],
  [".preset-scroll::-webkit-scrollbar-track", ".preset-scroll::-webkit-scrollbar-track", []],
  [".preset-scroll::-webkit-scrollbar-thumb", ".preset-scroll::-webkit-scrollbar-thumb", []],
  [
    ".preset-scroll::-webkit-scrollbar-thumb:hover",
    ".preset-scroll::-webkit-scrollbar-thumb:hover",
    [],
  ],
  [".preset-grid2", ".preset-grid2", []],
  [".preset2", ".preset2", []],
  [".preset2:hover", ".preset2:hover", []],
  [".preset2.is-current", ".preset2.is-current", []],
  [
    ".preset2 .pv-name",
    ".preset2 .pv-name",
    [
      ["display", "改成 block：flex 容器里的文字不做省略号"],
      ["color", "沿用 .pv-name 本来那一条（--fg）"],
      ["align-items", "改成 block 后用不上"],
      ["gap", "改成 block 后用不上"],
    ],
  ],
  [
    ".preset2 .pv-url",
    ".preset2 .pv-url",
    [
      ["color", "沿用 .pv-url 本来那一条（--muted）"],
      ["overflow", ELLIPSIS_ON_THE_LINE_ITSELF],
      ["white-space", ELLIPSIS_ON_THE_LINE_ITSELF],
      ["text-overflow", ELLIPSIS_ON_THE_LINE_ITSELF],
      ["max-width", ELLIPSIS_ON_THE_LINE_ITSELF],
    ],
  ],
  [".modal-form", ".modal-form", []],
  [".mfield", ".mfield", []],
  [".mfield label", ".mfield label", []],
  [
    ".mfield input",
    ".mfield input",
    [
      [
        "flex",
        "输入框下面还要放说明和报错，所以外面多包了一层竖排的 .mfield-body；flex: 1 1 0 挪到横排的那几处（.key-wrap input / .inline-row input）",
      ],
    ],
  ],
  [".key-wrap", ".key-wrap", [["flex", "已经是竖排容器里独占一行的一块，不用再伸缩"]]],
  [".key-prefix", ".key-prefix", []],
  [".key-wrap input", ".key-wrap .key-prefix + input", []],
  [".modal-actions", ".modal-actions", []],

  // ── 页面缓存 / 软件更新 ──
  [".cache-row", ".cache-row", []],
  [".cache-info", ".cache-info", []],
  [".cache-line", ".cache-line", []],
  [".cache-line .mono", ".cache-line .mono", []],
  [".cache-actions", ".cache-actions", []],
  [".cache-meta", ".cache-meta", []],

  // ── 进度条（全站基础件，在 style.css） ──
  [".progress", ".progress", []],
  [".progress-fill", ".progress-fill", []],
];

/** 进度条在 style.css，其余都在 settings.css。 */
const SHARED_BASES = new Set([".progress", ".progress-fill"]);

describe("设置页样式对着原型核（prototype/shared.css「设置页」一段）", () => {
  it.each(MAPPED)(
    "原型 %s 的每条声明真软件里都有、值一样",
    (prototypeSelector, appSelector, deviations) => {
      const expected = prototype.get(prototypeSelector);
      expect(expected, `原型里找不到规则 ${prototypeSelector}`).toBeDefined();
      const ours = (SHARED_BASES.has(appSelector) ? global : app).get(appSelector);
      expect(ours, `真软件里找不到规则 ${appSelector}`).toBeDefined();

      const deviated = new Map<string, string>();
      for (const [property, reason] of deviations) {
        // 列进来的差异必须真实存在：原型里得有这个属性，理由不能是空的，两边还得真的不一样。
        expect(expected!.has(property), `原型 ${prototypeSelector} 里没有 ${property}`).toBe(true);
        expect(reason.length, `${prototypeSelector} ${property} 没写理由`).toBeGreaterThan(0);
        expect(
          ours!.get(property),
          `${prototypeSelector} ${property} 两边其实一样，从差异表里删掉`,
        ).not.toBe(expected!.get(property));
        deviated.set(property, reason);
      }

      const missing = [...expected!]
        .filter(([property]) => !deviated.has(property))
        .filter(([property, value]) => ours!.get(property) !== value)
        .map(
          ([property, value]) =>
            `${property}: ${value}（真软件里是 ${ours!.get(property) ?? "没有"}）`,
        );
      expect(missing).toEqual([]);
    },
  );

  it("原型「设置页」一段里的规则都在核对表里（新抄了一条就补进来）", () => {
    const listed = new Set(MAPPED.map(([prototypeSelector]) => prototypeSelector));
    const section = readFileSync(resolve(process.cwd(), "prototype/shared.css"), "utf8");
    const start = section.indexOf("/* ── 设置页（页面 5）");
    const end = section.indexOf("/* ── 对话框", start);
    expect(start).toBeGreaterThan(0);
    const selectors = [...parseRules(section.slice(start, end)).rules.keys()];
    expect(selectors.filter((selector) => !listed.has(selector))).toEqual([]);
  });

  it("任务书点名的几个尺寸原样落地：弹窗 640、预设框 190、窄窗不出血、标签栏 110、四列 150 / 1fr / 150 / auto", () => {
    expect(app.get(".modal-dialog")?.get("width")).toBe("640px");
    expect(app.get(".modal-dialog")?.get("max-width")).toBe("calc(100vw - 48px)");
    expect(app.get(".preset-scroll")?.get("max-height")).toBe("190px");
    expect(app.get(".preset-scroll")?.get("overflow-y")).toBe("auto");
    expect(app.get(".preset-grid2")?.get("grid-template-columns")).toBe("repeat(2, 1fr)");
    expect(app.get(".mfield label")?.get("width")).toBe("110px");
    expect(app.get(".provider-row")?.get("grid-template-columns")).toBe(
      "150px minmax(0, 1fr) 150px auto",
    );
  });

  it("弹窗比窗口高时在弹窗里滚，不伸出窗口（窗口最矮 600）", () => {
    expect(app.get(".modal-dialog")?.get("max-height")).toBe("calc(100vh - 48px)");
    expect(app.get(".modal-dialog")?.get("overflow-y")).toBe("auto");
  });

  it("「获取」拉到的模型列表：行不收缩、多了自己滚；字段标签贴顶、与输入框对齐（P5B1/A1，owner 反馈 9）", () => {
    const options = app.get(".model-options");
    const option = app.get(".model-option");
    // 列表是限高的纵向 flex，行带 overflow: hidden（弹性项的自动最小尺寸是 0）：行不写不收缩，
    // 模型超过 5 个时负的剩余空间摊到每一行，行被压到 10px、字只剩一条边，列表反而不出滚动条。
    expect(options?.get("display")).toBe("flex");
    expect(options?.get("flex-direction")).toBe("column");
    expect(options?.get("max-height")).toBe("132px");
    expect(options?.get("overflow-y")).toBe("auto");
    expect(option?.get("overflow")).toBe("hidden");
    expect(option?.get("flex")).toBe("none");
    // 标签贴着字段主体的顶上对齐（不再相对整个主体居中）：主体里有模型列表时，标签不落到列表旁边。
    expect(app.get(".mfield label")?.get("align-self")).toBe("flex-start");
    expect(app.get(".mfield label")?.get("padding-top")).toBe("7.5px");
  });

  it("原型没有、真软件要用的几处都在：窄版排版、失败原因、设为当前、Key 前缀格、删除", () => {
    for (const selector of [
      // 中间区不到 800px（窗口窄、或左右两栏都开着）时一行一家改成竖排
      "@container settings (max-width: 799px) .provider-row",
      "@container settings (max-width: 799px) .pv-test",
      // 说明文字那一行不到 520px 时按钮换到下一行
      "@container settings (max-width: 519px) .cache-row",
      ".pv-detail",
      ".pv-result.is-failed",
      ".tag-button",
      ".tag-muted",
      ".key-prefix",
      ".mfield-body",
      ".modal-delete",
      ".error-text",
    ]) {
      expect(app.has(selector), `settings.css 里找不到 ${selector}`).toBe(true);
    }
    // 窄版：名称 / 地址与模型 / Key 竖着排在左列，按钮和结果在右列。
    expect(
      app.get("@container settings (max-width: 799px) .provider-row")?.get("grid-template-areas"),
    ).toBe('"name test" "url test" "key test"');
    // 窄版排版靠中间区的实际宽度切换。
    expect(app.get(".set-scroll")?.get("container")).toBe("settings / inline-size");
  });

  it("Key 输入框是打码的：type=password，不给浏览器自动填充", () => {
    const panel = readFileSync(
      resolve(process.cwd(), "src/components/settings/ProviderSettingsPanel.vue"),
      "utf8",
    );
    const keyInput = panel.match(
      /<input(?:(?!>)[\s\S])*data-testid="provider-api-key"(?:(?!>)[\s\S])*>/u,
    )?.[0];
    expect(keyInput, "找不到 Key 输入框").toBeDefined();
    expect(keyInput).toContain('type="password"');
    expect(keyInput).toContain('autocomplete="off"');
  });
});
