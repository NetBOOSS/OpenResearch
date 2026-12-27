/**
 * 用 pi-ai 接主应用传来的 OpenAI 兼容端点（model_providers 里的配置或 magpie 网关）。
 * 沿自阶段 A 的 scripts/spike-pi/lib/common.mjs（P2A 已验证）。
 */
import { createModels, createProvider } from "@earendil-works/pi-ai";
import * as openaiCompletions from "@earendil-works/pi-ai/api/openai-completions";

/** 这家服务商的模型会不会输出思考流（决定 pi 的 Model.reasoning 与增量事件形态）。 */
export function reasoningByType(providerType) {
  // splash 的 Qwen 思考模型会输出 reasoning_content（P2A 的 a/c1/d 实测）；
  // 云端兼容端点按「不输出」处理，出现了也只是没有思考增量，不会出错。
  return providerType === "splash";
}

/**
 * @param {{ baseUrl: string, apiKey?: string, model: string, contextWindow?: number, maxTokens?: number, providerType?: string }} provider
 * @returns {{ models: object, model: object }}
 */
export function openAICompatible(provider) {
  const apiKey = provider.apiKey || "not-needed";
  const model = {
    id: provider.model,
    name: provider.model,
    api: "openai-completions",
    provider: "app",
    baseUrl: provider.baseUrl,
    // 三期 R5-A/A3：声明这个模型收图片。pi-ai 发请求前按 `model.input` 过滤——不声明的话
    // user 消息里的图片块会被换成「(image omitted: model does not support images)」，
    // 请求根本到不了服务商那头（test/vision.test.mjs 是这条的现场）。配置里的模型是不是
    // 真的支持图片由服务商说了算：不支持时它会报错，主应用去掉图重问（agent/mod.rs）。
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: reasoningByType(provider.providerType),
    contextWindow: provider.contextWindow ?? 131072,
    maxTokens: provider.maxTokens ?? 8192,
  };
  const configured = createProvider({
    id: "app",
    name: "paper-reader",
    baseUrl: provider.baseUrl,
    auth: {
      apiKey: {
        name: "app key",
        resolve: async () => ({ auth: { apiKey, baseUrl: provider.baseUrl } }),
      },
    },
    models: [model],
    api: openaiCompletions,
  });
  const models = createModels();
  models.setProvider(configured);
  return { models, model };
}

/** pi-agent-core 的 Agent 要的 streamFn：转发给 Models.streamSimple。 */
export function streamFnOf(models) {
  return (model, context, options) => models.streamSimple(model, context, options);
}
