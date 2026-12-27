<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { PaperScope } from "./api/collections";
import type { PaperRecord } from "./api/library";
import LibrarySidebar from "./components/layout/LibrarySidebar.vue";
import ReaderPane from "./components/layout/ReaderPane.vue";
import ToolDock from "./components/layout/ToolDock.vue";
import HomeView from "./components/layout/HomeView.vue";
import PaperLibrary from "./components/library/PaperLibrary.vue";
import PdfReader from "./components/reader/PdfReader.vue";
import SettingsPage from "./components/settings/SettingsPage.vue";
import UpdateToast from "./components/layout/UpdateToast.vue";
import { panelOpen } from "./ai/store";
import { refreshWorkspaceConversations } from "./ai/store";
import { expandToolbox, toolbox } from "./components/layout/toolboxStore";
import { startModelWarmUp } from "./ai/warm";
import { runPageTextBackfill } from "./reader/backfill";
import { ensurePaperTitles, openRequest } from "./ai/refs";
import { checkSilentlyOnStartup } from "./updater/store";

/** 应用卸载时停掉本地模型的保温（见 ai/warm.ts）。 */
let stopModelWarmUp: (() => void) | null = null;

// 划选翻译要跟手，而本地模型冷启动要多等 3 s 以上：应用一启动就把它焐热，
// 赶在打开文献、划选文字之前；之后只要窗口在前台就保温。
onMounted(() => {
  stopModelWarmUp = startModelWarmUp();
  // 三期 R2/T3：在后台静默问一次有没有新版本（调试构建里跳过；有才在右下角提示）。
  void checkSilentlyOnStartup();
  // 二期 E0：闲下来以后在后台补齐「从未打开过的文献」的页文本（可暂停，见设置）。
  // 不在应用里跑（测试 / 浏览器调试）时循环自己收口成不可用，不影响界面。
  window.setTimeout(() => void runPageTextBackfill(), 10_000);
  // 引用芯片（二期 E1）要显示文献标题：把库里的标题读一遍。
  void ensurePaperTitles();
  // 左栏「科研对话」分组（三期 R4/T3）：工作台会话在这里读一次。
  void refreshWorkspaceConversations();
  // 窗口本来就窄（或后来拉窄）：先按当前宽度摆一次，之后跟着 resize 走。
  syncToolboxToWidth();
  window.addEventListener("resize", syncToolboxToWidth);
});

onBeforeUnmount(() => {
  stopModelWarmUp?.();
  stopModelWarmUp = null;
  window.removeEventListener("resize", syncToolboxToWidth);
});

/** 当前文献列表范围（全部 / 某目录 / 未分组），由左栏目录树驱动 */
const selectedScope = ref<PaperScope>({ kind: "all" });

/** 正在阅读的文献（null = 显示文献列表） */
const readingPaper = ref<PaperRecord | null>(null);

/** dev/性能实测通道：?pdf=<url> 直接进阅读器（浏览器里无 Tauri IPC 时用）。 */
const devPdfUrl =
  typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("pdf") : null;
if (devPdfUrl) {
  readingPaper.value = {
    id: -1,
    collectionId: null,
    title: decodeURIComponent(devPdfUrl.split("/").pop() ?? "dev"),
    authors: "",
    year: null,
    journal: "",
    remarks: "",
    filePath: "",
    currentPage: 1,
    totalPages: null,
    progressPercent: null,
    createdAt: "",
  };
}

/** 列表组件引用（目录树增删改后强制刷新） */
const paperLibrary = ref<InstanceType<typeof PaperLibrary> | null>(null);

function onTreeChanged() {
  void paperLibrary.value?.refresh();
}

/**
 * 打开文献。行尾「…」菜单的「全文翻译」会带 translate：进阅读器就直接展开译文面板、
 * 开始整篇翻译（阅读器只认一次，之后收起再展开面板不会重新发起）。
 */
const translateOnOpen = ref(false);

/**
 * 引用芯片 / open_paper 发来的跳转（二期 E1/E2）：打开那篇并让阅读器翻到某页。
 *
 * 阅读器开着的时候换到另一篇，PdfReader 要按文献 id 重建（模板里的 `:key`）：同一个
 * 实例不会重新加载文档，只会把还在显示的上一篇翻到目标页。
 */
