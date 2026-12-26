/**
 * 页内原位备注的跨组件状态（T7.1 / T7.2）：按文献缓存，插入 / 编辑 / 拖动 / 删除都先落到
 * 后端（SQLite），成功后才改本地缓存；失败的请求置 error，不动缓存。
 *
 * PdfReader（页面上的备注框）和备注侧栏都从这里读写。
 */
import { reactive } from "vue";
import {
  type NoteRecord,
  type NoteUpdateInput,
  createNote,
  deleteNote,
  listNotes,
  updateNote,
} from "../api/annotations";

/** 与 Rust 端 note::PALETTE 一致：界面调色板的四个颜色。 */
export const NOTE_PALETTE = ["#ffd54a", "#a5d6a7", "#90caf9", "#f8bbd0"] as const;

/** 新备注的默认颜色。 */
export const DEFAULT_NOTE_COLOR = NOTE_PALETTE[0];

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
});

/** 备注面板的「新增备注」：让阅读器进入放置模式（M7 的点一次放置交互）。 */
export function requestPlaceNote(): void {
  noteUi.placeNonce += 1;
}

/** 备注面板点某条备注：让阅读器翻到那一页并高亮这条。 */
export function requestNoteJump(note: NoteRecord): void {
  noteUi.jump = { note, nonce: (noteUi.jump?.nonce ?? 0) + 1 };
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
  color: string = DEFAULT_NOTE_COLOR,
): Promise<NoteRecord> {
  try {
    const created = await createNote(paperId, {
      page,
      posX,
      posY,
      color,
      content,
    });
    const notes = noteStore.byPaper[paperId] ?? [];
    // 后端按（页, 创建顺序）排序：插到第一条更靠后的备注前面。
    const index = notes.findIndex((note) => note.page > page);
    if (index < 0) {
      notes.push(created);
    } else {
      notes.splice(index, 0, created);
    }
    noteStore.byPaper[paperId] = notes;
    noteStore.error = "";
    return created;
  } catch (error) {
    noteStore.error = `添加备注失败：${error instanceof Error ? error.message : String(error)}`;
    throw error;
  }
}

/** 保存备注正文。 */
export async function saveNoteContent(id: number, content: string): Promise<void> {
  const found = takeNote(id);
  if (!found) {
    return;
  }
  try {
    replaceNote(found.paperId, await updateNote(id, { content }));
    noteStore.error = "";
  } catch (error) {
    noteStore.error = `保存备注失败：${error instanceof Error ? error.message : String(error)}`;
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
