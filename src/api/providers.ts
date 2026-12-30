/**
 * 模型服务商配置（T5.1）：对 Tauri 命令的薄封装（便于测试 mock）。
 *
 * 安全约定：前端永远拿不到完整 Key——列表/保存接口只返回打码串（头尾各 4 位）。
 * 完整 Key 只在「新建/更换」时由表单提交给 Rust，保存在本地 SQLite。
 */

import { invoke } from "@tauri-apps/api/core";

/**
 * 供应商类型。与 Rust 端 `provider::PROVIDER_TYPES`、表上的 CHECK 约束（迁移 0012）一一对应。
 * `ollama` 只为老库里已有的配置留着：R2/T2 起不再是预设。
 */
export type ProviderType =
  | "deepseek"
  | "zhipu"
  | "tokenplus"
  | "moonshot"
  | "qwen"
  | "siliconflow"
  | "openrouter"
  | "ollama"
  | "splash"
  | "custom";

/** 可以从设置页「添加」的类型（预设里的九种）。 */
export type ProviderPresetType = Exclude<ProviderType, "ollama">;

/** 配置（与 Rust 端 ModelProviderPublic 对应，字段 camelCase） */
export interface ModelProvider {
  id: number;
  name: string;
  providerType: ProviderType;
  baseUrl: string;
  /** 打码后的 Key（头尾各 4 位）；未设置为空串 */
  apiKeyMasked: string;
  /** 模型名；留空表示尚未选择（设为「当前使用」前必须补上） */
  model: string;
  /** 上下文窗口（token 数）；没填为 null（按缺省 131072） */
  contextWindow: number | null;
  /** 单次回答的最大输出（token 数）；没填为 null（按各家现状） */
  maxOutputTokens: number | null;
  isActive: boolean;
}

/** 保存表单（与 Rust 端 ProviderInput 对应） */
export interface ProviderInput {
  name: string;
  providerType: ProviderType;
  baseUrl: string;
  /** null = 编辑时保持原 Key；"" = 清空；其他 = 替换为新 Key */
  apiKey: string | null;
  model: string;
  /** 上下文窗口（token 数）；null = 不设，按缺省 */
  contextWindow: number | null;
  /** 单次回答的最大输出（token 数）；null = 不设，按各家现状 */
  maxOutputTokens: number | null;
}

/**
 * 预设的界面元信息（默认 BaseURL 由 Rust 端提供，见 defaultProviderBaseUrl）。
 * `Type` 是这一项的类型：预设表里是九种可添加的类型，老配置那条可以是任意类型。
 */
export interface ProviderPreset<Type extends ProviderType = ProviderType> {
  type: Type;
  label: string;
  /** 一句话说明 */
  hint: string;
  /** 常规用法下是否需要 Key（只影响提示，不强制校验） */
  keyRequired: boolean;
  /** 模型名输入框的占位示例 */
  modelPlaceholder: string;
  /**
   * 点预设时预填的默认模型（空串 = 不预填）。只是个起点，在设置里随时能改。
   * 云端几家的取值口径（2026-12-26）：deepseek、zhipu、tokenplus 用真实 Key 实测过；
   * moonshot、qwen、siliconflow、openrouter 对照各家文档与公开模型列表里的现役型号。
   */
  defaultModel: string;
}

/**
 * 设置页「添加供应商」里的九个预设（R2/T2，owner 意见 7）。`custom` 必须排在最后：
 * `presetOf` 找不到类型时回落到它。
 */
