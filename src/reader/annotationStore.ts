/**
 * 页内原位备注的跨组件状态（T7.1 / T7.2）：按文献缓存，插入 / 编辑 / 拖动 / 删除都先落到
 * 后端（SQLite），成功后才改本地缓存；失败的请求置 error，不动缓存。
 *
 * PdfReader（页面上的备注框）和备注侧栏都从这里读写。
 */
import { reactive } from "vue";
import {
  type NoteRecord,
  type NoteSide,
  type NoteUpdateInput,
  createNote,
  deleteNote,
  listNotes,
  updateNote,
} from "../api/annotations";
import { HIGHLIGHT_COLORS } from "../api/highlights";

/**
 * R4 之前建的备注带的四种颜色（与 Rust 端 note::PALETTE 一致）。三期 R4/T5 起备注输入
 * 浮层没有色板，新备注都是无色；这四色只用来把旧备注画成对应颜色的图钉。
 */
export const NOTE_PALETTE = ["#ffd54a", "#a5d6a7", "#90caf9", "#f8bbd0"] as const;

/** 无色（与 Rust 端 note::NO_COLOR 一致）：新备注的默认值。 */
export const NO_NOTE_COLOR = "";

/** 旧备注的颜色 → 图钉的底色类（原型的 .note-pin.hl-*）；无色 / 不认识的返回空串。 */
export function noteColorClass(color: string): string {
  const index = (NOTE_PALETTE as readonly string[]).indexOf(color);
  return index === -1 ? "" : `hl-${HIGHLIGHT_COLORS[index]}`;
}

/**
 * v0.4.3/B 的预设色板：备注输入浮层里的六个色块（与 Rust 端 note::PRESETS 一致）。
 * 实色浅底，深浅主题下图标都配固定的深墨色（--note-ink）；取值与旧四色、与底色
 * （正文高亮，另一套功能）都不重合——备注与底色分家，别互相带色。
 */
export const NOTE_PRESETS = [
  { value: "#ffd66e", label: "黄", className: "nc-yellow" },
  { value: "#ffab76", label: "橙", className: "nc-orange" },
  { value: "#93d982", label: "绿", className: "nc-green" },
  { value: "#6fd3c2", label: "青", className: "nc-teal" },
  { value: "#8cb8f2", label: "蓝", className: "nc-blue" },
  { value: "#c7a6f2", label: "紫", className: "nc-purple" },
] as const;

/**
 * 备注标记（图钉 / 角标 / 列表圆点）怎么着色：v0.4.3 的预设色给 `has-color` 类，
 * 色值由调用方内联画上去；旧四色沿用 hl-* 类（旧渲染不变）；无色 / 不认识的返回空类。
 */
export function noteMarker(color: string): { class: string; style?: { background: string } } {
  const preset = (NOTE_PRESETS as ReadonlyArray<{ value: string; className: string }>).find(
    (item) => item.value === color,
  );
  if (preset) {
    return { class: "has-color", style: { background: preset.value } };
  }
  return { class: noteColorClass(color) };
}

export const noteStore = reactive({
  /** 按文献缓存的备注列表（后端已按页、创建顺序排好） */
  byPaper: {} as Record<number, NoteRecord[]>,
  loading: {} as Record<number, boolean>,
  /** 最近一次操作的失败原因；空串 = 没有错误 */
  error: "",
});

/**
 * 备注面板（工具箱「备注」标签，三期 R1/T3）与阅读器之间的动作信号：
 * 面板发请求（新增 / 跳转），PdfReader 认增量后执行各自的交互。
 */
export const noteUi = reactive({
  /** 面板请求「新增一条备注」：每次请求 +1，PdfReader 认增量进入放置模式 */
  placeNonce: 0,
  /** 面板请求跳到某条备注：PdfReader 认增量后翻页并高亮 */
  jump: null as null | { note: NoteRecord; nonce: number },
  /** 阅读器点了某个角标 / 图钉（或正在编辑某条）：面板认增量后让列表里那一条亮着并滚过来 */
  focus: null as null | { noteId: number; nonce: number },
});

/** 备注面板的「新增备注」：让阅读器进入放置模式（M7 的点一次放置交互）。 */
export function requestPlaceNote(): void {
  noteUi.placeNonce += 1;
}

/** 备注面板点某条备注：让阅读器翻到那一页并高亮这条。 */
export function requestNoteJump(note: NoteRecord): void {
  noteUi.jump = { note, nonce: (noteUi.jump?.nonce ?? 0) + 1 };
}

/** 阅读器点了角标 / 图钉：让备注面板里那一条亮着（滚到看得见的地方）。 */
export function requestNoteFocus(noteId: number): void {
  noteUi.focus = { noteId, nonce: (noteUi.focus?.nonce ?? 0) + 1 };
}

/** 这条备注是不是文字锚（选区上的行尾角标）；位置锚（图钉）反之。 */
export function isTextNote(note: NoteRecord): boolean {
  return note.anchorType === "text";
}

/** 某篇文献的备注（没有加载过时是空数组）。 */
export function notesOf(paperId: number): NoteRecord[] {
  return noteStore.byPaper[paperId] ?? [];
}

