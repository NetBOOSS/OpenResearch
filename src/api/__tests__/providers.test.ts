import { describe, expect, it } from "vitest";
import {
  LLM_ERROR_LABELS,
  type LlmErrorKind,
  PROVIDER_PRESETS,
  type ProviderPresetType,
  type ProviderType,
  connectionTestText,
  describeLlmError,
  latencyText,
  maskKeyForDisplay,
  presetOf,
} from "../providers";

describe("错误与连接结果的文案", () => {
  it("错误类别共六种，中文名与 Rust 端 ErrorKind::label 逐项一致", () => {
    // 与 src-tauri/src/llm/error.rs 的 label() 保持同步；改一处就要改另一处。
    expect(LLM_ERROR_LABELS).toEqual({
      notConfigured: "未配置",
      network: "网络错误",
      auth: "鉴权失败",
      timeout: "请求超时",
      rateLimited: "请求受限",
      api: "接口错误",
    });
  });

  it("describeLlmError：错误对象变成「类别：原因」", () => {
    expect(
      describeLlmError({
        kind: "auth",
        message: "鉴权失败，API Key 无效。",
        status: 401,
      }),
    ).toBe("鉴权失败：鉴权失败，API Key 无效。");
    expect(describeLlmError({ kind: "timeout", message: "等待超时。", status: null })).toBe(
      "请求超时：等待超时。",
    );
  });

  it("describeLlmError：字符串原样返回，未知类别时不硬套标签", () => {
    expect(describeLlmError("使用中的配置不可删除，请先切换到其他配置")).toBe(
      "使用中的配置不可删除，请先切换到其他配置",
    );
    expect(describeLlmError({ message: "只有原因" })).toBe("只有原因");
    expect(describeLlmError({ kind: "_brand-new" as LlmErrorKind, message: "x" })).toBe("x");
  });

  it("describeLlmError：其它值不抛错", () => {
    expect(describeLlmError(undefined)).toBe("undefined");
    expect(describeLlmError(null)).toBe("null");
    expect(describeLlmError(new Error("boom"))).toBe("boom");
    expect(describeLlmError(42)).toBe("42");
    expect(describeLlmError({})).toBe("未知错误");
  });

  it("latencyText：整数毫秒，极快的请求显示「<1 ms」而不是「0 ms」", () => {
    expect(latencyText(0)).toBe("<1 ms");
    expect(latencyText(1)).toBe("1 ms");
    expect(latencyText(181)).toBe("181 ms");
    expect(latencyText(90_000)).toBe("90000 ms");
    expect(latencyText(-5)).toBe("耗时未知");
    expect(latencyText(Number.NaN)).toBe("耗时未知");
  });

  it("connectionTestText：成功显示模型与延迟，失败显示类别与原因", () => {
    expect(
      connectionTestText({ ok: true, model: "deepseek-chat", latencyMs: 123, error: null }),
    ).toBe("连接成功 · 模型 deepseek-chat · 123 ms");
    expect(
      connectionTestText({
        ok: false,
        model: null,
        latencyMs: 0,
        error: { kind: "network", message: "连接被拒绝。", status: null },
      }),
    ).toBe("连接失败 · 网络错误：连接被拒绝。");
    // 本地回显服务快到不足 1 毫秒（真实 IPC 冒烟里出现过）。
    expect(connectionTestText({ ok: true, model: "echo-model", latencyMs: 0, error: null })).toBe(
      "连接成功 · 模型 echo-model · <1 ms",
    );
    // 成功但没有模型名 / 失败但没有错误对象（理论上不会出现）也不能显示成 undefined。
    expect(connectionTestText({ ok: true, model: null, latencyMs: 1, error: null })).toContain(
      "（未知）",
    );
    expect(connectionTestText({ ok: false, model: null, latencyMs: 0, error: null })).toBe(
      "连接失败 · 未知错误",
    );
  });
});

