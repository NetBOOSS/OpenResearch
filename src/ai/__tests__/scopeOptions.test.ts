import { beforeEach, describe, expect, it } from "vitest";
import type { ChatSession } from "../../api/chat";
import { chat } from "../store";
import { useScopeOptions } from "../scopeOptions";

function session(overrides: Partial<ChatSession>): ChatSession {
  return {
    id: 1,
    paperId: null,
    kind: "workspace",
    title: "会话",
    backend: "auto",
    agentSessionId: "",
    scope: "software",
    collectionId: null,
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

beforeEach(() => {
  chat.paperId = null;
  chat.collectionId = null;
  chat.session = null;
  chat.scopeChoice = "software";
});

describe("useScopeOptions：v0.4.7 阅读模式只留文档级与软件级", () => {
  it("开着文献：只有文档级与软件级两项，目录级整个去掉；没有会话时默认文档级", () => {
    chat.paperId = 7;
    chat.session = null;
    chat.scopeChoice = "document";

    const { options, current } = useScopeOptions();

    expect(options.value.map((option) => option.scope)).toEqual(["document", "software"]);
    expect(options.value.some((option) => option.scope === "directory")).toBe(false);
    expect(current.value).toBe("document");
  });

  it("开着文献、正在看软件级会话：芯片如实显示软件级", () => {
    chat.paperId = 7;
    chat.session = session({ scope: "software" });
    chat.scopeChoice = "document";

    const { options, current } = useScopeOptions();

    expect(options.value.map((option) => option.scope)).toEqual(["document", "software"]);
    expect(current.value).toBe("software");
  });

  it("没开文献：只有软件级一项（首页的目录级会话是流程态，另算）", () => {
    chat.paperId = null;
    chat.session = null;
    chat.scopeChoice = "software";

    const { options, current } = useScopeOptions();

    expect(options.value.map((option) => option.scope)).toEqual(["software"]);
    expect(current.value).toBe("software");
  });

  it("没开文献、正在看首页建的目录级会话：如实显示「目录级 · 本目录」", () => {
    chat.paperId = null;
    chat.session = session({ scope: "directory", collectionId: 5 });
    chat.scopeChoice = "software";

    const { options, current } = useScopeOptions();

    expect(options.value.map((option) => option.scope)).toEqual(["directory"]);
    expect(options.value[0]?.name).toBe("目录级 · 本目录");
    expect(current.value).toBe("directory");
  });
});
