/**
 * 2D 图谱视图的共享编排（v0.4.6 科研大脑 3D→2D）。
 *
 * 全库视图与本文全屏共用：搜索、节点 / 边选择、实体详情分组、Esc 分层、聚焦与重置。
 * 宿主只负责取数、来源跳转和“打开 / 关闭视图”；画布只负责渲染与命中。
 */
import { computed, ref, watch, type Ref } from "vue";
import {
  buildDetailGroups,
  type GraphViewData,
  type GraphViewEdge,
  type GraphViewNode,
} from "./graphView";

export interface GraphCanvas2dLike {
  ignite(query: string): void;
  focusNode(key: string): void;
  reset(): void;
  isDefaultView(): boolean;
  clearEdgeSelection?(): void;
}

export function useGraphExplorer(
  data: Ref<GraphViewData | null>,
  canvas: Ref<GraphCanvas2dLike | null>,
) {
  const search = ref("");
  const selectedNode = ref<GraphViewNode | null>(null);
  const selectedEdge = ref<GraphViewEdge | null>(null);

  const detailNode = computed(() => {
    const key = selectedNode.value?.key;
    if (!key) return null;
    return data.value?.nodes.find((node) => node.key === key) ?? selectedNode.value;
  });

  const detailGroups = computed(() => {
    const key = selectedNode.value?.key;
    return key && data.value ? buildDetailGroups(data.value, key) : [];
  });

  const detailOpen = computed(() => selectedNode.value !== null);

  function onSelectNode(node: GraphViewNode | null): void {
    selectedNode.value = node;
    if (node) selectedEdge.value = null;
  }

  function onSelectEdge(edge: GraphViewEdge | null): void {
    selectedEdge.value = edge;
    if (edge) selectedNode.value = null;
  }

  function closeDetail(): void {
    selectedNode.value = null;
    selectedEdge.value = null;
    canvas.value?.clearEdgeSelection?.();
  }

  function ignite(): void {
    const query = search.value;
    if (query.trim() === "") return;
    canvas.value?.ignite(query);
    search.value = "";
  }

  function reset(): void {
    canvas.value?.reset();
    search.value = "";
    closeDetail();
  }

  function focusSelected(): void {
    const key = selectedNode.value?.key;
    if (!key) return;
    closeDetail();
    canvas.value?.focusNode(key);
  }

  /** Esc 先关详情 / 边浮层，再退搜索与镜头，最后才由宿主关视图。 */
  function handleEscape(): boolean {
    if (selectedNode.value !== null || selectedEdge.value !== null) {
      closeDetail();
      return true;
    }
    if (search.value !== "" || canvas.value?.isDefaultView() === false) {
      reset();
      return true;
    }
    return false;
  }

  watch(data, () => {
    selectedNode.value = null;
    selectedEdge.value = null;
    search.value = "";
  });

  return {
    search,
    selectedNode,
    selectedEdge,
    detailNode,
    detailGroups,
    detailOpen,
    onSelectNode,
    onSelectEdge,
    closeDetail,
    ignite,
    reset,
    focusSelected,
    handleEscape,
  };
}
