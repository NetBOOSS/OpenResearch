/**
 * 系统文件拖放的全局命中与高亮（v0.4.7）。
 *
 * Tauri 的 `onDragDropEvent` 是 webview 级事件：不管文件拖到窗口哪里，监听者都会收到。
 * 以前只有文献列表注册了监听，拖到左栏目录节点上的文件也被它吞掉、导进了当时的范围。
 * 现在由 App 统一按光标坐标命中：
 * - 命中目录行（`[data-collection-id]`）→ 高亮那一行，松手导进该目录；
 * - 首页 → 交给首页的附件 / 起名流程；
 * - 聊天输入框（`.chat-composer`）→ 让输入框自己处理图片，不导入；
 * - 其余落在文献库区域 → 导进当前选中范围。
 *
 * 内部拖文献（`application/x-paper-id` 的 HTML5 拖放）走 `CollectionTreeNode` 的
 * `drop-paper`，仍然是移动，不会进这里。
 */
import { reactive } from "vue";

export type FileDropZone = "library" | "home" | "chat" | "ignore";

export interface FileDropTarget {
  zone: FileDropZone;
  /** 命中目录行时的目录 id。 */
  collectionId: number | null;
}

/** 当前系统文件拖拽的高亮状态（目录树 / 文献列表 / 首页共用）。 */
export const fileDrag = reactive({
  active: false,
  zone: null as FileDropZone | null,
  collectionId: null as number | null,
});

export function clearFileDrag(): void {
  fileDrag.active = false;
  fileDrag.zone = null;
  fileDrag.collectionId = null;
}

/** 把 webview 像素坐标（Tauri 给的是物理像素）换算成 CSS 像素。 */
export function toCssPoint(
  position: { x: number; y: number },
  devicePixelRatio = window.devicePixelRatio || 1,
): { x: number; y: number } {
  return { x: position.x / devicePixelRatio, y: position.y / devicePixelRatio };
}

/**
 * 按坐标判断这次拖放该落到哪。纯函数，便于单测；`elementAt` 默认走
 * `document.elementFromPoint`，测试里可以替换。
 */
export function hitTestFileDrop(
  point: { x: number; y: number },
  activeView: string,
  elementAt: (x: number, y: number) => Element | null = (x, y) => document.elementFromPoint(x, y),
): FileDropTarget {
  const element = elementAt(point.x, point.y);
  if (element) {
    const collection = element.closest<HTMLElement>("[data-collection-id]");
    if (collection) {
      const id = Number(collection.dataset.collectionId);
      if (Number.isInteger(id) && id > 0) {
        return { zone: "library", collectionId: id };
      }
    }
    if (element.closest(".chat-composer")) {
      return { zone: "chat", collectionId: null };
    }
  }
  if (activeView === "home") {
    return { zone: "home", collectionId: null };
  }
  if (activeView === "chat") {
    return { zone: "ignore", collectionId: null };
  }
  return { zone: "library", collectionId: null };
}
