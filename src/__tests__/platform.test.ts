import { describe, expect, it } from "vitest";
import { fileManagerName, frontendPlatform } from "../platform";

describe("前端平台文案", () => {
  it("Windows、macOS 和其他平台各用对应文件管理器名称", () => {
    expect(frontendPlatform("Win32")).toBe("windows");
    expect(fileManagerName("Win32")).toBe("文件资源管理器");
    expect(frontendPlatform("MacIntel")).toBe("macos");
    expect(fileManagerName("MacIntel")).toBe("Finder");
    expect(frontendPlatform("Linux x86_64")).toBe("other");
    expect(fileManagerName("Linux x86_64")).toBe("系统文件管理器");
  });
});
