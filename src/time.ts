/**
 * 展示层时间格式化（存储不动）。
 *
 * 库里所有时间戳（papers / notes / chat_messages 的 created_at）都是 SQLite
 * `datetime('now')` 写的 UTC，形如 "2026-12-24 12:00:00"。直接把字符串显示出来
 * 就是 UTC 时间；这里把它转成本地时区再显示，存储与排序（字符串序 = UTC 时间序，
 * 与时间先后一致）都不受影响。
 */

/** 两位补零（时、分、秒、月、日都是两位）。 */
function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * 把库里的 UTC 时间戳字符串转成本地时间的 "YYYY-MM-DD HH:MM:SS"。
 * 解析不了（空串、脏数据）就原样返回：宁可显示原始值也不显示 Invalid Date。
 */
export function formatStoredTimeAsLocal(stored: string): string {
  const trimmed = stored.trim();
  if (trimmed === "") {
    return stored;
  }
  // SQLite 的 "YYYY-MM-DD HH:MM:SS" 换成 ISO 的 "T" 分隔并标上 Z，才是明确的 UTC。
  const millis = Date.parse(`${trimmed.replace(" ", "T")}Z`);
  if (Number.isNaN(millis)) {
    return stored;
  }
  const local = new Date(millis);
  return (
    `${local.getFullYear()}-${pad2(local.getMonth() + 1)}-${pad2(local.getDate())}` +
    ` ${pad2(local.getHours())}:${pad2(local.getMinutes())}:${pad2(local.getSeconds())}`
  );
}
