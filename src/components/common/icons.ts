/**
 * 线性描边图标库（三期 R4/T1）：路径全部照抄原型（prototype/*.html 的 <symbol>），
 * 视觉合同以原型为准，不要自创形状。渲染见 AppIcon.vue；描边样式在 style.css
 * （svg.od-icon 规则：1.5px currentColor）。
 *
 * 例外五个：权限档的四个（hand / pencil-square / shield-check / shield-alert，照 owner 给的参考图）
 * 加「放大」的 expand（R6-A/E1）。原型里没有它们。
 */

export type IconName = keyof typeof ICONS;

export const ICONS = {
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M10.4 3.5h3.2l.5 2.2 1.9.8 1.9-1.1 2.3 2.3-1.1 1.9.8 1.9 2.2.5v3.2l-2.2.5-.8 1.9 1.1 1.9-2.3 2.3-1.9-1.1-1.9.8-.5 2.2h-3.2l-.5-2.2-1.9-.8-1.9 1.1-2.3-2.3 1.1-1.9-.8-1.9-2.2-.5v-3.2l2.2-.5.8-1.9-1.1-1.9 2.3-2.3 1.9 1.1 1.9-.8.5-2.2Z"/>',
  "chevron-left": '<path d="M14 6l-6 6 6 6"/>',
  "chevron-right": '<path d="M10 6l6 6-6 6"/>',
  "chevron-down": '<path d="M6 9l6 6 6-6"/>',
  "chevrons-right": '<path d="M13 7l5 5-5 5"/><path d="M6 7l5 5-5 5"/>',
  "chevrons-left": '<path d="M11 7l-5 5 5 5"/><path d="M18 7l-5 5 5 5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="M15.5 15.5L20 20"/>',
  trash: '<path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6"/>',
  pencil: '<path d="M17 3l4 4L8 20l-5 1 1-5L17 3Z"/>',
  copy: '<rect x="9" y="9" width="11" height="11"/><path d="M5 15V4h11"/>',
  drop: '<path d="M12 3s6 6.5 6 11a6 6 0 1 1-12 0c0-4.5 6-11 6-11Z"/>',
  spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z"/>',
  note: '<path d="M5 4h14v16H5V4Z"/><path d="M8 9h8M8 13h5"/>',
  file: '<path d="M6 3h8l4 4v14H6V3Z"/><path d="M14 3v4h4M9 12h6M9 16h6"/>',
  chat: '<path d="M4 5h16v11H9l-5 4V5Z"/><path d="M8 9h8M8 12h5"/>',
  db: '<ellipse cx="12" cy="5" rx="7" ry="2.5"/><path d="M5 5v14c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V5"/><path d="M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/>',
  globe:
    '<circle cx="12" cy="12" r="8"/><path d="M4 12h16"/><path d="M12 4c2.6 2.4 2.6 13.6 0 16M12 4c-2.6 2.4-2.6 13.6 0 16"/>',
  send: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M20 12.5A8 8 0 1 1 11.5 4a6.5 6.5 0 0 0 8.5 8.5Z"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>',
  dots: '<circle cx="12" cy="5" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="19" r="1.5" fill="currentColor" stroke="none"/>',
  shield: '<path d="M12 3l7 3v5c0 4.6-3 7.6-7 9-4-1.4-7-4.4-7-9V6l7-3Z"/>',
  hand: '<path d="M18 11V6a2 2 0 0 0-4 0"/><path d="M14 10V4a2 2 0 0 0-4 0v2"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>',
  "pencil-square":
    '<path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6"/><path d="M17.5 3.5a2.1 2.1 0 0 1 3 3L11 16l-4 1 1-4 9.5-9.5Z"/>',
  "shield-check":
    '<path d="M12 3l7 3v5c0 4.6-3 7.6-7 9-4-1.4-7-4.4-7-9V6l7-3Z"/><path d="M8.8 12.2l2.3 2.3 4.2-4.4"/>',
  "shield-alert":
    '<path d="M12 3l7 3v5c0 4.6-3 7.6-7 9-4-1.4-7-4.4-7-9V6l7-3Z"/><path d="M12 8v4.5"/><path d="M12 15.8h.01"/>',
  pause: '<path d="M9 6v12M15 6v12"/>',
  play: '<path d="M8 6l10 6-10 6V6Z"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 4v4h-4"/>',
  crosshair: '<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>',
  expand: '<path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>',
  brain:
    '<path d="M12 4c-1.4 0-2.6.7-3.3 1.8C7.2 6 6.1 7.2 6.1 8.7c0 .5.1 1 .3 1.4-.9.6-1.4 1.5-1.4 2.6 0 1 .5 2 1.4 2.6-.2.4-.3.9-.3 1.4 0 1.8 1.5 3.3 3.4 3.3.9 0 1.8-.4 2.5-1V4Z"/><path d="M12 4c1.4 0 2.6.7 3.3 1.8 1.5.2 2.6 1.4 2.6 2.9 0 .5-.1 1-.3 1.4.9.6 1.4 1.5 1.4 2.6 0 1-.5 2-1.4 2.6.2.4.3.9.3 1.4 0 1.8-1.5 3.3-3.4 3.3-.9 0-1.8-.4-2.5-1V4Z"/><path d="M9.2 8.2c-.7.3-1.2 1-1.2 1.8"/><path d="M14.8 8.2c.7.3 1.2 1 1.2 1.8"/><path d="M8.6 13.6c-.6.4-.9 1-.9 1.7"/><path d="M15.4 13.6c.6.4.9 1 .9 1.7"/>',
} as const;
