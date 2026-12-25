import { beforeEach, describe, expect, it } from "vitest";
import { formatStoredTimeAsLocal } from "../time";

// 固定时区让断言可复现：本地是 +08:00 的机器上跑别的时区也对。
process.env.TZ = "Asia/Shanghai";

describe("formatStoredTimeAsLocal", () => {
  beforeEach(() => {
    process.env.TZ = "Asia/Shanghai";
  });

  it("库里的 UTC 时间戳转成 +08:00 本地时间", () => {
    expect(formatStoredTimeAsLocal("2026-12-24 12:00:00")).toBe("2026-12-24 20:00:00");
  });

  it("跨日转换：UTC 傍晚在东八区已经是第二天", () => {
    expect(formatStoredTimeAsLocal("2026-12-24 18:30:05")).toBe("2026-12-25 02:30:05");
  });

  it("西半球时区也一样转（不是只加八小时）", () => {
    process.env.TZ = "America/New_York";
    expect(formatStoredTimeAsLocal("2026-12-24 12:00:00")).toBe("2026-12-24 07:00:00");
  });

  it("空串与解析不了的脏数据原样返回，不显示 Invalid Date", () => {
    expect(formatStoredTimeAsLocal("")).toBe("");
    expect(formatStoredTimeAsLocal("not a timestamp")).toBe("not a timestamp");
  });
});
