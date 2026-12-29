import { afterEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import type { ChatSession } from "../../../api/chat";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  renameChatSession: vi.fn(),
  deleteChatSession: vi.fn(),
  listChatMessages: vi.fn(),
}));

vi.mock("../../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/chat")>();
  return { ...actual, ...mocks };
});

vi.mock("../../../api/agent", () => ({
  agentCancel: vi.fn(),
}));

const session = (id: number, scope: ChatSession["scope"], title: string): ChatSession => ({
  id,
  paperId: null,
  kind: "workspace",
  title,
  backend: "auto",
  agentSessionId: "",
  scope,
  collectionId: null,
  createdAt: "2026-12-28 10:00:00",
  updatedAt: "2026-12-28 10:00:00",
});

describe("SessionHistoryList 的作用域徽标淡底色（v0.4 R1/T4，原型 s-doc / s-dir / s-app）", () => {
  it("文档绿、目录黄、软件中性：三档徽标各带各的 tint 类", async () => {
    mocks.listChatMessages.mockResolvedValue([]);
    const { default: SessionHistoryList } = await import("../SessionHistoryList.vue");
    const wrapper = mount(SessionHistoryList, {
      props: {
        sessions: [
          session(1, "document", "文档会话"),
          session(2, "directory", "目录会话"),
          session(3, "software", "软件会话"),
        ],
      },
    });
    await flushPromises();
    const tags = wrapper.findAll(".session-tag");
    expect(tags).toHaveLength(3);
    expect(tags[0]?.classes()).toContain("tint-doc");
    expect(tags[1]?.classes()).toContain("tint-dir");
    expect(tags[2]?.classes()).toContain("tint-app");
  });
});
