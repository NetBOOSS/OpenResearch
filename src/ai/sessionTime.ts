/**
 * 会话时间的人话（三期 R4/T4 的历史会话列表用）：今天给「HH:MM / 刚刚 / N 小时前」，
 * 昨天给「昨天」，再往前给「MM-DD」（跨年带年份）。库里的时间戳是 UTC，先转本地。
 */

import { formatStoredTimeAsLocal } from "../time";

function parseStored(stored: string): Date | null {
  const local = formatStoredTimeAsLocal(stored); // "YYYY-MM-DD HH:MM:SS"（本地时区）
  const parsed = new Date(local.replace(" ", "T"));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** 历史分组的标签依据：与今天差几天（0=今天，1=昨天，更大=更早）。 */
export function daysAgoOf(stored: string): number {
  const date = parseStored(stored);
  if (date === null) {
    return 999;
  }
  const today = startOfDay(new Date());
  return Math.round((today - startOfDay(date)) / 86_400_000);
}

/** 条目上的相对时间（今天显示时刻，昨天显示「昨天」，更早显示日期）。 */
export function relativeSessionTime(stored: string): string {
  const date = parseStored(stored);
  if (date === null) {
    return "";
  }
  const days = daysAgoOf(stored);
  if (days <= 0) {
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }
  if (days === 1) {
    return "昨天";
  }
  const sameYear = date.getFullYear() === new Date().getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return sameYear ? `${month}-${day}` : `${date.getFullYear()}-${month}-${day}`;
}