const readerJump = ref<{ page: number; nonce: number } | null>(null);

function openPaper(paper: PaperRecord, options?: { translate?: boolean; page?: number }) {
  translateOnOpen.value = options?.translate === true;
  readingPaper.value = paper;
  activeView.value = "library";
  // 目标页只跟着这一次打开：从列表普通打开时清掉，下一篇不会莫名其妙翻到上一次跳转的页。
  readerJump.value =
    options?.page !== undefined
      ? {
          page: Math.max(1, Math.round(options.page)),
          nonce: (readerJump.value?.nonce ?? 0) + 1,
        }
      : null;
}

// 芯片 / 工具的跳转请求：找齐文献记录再打开（库里没有就安静地算了——可能刚被删）。
watch(openRequest, async (request) => {
  if (request === null) {
    return;
  }
  const current = readingPaper.value;
  if (current?.id === request.paperId) {
    readerJump.value = { page: request.page, nonce: (readerJump.value?.nonce ?? 0) + 1 };
    return;
  }
  try {
    const { listPapers } = await import("./api/library");
    const papers: PaperRecord[] = await listPapers({ kind: "all" });
    const target = papers.find((paper) => paper.id === request.paperId);
    if (target) {
      openPaper(target, { page: request.page });
    }
  } catch {
    // 读不到列表（不在应用里跑）：跳不了，不报错。
  }
});

function closePaper() {
  readingPaper.value = null;
  translateOnOpen.value = false;
  // 关掉文献回首页（三期 R4/T3）：首页是应用的默认落地页。
  activeView.value = "home";
}

// ---------- 主区域视图（三期 R4/T3 起三个）：首页 / 文献库 / 设置页 ----------

/** 中间区在哪个视图；首页是默认落地页，选目录 / 打开文献时才切走。 */
const activeView = ref<"home" | "library" | "settings">("home");

/** 设置页里改了配置就加一：工具箱的模型状态据此重读。 */
const settingsVersion = ref(0);

/** 打开设置之前，中间区是不是「文献库那一页」（开着文献时 = 阅读器露着）。 */
let libraryWasShowing = false;

function openSettings() {
  libraryWasShowing = activeView.value === "library";
  activeView.value = "settings";
}

/**
 * 设置页 ✕：回首页——没开文献时，文献列表没有别的路回首页，这一条留着（三期 R4/T3）。
 * 例外（三期 R4 收尾轮）：开着文献、从阅读器进来的，✕ 回到阅读器。原来一律回首页，阅读器
 * 被首页盖住、自己的 ✕ 也够不着，正读着的文献就这么不见了（R3 点检单第 8 条「回到阅读器时
 * 页码、缩放、滚动位置都没变」也就不成立）。本来就是首页盖着阅读器进来的，照旧回首页。
 */
function closeSettings() {
  activeView.value = libraryWasShowing && readingPaper.value !== null ? "library" : "home";
}

/**
 * 首页带附件发送时带过来的一句话（导入了几篇、重复跳过几篇）：交给文献列表显示一次。
 * 每次换一个新对象，列表只认「变了的那一下」；挂上以后 App 就清掉，下次再进这个目录不重放。
 */
const libraryFlash = ref<{ text: string; nonce: number } | null>(null);

/**
 * 首页带附件发送建好目录（R4/T3）：左栏与主区都切到这个目录。
 * notice（有就带）是首页那句导入结果——首页当场被列表换掉，这句话得跟着过去。
 */
function openCollectionScope(collectionId: number, notice?: string) {
  selectedScope.value = { kind: "collection", id: collectionId };
  activeView.value = "library";
  if (notice) {
    libraryFlash.value = { text: notice, nonce: (libraryFlash.value?.nonce ?? 0) + 1 };
    void nextTick(() => {
      libraryFlash.value = null;
    });
  }
}