export const PROVIDER_PRESETS: readonly ProviderPreset<ProviderPresetType>[] = [
  {
    type: "deepseek",
    label: "DeepSeek",
    hint: "云端 API，需要 API Key",
    keyRequired: true,
    modelPlaceholder: "deepseek-chat",
    defaultModel: "deepseek-chat",
  },
  {
    type: "zhipu",
    label: "智谱",
    hint: "云端 API，需要 API Key",
    keyRequired: true,
    modelPlaceholder: "glm-4-flash",
    defaultModel: "glm-4-flash",
  },
  {
    type: "tokenplus",
    label: "TokenPlus",
    hint: "云端 API，需要 API Key",
    keyRequired: true,
    modelPlaceholder: "填 TokenPlus 控制台里的模型名",
    defaultModel: "deepseek/deepseek-v4-flash",
  },
  {
    type: "moonshot",
    label: "Moonshot / Kimi",
    hint: "云端 API，需要 API Key。K3 系列始终思考，翻译时按最低推理强度调用",
    keyRequired: true,
    modelPlaceholder: "kimi-k3.1-pro",
    defaultModel: "kimi-k3.1-pro",
  },
  {
    type: "qwen",
    label: "阿里通义",
    hint: "阿里云百炼的 OpenAI 兼容接口，需要 API Key",
    keyRequired: true,
    modelPlaceholder: "qwen-plus",
    defaultModel: "qwen-plus",
  },
  {
    type: "siliconflow",
    label: "SiliconFlow",
    hint: "云端 API，需要 API Key；模型名形如 deepseek-ai/DeepSeek-V4-Flash",
    keyRequired: true,
    modelPlaceholder: "deepseek-ai/DeepSeek-V4-Flash",
    defaultModel: "deepseek-ai/DeepSeek-V4-Flash",
  },
  {
    type: "openrouter",
    label: "OpenRouter",
    hint: "一个 Key 调多家模型的聚合接口；模型名形如 deepseek/deepseek-chat",
    keyRequired: true,
    modelPlaceholder: "deepseek/deepseek-chat",
    defaultModel: "deepseek/deepseek-chat",
  },
  {
    type: "splash",
    label: "Splash",
    hint: "本地推理引擎，默认无鉴权。桌面应用默认端口 18000，CLI（splash serve）默认 8000",
    keyRequired: false,
    modelPlaceholder: "连上后自动获取，也可手填",
    defaultModel: "",
  },
  {
    type: "custom",
    label: "自定义",
    hint: "任何 OpenAI 兼容服务：BaseURL / Key / 模型名全部手填",
    keyRequired: false,
    modelPlaceholder: "模型名",
    defaultModel: "",
  },
];

/** 不再能添加、但老库里可能还有的类型：只为把它们显示出来。 */
const LEGACY_PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    type: "ollama",
    label: "Ollama",
    hint: "本地服务，通常无需 Key。已不在预设里，已保存的配置照常可用",
    keyRequired: false,
    modelPlaceholder: "qwen3:8b",
    defaultModel: "",
  },
];

export function presetOf(type: ProviderType): ProviderPreset {
  return (
    PROVIDER_PRESETS.find((p) => p.type === type) ??
    LEGACY_PROVIDER_PRESETS.find((p) => p.type === type) ??
    PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1]!
  );
}

/**
 * 界面打码（与 Rust 端 mask_key 同规则）：只显示头尾各 4 位，中间固定 4 个星号，
 * 不泄露长度。不足 9 位时头尾会重叠，输出等长星号；空串原样返回。
 * 只用于用户正在输入的 Key 的「将保存为」预览——已保存的 Key 由后端打码后下发。
 */
export function maskKeyForDisplay(key: string): string {
  const chars = [...key];
  if (chars.length === 0) {
    return "";
  }
  if (chars.length < 9) {
    return "*".repeat(chars.length);
  }
  return `${chars.slice(0, 4).join("")}****${chars.slice(-4).join("")}`;
}

/** 配置列表（Key 已打码） */
export function listModelProviders(): Promise<ModelProvider[]> {
  return invoke<ModelProvider[]>("list_model_providers");
}

/**
 * 有没有「当前使用」的模型（v0.4.6/#8：整篇翻译前先看一眼，没配就直接提示去设置）。
 * 拿不到配置（开发服务器里没有 Tauri IPC）当作没配；启用中的配置模型名为空也不算。
 */
export async function hasActiveModelProvider(): Promise<boolean> {
  try {
    const providers = await listModelProviders();
    return providers.some((provider) => provider.isActive && provider.model.trim() !== "");
  } catch {
    return false;
  }
}

/** 新建（id=null）或更新配置，返回打码后的配置 */
export function saveModelProvider(id: number | null, input: ProviderInput): Promise<ModelProvider> {
  return invoke<ModelProvider>("save_model_provider", { id, input });
}

