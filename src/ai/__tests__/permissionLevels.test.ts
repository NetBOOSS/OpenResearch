import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ICONS } from "../../components/common/icons";

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
}));

vi.mock("../../api/settings", () => ({
  getSetting: mocks.getSetting,
  setSetting: mocks.setSetting,
}));

/** permissionLevels 是模块级单例（默认档是响应式的）：每个用例前取一份干净的实例。 */
async function fresh() {
  vi.resetModules();
  return import("../permissionLevels");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSetting.mockResolvedValue(null);
  mocks.setSetting.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("会话权限档（三期 R5-A/A4，owner 验收意见 18）", () => {
  it("四档从严到宽；名字照 owner 的说法，图标都在图标库里；只有自动通过的两档有提示条文案", async () => {
    const levels = await fresh();
    expect(levels.PERMISSION_LEVELS).toStrictEqual([
      "ask",
      "accept_edits",
      "approve_for_me",
      "full_access",
    ]);
    expect(
      levels.PERMISSION_LEVELS.map((level) => levels.PERMISSION_LEVEL_INFO[level].label),
    ).toEqual(["请求批准", "接受编辑", "替我批准", "完全访问"]);
    for (const level of levels.PERMISSION_LEVELS) {
      const info = levels.PERMISSION_LEVEL_INFO[level];
      expect(ICONS).toHaveProperty(info.icon);
      expect(info.detail).not.toBe("");
      expect(info.banner === "").toBe(!levels.approvesAutomatically(level));
    }
    expect(levels.approvesAutomatically("ask")).toBe(false);
    expect(levels.approvesAutomatically("accept_edits")).toBe(false);
    expect(levels.approvesAutomatically("approve_for_me")).toBe(true);
    expect(levels.approvesAutomatically("full_access")).toBe(true);
  });

  it("parsePermissionLevel：四档认得出，别的（大小写不同、旧写法、空）都是 null", async () => {
    const { parsePermissionLevel } = await fresh();
    for (const raw of ["ask", "accept_edits", "approve_for_me", "full_access"]) {
      expect(parsePermissionLevel(raw)).toBe(raw);
    }
    for (const raw of ["ASK", "yolo", "auto", "", null, undefined]) {
      expect(parsePermissionLevel(raw)).toBeNull();
    }
  });

  it("启动时读默认档：设置没存、存了认不出的值、读不到库，都是「请求批准」", async () => {
    const levels = await fresh();
    expect(levels.permissionDefault.level).toBe("ask");

    await levels.refreshPermissionDefault();
    expect(mocks.getSetting).toHaveBeenCalledWith("agent_permission");
    expect(levels.permissionDefault.level).toBe("ask");

    levels.permissionDefault.level = "full_access";
    mocks.getSetting.mockResolvedValue("yolo");
    await levels.refreshPermissionDefault();
    expect(levels.permissionDefault.level).toBe("ask");

    mocks.getSetting.mockRejectedValue("没有 Tauri IPC");
    await levels.refreshPermissionDefault();
    expect(levels.permissionDefault.level).toBe("ask");
  });

  it("设置里存过哪一档就是哪一档", async () => {
    const levels = await fresh();
    for (const level of levels.PERMISSION_LEVELS) {
      mocks.getSetting.mockResolvedValue(level);
      await levels.refreshPermissionDefault();
      expect(levels.permissionDefault.level).toBe(level);
    }
  });

  it("设置页改默认档：界面立刻换，再写库；写库失败也不改回", async () => {
    const levels = await fresh();
    await levels.setPermissionDefault("approve_for_me");
    expect(levels.permissionDefault.level).toBe("approve_for_me");
    expect(mocks.setSetting).toHaveBeenCalledWith("agent_permission", "approve_for_me");

    mocks.setSetting.mockRejectedValue("数据库正忙");
    await levels.setPermissionDefault("full_access");
    expect(levels.permissionDefault.level).toBe("full_access");
    expect(mocks.setSetting).toHaveBeenLastCalledWith("agent_permission", "full_access");
  });
});

describe("与工具桥（Rust）对得上", () => {
  // vitest 里 import.meta.url 不是 file:：按仓库根目录读文件（与 textMarks.test.ts 同一做法）。
  const repoFile = (relative: string) => resolve(process.cwd(), relative);
  const chatSource = readFileSync(repoFile("src-tauri/src/chat/mod.rs"), "utf8");
  const bridgeSource = readFileSync(repoFile("src-tauri/src/bridge/tools.rs"), "utf8");

  it("存库的写法、设置表的键、菜单里的名字，前端与 Rust 是同一套", async () => {
    const levels = await fresh();
    expect(levels.PERMISSION_SETTING_KEY).toBe("agent_permission");
    expect(chatSource).toContain('pub const PERMISSION_SETTING_KEY: &str = "agent_permission";');
    for (const level of levels.PERMISSION_LEVELS) {
      expect(chatSource).toMatch(new RegExp(`PermissionLevel::\\w+ => "${level}",`));
      expect(chatSource).toMatch(
        new RegExp(`PermissionLevel::\\w+ => "${levels.PERMISSION_LEVEL_INFO[level].label}",`),
      );
    }
  });

  it("界面上每一档的说明与桥里的权限矩阵一致（矩阵改了、说明没跟，这里红）", async () => {
    const levels = await fresh();
    // 桥里「到哪一档才不用问」的那张表（needs_confirmation 的 auto_from）。
    const autoFrom = new Map<string, number>();
    for (const match of bridgeSource.matchAll(
      /^\s*(?:"([a-z_]+)"|EXTERNAL_SEARCH_GATE) => (\d+),$/gm,
    )) {
      autoFrom.set(match[1] ?? "external_search", Number(match[2]));
    }
    expect([...autoFrom.keys()].sort()).toStrictEqual(
      ["append_note", "ask_user", "external_search", "import_papers"].sort(),
    );

    /** 会在界面上被提到的三样（向读者提问哪一档都问，不在说明里逐条列）。 */
    const SHOWN: Array<[tool: string, word: string]> = [
      ["append_note", "存笔记"],
      ["import_papers", "入库"],
      ["external_search", "联网检索"],
    ];
    levels.PERMISSION_LEVELS.forEach((level, index) => {
      const detail = levels.PERMISSION_LEVEL_INFO[level].detail;
      // 说明按「；」分成几句；每一句里提到的几样，要么都不用问、要么都要先问。
      const clauses = detail.split("；");
      const mentioned: string[] = [];
      for (const clause of clauses) {
        const tools = SHOWN.filter(([, word]) => clause.includes(word)).map(([tool]) => tool);
        if (tools.length === 0) {
          continue;
        }
        mentioned.push(...tools);
        const auto = tools.map((tool) => index + 1 >= (autoFrom.get(tool) ?? 1));
        expect(new Set(auto).size, `${level}：「${clause}」把不用问的和要先问的写在了一句里`).toBe(
          1,
        );
        expect(clause, `${level}：「${clause}」与桥里的矩阵对不上`).toContain(
          auto[0] ? "不用确认" : "先问你",
        );
      }
      // 三样都要说到，各说一次。
      expect([...mentioned].sort()).toStrictEqual(SHOWN.map(([tool]) => tool).sort());
    });
  });
});
