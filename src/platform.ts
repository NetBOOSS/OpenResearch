/** 前端运行平台（只影响文案和平台专属行为，不参与协议）。 */
export type FrontendPlatform = "windows" | "macos" | "other";

export function frontendPlatform(platform = navigator.platform): FrontendPlatform {
  const value = platform.toLowerCase();
  if (value.includes("win")) {
    return "windows";
  }
  if (value.includes("mac")) {
    return "macos";
  }
  return "other";
}

/** 文件管理器的用户可见名称。 */
export function fileManagerName(platform = navigator.platform): string {
  switch (frontendPlatform(platform)) {
    case "windows":
      return "文件资源管理器";
    case "macos":
      return "Finder";
    default:
      return "系统文件管理器";
  }
}
