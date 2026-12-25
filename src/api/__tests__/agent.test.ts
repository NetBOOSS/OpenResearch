import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, AgentBackendStatus, ClaudeCliStatus, TurnOutcome } from "../agent";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  // 只保留测试关心的形状：一个带 onmessage 的通道对象。
  Channel: class {
    onmessage: ((message: AgentEvent) => void) | undefined;
  },
}));

/** 最近一次调用里传给 Rust 的 Channel */
function lastChannel(): { onmessage?: (message: AgentEvent) => void } {
  const call = mocks.invoke.mock.calls[mocks.invoke.mock.calls.length - 1];
  const args = call?.[1] as Record<string, unknown>;
  return args.onEvent as { onmessage?: (message: AgentEvent) => void };
}

const answer: TurnOutcome = {
  stop: "stop",
  content: "完整回答",
  reasoning: "思考",
  model: "m",
  backend: "pi",
  degraded: false,
  usage: { input: 10, output: 2 },
  error: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.invoke.mockResolvedValue(answer);
});

describe("agent API：发一轮", () => {
  it("调 agent_send，输入按 Rust 端参数名传过去，事件经 Channel（onEvent）送回", async () => {
    const api = await import("../agent");
    const onEvent = vi.fn();
    const pending = api.agentSend(
      {
        sessionId: 3,
        userContent: "这段什么意思",
        pageNumber: 3,
        pageText: "页文本",
        fullText: null,
        quickAnswer: false,
        backend: "auto",
      },
      onEvent,
    );

    expect(mocks.invoke.mock.calls[0]?.[0]).toBe("agent_send");
    const args = mocks.invoke.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(args).toMatchObject({
      sessionId: 3,
      userContent: "这段什么意思",
      pageNumber: 3,
      pageText: "页文本",
      fullText: null,
      quickAnswer: false,
      backend: "auto",
    });
    expect(args.onEvent).toHaveProperty("onmessage", expect.any(Function));

    // 每一条事件原样交给回调（归一化是 Rust 端的事，这里不再加工）。
    const events: AgentEvent[] = [
      { type: "started", backend: "pi", sessionRef: "3", model: "m" },
      { type: "status", status: "compacting" },
      { type: "reasoningDelta", content: "先想" },
      { type: "textDelta", content: "回答" },
      { type: "status", status: "degraded", reason: "网络错误" },
      { type: "done", stop: "stop" },
    ];
    for (const event of events) {
      lastChannel().onmessage?.(event);
    }
    expect(onEvent.mock.calls.map((call) => call[0])).toEqual(events);

    await expect(pending).resolves.toEqual(answer);
  });

  it("选了直连模型时 backend=direct；「补充全文」「快速回答」原样传", async () => {
    const api = await import("../agent");
    await api.agentSend(
      {
        sessionId: 3,
        userContent: "问",
        pageNumber: 1,
        pageText: "",
        fullText: "全文",
        quickAnswer: true,
        backend: "direct",
      },
      vi.fn(),
    );
    const args = mocks.invoke.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(args.backend).toBe("direct");
    expect(args.fullText).toBe("全文");
    expect(args.quickAnswer).toBe(true);
  });

  it("命令失败时原样 reject（错误对象由上层转成给用户看的文字）", async () => {
    const api = await import("../agent");
    const error = { kind: "network", message: "连接被拒绝。" };
    mocks.invoke.mockRejectedValue(error);
    await expect(
      api.agentSend(
        {
          sessionId: 3,
          userContent: "问",
          pageNumber: 1,
          pageText: "",
          fullText: null,
          quickAnswer: false,
          backend: "auto",
        },
        vi.fn(),
      ),
    ).rejects.toEqual(error);
  });
});

describe("agent API：停止与状态", () => {
  it("agent_cancel 调取消命令，返回有没有轮在跑", async () => {
    const api = await import("../agent");
    mocks.invoke.mockResolvedValue(true);
    await expect(api.agentCancel()).resolves.toEqual(true as never);
    expect(mocks.invoke).toHaveBeenLastCalledWith("agent_cancel");

    mocks.invoke.mockResolvedValue(false);
    await expect(api.agentCancel()).resolves.toBe(false);
  });

  it("agent_backend_status 返回科研助手的状态", async () => {
    const api = await import("../agent");
    const status: AgentBackendStatus = {
      state: "restarting",
      failures: 1,
      pid: null,
      logPath: "/logs/sidecar.log",
      claude: {
        state: "stopped",
        path: "/tools/claude",
        source: "fixed",
        version: "2.1.351 (Claude Code)",
        pid: null,
        detail: null,
      },
    };
    mocks.invoke.mockResolvedValue(status);
    await expect(api.agentBackendStatus()).resolves.toEqual(status as never);
    expect(mocks.invoke).toHaveBeenLastCalledWith("agent_backend_status");
  });
});

describe("agent API：Claude CLI（二期 C5）", () => {
  const cli: ClaudeCliStatus = {
    state: "stopped",
    path: "/tools/claude",
    source: "shell",
    version: "2.1.351 (Claude Code)",
    pid: null,
    detail: null,
  };

  it("手填的路径存在 claude_cli_path 这个设置项里；没设过读出来是空串", async () => {
    const api = await import("../agent");

    mocks.invoke.mockResolvedValue("/opt/claude");
    await expect(api.getClaudeCliPath()).resolves.toBe("/opt/claude");
    expect(mocks.invoke).toHaveBeenLastCalledWith("get_setting", { key: "claude_cli_path" });

    mocks.invoke.mockResolvedValue(null);
    await expect(api.getClaudeCliPath()).resolves.toBe("");

    await api.setClaudeCliPath("/opt/claude");
    expect(mocks.invoke).toHaveBeenLastCalledWith("set_setting", {
      key: "claude_cli_path",
      value: "/opt/claude",
    });
  });

  it("重新探测调 claude_cli_redetect，返回 CLI 的状态", async () => {
    const api = await import("../agent");
    mocks.invoke.mockResolvedValue(cli);

    await expect(api.claudeCliRedetect()).resolves.toEqual(cli as never);
    expect(mocks.invoke).toHaveBeenLastCalledWith("claude_cli_redetect");
  });
});