describe("Key 打码", () => {
  it("只显示头尾各 4 位，中间固定四个星号", () => {
    expect(maskKeyForDisplay("")).toBe("");
    expect(maskKeyForDisplay("abc")).toBe("***");
    expect(maskKeyForDisplay("12345678")).toBe("********");
    expect(maskKeyForDisplay("123456789")).toBe("1234****6789");
    expect(maskKeyForDisplay("sk-example-not-a-real-key")).toBe("sk-e****-key");
  });

  it("不泄露长度：长短不同的 Key 打码后形态相同", () => {
    const short = maskKeyForDisplay("abcdefghijk");
    const long = maskKeyForDisplay("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(short).toMatch(/^[a-z0-9]{4}\*{4}[a-z0-9]{4}$/u);
    expect(long).toMatch(/^[a-z0-9]{4}\*{4}[a-z0-9]{4}$/u);
  });

  it("按字符而不是字节切，中文不出错", () => {
    expect(maskKeyForDisplay("密钥密钥密钥密钥值")).toBe("密钥密钥****钥密钥值");
  });
});

describe("服务商预设", () => {
  it("九个预设，类型互不重复；Ollama 不再是预设（R2/T2）", () => {
    const types = PROVIDER_PRESETS.map((p) => p.type);
    expect(new Set(types).size).toBe(types.length);
    expect(types).toEqual([
      "deepseek",
      "zhipu",
      "tokenplus",
      "moonshot",
      "qwen",
      "siliconflow",
      "openrouter",
      "splash",
      // 自定义排在最后：未知类型回落到它。
      "custom",
    ] as ProviderPresetType[]);
  });

  it("需要 Key 的七家云端与可留空的两家划分正确", () => {
    const keyRequired = PROVIDER_PRESETS.filter((p) => p.keyRequired).map((p) => p.type);
    expect(keyRequired).toEqual([
      "deepseek",
      "zhipu",
      "tokenplus",
      "moonshot",
      "qwen",
      "siliconflow",
      "openrouter",
    ]);
    for (const type of ["splash", "custom"] as const) {
      expect(presetOf(type).keyRequired).toBe(false);
      expect(presetOf(type).hint.length).toBeGreaterThan(0);
    }
  });

  it("七家云端预设都带默认模型：点一下预设后只填 Key 就能用", () => {
    // 2026-12-26 的口径：deepseek / zhipu / tokenplus 三家用真实 Key 实测过，
    // 其余四家对照各家文档的现役型号（在设置里都能改）。
    expect(Object.fromEntries(PROVIDER_PRESETS.map((p) => [p.type, p.defaultModel]))).toEqual({
      deepseek: "deepseek-chat",
      zhipu: "glm-4-flash",
      tokenplus: "deepseek/deepseek-v4-flash",
      moonshot: "kimi-k3.1-pro",
      qwen: "qwen-plus",
      siliconflow: "deepseek-ai/DeepSeek-V4-Flash",
      openrouter: "deepseek/deepseek-chat",
      // 本地引擎上有什么模型取决于用户加载了什么（连上后自动获取）；自定义不预设。
      splash: "",
      custom: "",
    });
  });

  it("Splash 预设的说明写明桌面应用与 CLI 的两种默认端口", () => {
    const splash = presetOf("splash");
    expect(splash.hint).toContain("18000");
    expect(splash.hint).toContain("8000");
    // 模型名取决于用户加载了什么，所以不给占位示例而是提示会自动获取。
    expect(splash.modelPlaceholder).toContain("自动获取");
  });

  it("老库里的 Ollama 配置仍有类型名可显示，按本地服务对待", () => {
    const ollama = presetOf("ollama");
    expect(ollama.label).toBe("Ollama");
    expect(ollama.keyRequired).toBe(false);
    expect(ollama.defaultModel).toBe("");
  });

  it("未知类型回落到自定义预设，不会崩溃", () => {
    expect(presetOf("no-such-type" as ProviderType).type).toBe("custom");
  });
});