/** 列表条目上的摘要：第一条非空行，超过 40 字截断（阅读器侧栏与工具箱备注面板共用）。 */
export function noteSnippet(note: NoteRecord): string {
  const first = note.content.split("\n").find((line) => line.trim() !== "") ?? "";
  const text = first.trim();
  return text === "" ? "（空备注）" : text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

function replaceNote(paperId: number, updated: NoteRecord) {
  const notes = noteStore.byPaper[paperId];
  const index = notes.findIndex((note) => note.id === updated.id);
  if (index >= 0) {
    notes.splice(index, 1, updated);
  }
}

function takeNote(id: number): { paperId: number; index: number; note: NoteRecord } | null {
  for (const [paperId, notes] of Object.entries(noteStore.byPaper)) {
    const index = notes.findIndex((note) => note.id === id);
    if (index >= 0) {
      return { paperId: Number(paperId), index, note: notes[index] };
    }
  }
  return null;
}

/** 读取一篇文献的备注（覆盖本地缓存）。 */
export async function loadNotes(paperId: number): Promise<void> {
  noteStore.loading[paperId] = true;
  try {
    const notes = await listNotes(paperId);
    noteStore.byPaper[paperId] = notes;
    noteStore.error = "";
  } catch (error) {
    noteStore.error = `读取备注失败：${error instanceof Error ? error.message : String(error)}`;
  } finally {
    noteStore.loading[paperId] = false;
  }
}

/**
 * 在某一页放一条备注（带正文与颜色），存库后加进本地缓存并返回新记录。
 * M7 F4 起：读者先在页面上的草稿框里写好，点别处保存时才调到这里——没写内容就不会建出空备注。
 */
export async function createNoteAt(
  paperId: number,
  page: number,
  posX: number,
  posY: number,
  content: string = "",
  color: string = NO_NOTE_COLOR,
): Promise<NoteRecord> {
  try {
    const created = await createNote(paperId, {
      page,
      posX,
      posY,
      color,
      content,
    });
    insertNote(paperId, created);
    noteStore.error = "";
    return created;
  } catch (error) {
    noteStore.error = `添加备注失败：${error instanceof Error ? error.message : String(error)}`;
    throw error;
  }
}

/**
 * 保存备注正文（v0.4.3/B3 起可同时带上色板选的颜色：给 color 就一并写库，
 * 不给只改正文——调用方是编辑浮层，色板选中什么发什么）。
 * 返回存没存进去（没存进去时输入浮层留着写好的字，可以再存）。
 */
export async function saveNoteContent(
  id: number,
  content: string,
  color?: string,
): Promise<boolean> {
  const found = takeNote(id);
  if (!found) {
    return false;
  }
  try {
    replaceNote(
      found.paperId,
      await updateNote(id, color === undefined ? { content } : { content, color }),
    );
    noteStore.error = "";
    return true;
  } catch (error) {
    noteStore.error = `保存备注失败：${error instanceof Error ? error.message : String(error)}`;
    return false;
  }
}

/** 换备注颜色。 */
export async function setNoteColor(id: number, color: string): Promise<void> {
  const found = takeNote(id);
  if (!found) {
    return;
  }
  try {
    replaceNote(found.paperId, await updateNote(id, { color }));
    noteStore.error = "";
  } catch (error) {
    noteStore.error = `保存备注失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * 在一段选区上放一条文字锚备注（三期 R4/T5）：偏移是该页文本层的字符偏移
 * （见 reader/textMarks.ts），`quote` 是选区原文、偏移对不上时的兜底线索。
 * `side`（五期 P5B2/D1）记是在哪一侧加的：译文栏里加的传 "translated"；不给 = 原文。
 * `color`（v0.4.3/B）是可选的预设色：角标与列表圆点跟着色；不给 = 无色。
 * 两种情形存的锚都是原文口径（原文栏的角标 / 高亮照常画得出）。
 */
export async function createTextNote(
  paperId: number,
  input: {
    page: number;
    textStart: number;
    textEnd: number;
    textQuote: string;
    content: string;
    side?: NoteSide;
    color?: string;
  },
): Promise<NoteRecord> {
  try {
    const created = await createNote(paperId, input);
    insertNote(paperId, created);
    noteStore.error = "";
    return created;
  } catch (error) {
    noteStore.error = `添加备注失败：${error instanceof Error ? error.message : String(error)}`;
    throw error;
  }
}

/** 按后端的顺序（页、创建顺序）把新记录插进缓存。 */
function insertNote(paperId: number, created: NoteRecord) {
  const notes = noteStore.byPaper[paperId] ?? [];
  // 后端按（页, 创建顺序）排序：新的是同页里最晚建的，插到第一条更靠后的备注前面。
  const index = notes.findIndex((note) => note.page > created.page);
  if (index < 0) {
    notes.push(created);
  } else {
    notes.splice(index, 0, created);
  }
  noteStore.byPaper[paperId] = notes;
}

/** 拖动结束后的落点（比例坐标）。 */
export async function moveNote(id: number, posX: number, posY: number): Promise<void> {
  const found = takeNote(id);
  if (!found) {
    return;
  }
  const input: NoteUpdateInput = { posX, posY };
  try {
    replaceNote(found.paperId, await updateNote(id, input));
    noteStore.error = "";
  } catch (error) {
    noteStore.error = `保存备注失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

/** 删除一条备注；不存在的 id 静默忽略（后端也按删成处理）。 */
export async function removeNote(id: number): Promise<void> {
  const found = takeNote(id);
  if (!found) {
    return;
  }
  try {
    await deleteNote(id);
    noteStore.byPaper[found.paperId].splice(found.index, 1);
    noteStore.error = "";
  } catch (error) {
    noteStore.error = `删除备注失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * 清空一篇文献的全部备注（三期 R1/T2：工具箱「清空」在备注标签下的动作）。
 * 逐条走 removeNote（每条都是一次真删除）；调用方负责先确认。
 */
export async function clearNotesOf(paperId: number): Promise<void> {
  for (const note of [...notesOf(paperId)]) {
    await removeNote(note.id);
  }
}