/** 左栏「科研对话」分组点了一条：盖到首页视图上、把 AI 栏拉起来并切到那个会话。 */
async function openConversationFromSidebar(sessionId: number) {
  activeView.value = "home";
  expandToolbox("ai");
  const { openWorkspaceSession } = await import("./ai/store");
  await openWorkspaceSession(sessionId);
}

/** 左栏收不收起：记在本地，下次打开应用还是这个状态。 */
const SIDEBAR_COLLAPSED_KEY = "paper-reader.sidebar-collapsed";

function readSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

const sidebarCollapsed = ref(readSidebarCollapsed());

watch(sidebarCollapsed, (collapsed) => {
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    // 存不了只影响「下次打开还记得」，不影响这一次。
  }
});

// ---------- 右侧工具箱（三期 R1）：收起状态与标签在 toolboxStore（记在本地） ----------

/**
 * 划选「解释 / 提问」会拉起 AI 栏：工具箱收着时展开它并切到 AI 助手标签。
 * 反方向不同步：手动收起不动 panelOpen——它只在这一个 watcher 里被读。
 */
watch(panelOpen, (open) => {
  if (open) {
    expandToolbox("ai");
  }
});

/**
 * 窗口拉窄时右栏优先收起（验收 4：三栏不叠死）：宽度不够三栏并排就把工具箱收起来，
 * 给中间的阅读区让位。只在变窄的方向上自动收，不自动展开（用户手动展开要尊重）。
 * 阈值 1024：左栏 260 + 工具箱 340 之外，中间至少留 400 出头；再窄就并不下三栏了。
 */
const TOOLBOX_AUTO_COLLAPSE_WIDTH = 1024;

function syncToolboxToWidth() {
  if (window.innerWidth < TOOLBOX_AUTO_COLLAPSE_WIDTH) {
    toolbox.collapsed = true;
  }
}
</script>

<template>
  <div class="app-shell">
    <LibrarySidebar
      v-model:collapsed="sidebarCollapsed"
      :selected="selectedScope"
      :reading="readingPaper !== null"
      @select="
        selectedScope = $event;
        activeView = 'library';
      "
      @changed="onTreeChanged"
      @open-settings="openSettings"
      @open-paper="openPaper($event)"
      @open-session="openConversationFromSidebar"
    />
    <ReaderPane>
      <!-- 设置页与首页都是中间区的整页视图：铺满中间区、盖住下面的内容（不是弹窗），
           ✕（closeSettings：开着文献回阅读器，否则回首页）或点目录树 / 打开文献离开。 -->
      <SettingsPage
        v-if="activeView === 'settings'"
        @close="closeSettings"
        @changed="settingsVersion += 1"
      />
      <!-- 首页（三期 R4/T3）：默认落地页。大输入框 + 附件；带附件发送建目录并切过去。 -->
      <HomeView v-if="activeView === 'home'" @open-collection="openCollectionScope" />
      <!-- 阅读中切到首页 / 设置页：阅读器只是被盖住、不卸载——卸载重建会重载 PDF、把译文面板和缩放
           清掉，还会落回文献列表加载时记着的页码（实测读到 7/9，从设置页回来变成 3/9）。 -->
      <PdfReader
        v-if="readingPaper !== null"
        :key="readingPaper.id"
        :paper="readingPaper"
        :dev-source-url="devPdfUrl ?? undefined"
        :translate-on-open="translateOnOpen"
        :jump="readerJump"
        :covered="activeView !== 'library'"
        @close="closePaper"
      />
      <PaperLibrary
        v-if="readingPaper === null && activeView === 'library'"
        ref="paperLibrary"
        :scope="selectedScope"
        :flash="libraryFlash"
        @open="openPaper"
      />
    </ReaderPane>
    <!-- AI 栏的展开状态放在 ai/store 里：划选「解释 / 提问」时它要能自己把栏拉开；
         工具箱的收起状态与标签记在 toolboxStore（三期 R1）。 -->
    <ToolDock
      :paper="readingPaper"
      :settings-version="settingsVersion"
      @open-settings="openSettings"
    />
    <!-- 更新提示条（三期 R2/T3）：固定在右下角，只在静默检查发现新版本时出现。 -->
    <UpdateToast />
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  height: 100%;
  overflow: hidden;
}
</style>