/** 设为「当前使用」（同一时间仅一份；科研助手、翻译、备用通道都用它） */
export function setActiveModelProvider(id: number): Promise<void> {
  return invoke("set_active_model_provider", { id });
}

/** 删除配置（使用中的配置后端会拒绝） */
export function deleteModelProvider(id: number): Promise<void> {
  return invoke("delete_model_provider", { id });
}

/** 预设类型的默认 BaseURL（单一事实源在 Rust 端） */
export function defaultProviderBaseUrl(providerType: ProviderType): Promise<string> {
  return invoke<string>("default_provider_base_url", { providerType });
}

/** 模型调用错误的类别（与 Rust 端 ErrorKind 对应） */
export type LlmErrorKind = "notConfigured" | "network" | "auth" | "timeout" | "rateLimited" | "api";

/** 与 Rust 端 LlmError 对应：message 是给用户看的完整句子 */
export interface LlmError {
  kind: LlmErrorKind;
  message: string;
  status: number | null;
}

/** 类别的中文名（与 Rust 端 ErrorKind::label 一致） */
export const LLM_ERROR_LABELS: Record<LlmErrorKind, string> = {
  notConfigured: "未配置",
  network: "网络错误",
  auth: "鉴权失败",
  timeout: "请求超时",
  rateLimited: "请求受限",
  api: "接口错误",
};

/** 连接测试结果（与 Rust 端 ConnectionTestResult 对应） */
export interface ConnectionTestResult {
  ok: boolean;
  /** 实际测试的模型；模型名留空时是服务端自动选取的那个 */
  model: string | null;
  latencyMs: number;
  /** 失败原因；成功时为 null。命令本身不会 reject */
  error: LlmError | null;
}

/**
 * 测试连接：用表单里的值发一个最小请求。
 * apiKey 为 null 时沿用 providerId 那份已保存配置的 Key（编辑时前端拿不到完整 Key）。
 */
export function testProviderConnection(
  input: ProviderInput,
  providerId: number | null,
): Promise<ConnectionTestResult> {
  return invoke<ConnectionTestResult>("test_model_provider_connection", {
    input,
    providerId,
  });
}

/** 拉取 BaseURL 上的模型名列表（`GET /models`）；apiKey 为 null 时沿用已保存配置的 Key */
export function listRemoteModels(
  baseUrl: string,
  apiKey: string | null,
  providerId: number | null,
): Promise<string[]> {
  return invoke<string[]>("list_models", { baseUrl, apiKey, providerId });
}

/**
 * 把后端的错误对象（或字符串）变成一行可读文字：「类别：原因」。
 * 测试连接的失败原因、命令 reject 的值都走这里。
 */
export function describeLlmError(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  if (typeof error === "object" && error !== null) {
    const message = "message" in error ? String((error as { message?: unknown }).message) : "";
    // 什么说明都没有的对象（比如 {}）不能显示成 "[object Object]"。
    if (message === "" || message === "undefined" || message === "null") {
      return "未知错误";
    }
    const kind = "kind" in error ? (error as { kind?: LlmErrorKind }).kind : undefined;
    const label = kind ? LLM_ERROR_LABELS[kind] : undefined;
    return label ? `${label}：${message}` : message;
  }
  return String(error);
}

/**
 * 延迟文案。后端给的是整数毫秒：本地服务常常快到不足 1 毫秒，
 * 这时显示「<1 ms」而不是让人以为没测到的「0 ms」。
 */
export function latencyText(latencyMs: number): string {
  if (!Number.isFinite(latencyMs) || latencyMs < 0) {
    return "耗时未知";
  }
  return latencyMs > 0 ? `${latencyMs} ms` : "<1 ms";
}

/** 连接测试结果的一行文案（成功：模型与延迟；失败：类别与原因）。 */
export function connectionTestText(result: ConnectionTestResult): string {
  if (result.ok) {
    return `连接成功 · 模型 ${result.model ?? "（未知）"} · ${latencyText(result.latencyMs)}`;
  }
  return `连接失败 · ${describeLlmError(result.error ?? "未知错误")}`;
}
