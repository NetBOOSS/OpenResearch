<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { PaperScope } from "./api/collections";
import type { PaperRecord } from "./api/library";
import LibrarySidebar from "./components/layout/LibrarySidebar.vue";
import ReaderPane from "./components/layout/ReaderPane.vue";
import ToolDock from "./components/layout/ToolDock.vue";
import HomeView from "./components/layout/HomeView.vue";
import ChatView from "./components/layout/ChatView.vue";
import PaperLibrary from "./components/library/PaperLibrary.vue";
import ImportProgress from "./components/library/ImportProgress.vue";
import PdfReader from "./components/reader/PdfReader.vue";
import SettingsPage from "./components/settings/SettingsPage.vue";
import KnowledgeFullscreen from "./components/knowledge/KnowledgeFullscreen.vue";
import BrainView from "./components/knowledge/BrainView.vue";
import UpdateToast from "./components/layout/UpdateToast.vue";
import PermissionDialog from "./components/ai/PermissionDialog.vue";
import ToastHost from "./components/common/ToastHost.vue";
import { panelOpen } from "./ai/store";
import { expandToolbox, toolbox } from "./components/layout/toolboxStore";
import { startModelWarmUp } from "./ai/warm";
import { runPageTextBackfill } from "./reader/backfill";
import { ensurePaperTitles, openRequest } from "./ai/refs";
import { refreshPermissionDefault } from "./ai/permissionLevels";
import { checkSilentlyOnStartup } from "./updater/store";
import { clearFileDrag, fileDrag, hitTestFileDrop, toCssPoint } from "./fileDrop";
import { importRunning, runImport } from "./importFlow";

/** 应用卸载时停掉本地模型的保温（见 ai/warm.ts）。 */
let stopModelWarmUp: (() => void) | null = null;
/** 系统文件拖放的监听（v0.4.7 全局分发，卸载时拆掉）。 */
let unlistenFileDrop: (() => void) | null = null;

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
  // 会话权限的默认档（三期 R5-A/A4）：设置表里的 agent_permission，权限菜单与提示条要知道
  // 「哪一档是默认档」。读不到（不在应用里跑）就按「请求批准」。
  void refreshPermissionDefault();
  // 窗口本来就窄（或后来拉窄）：先按当前宽度摆一次，之后跟着 resize 走。
  syncToolboxToWidth();
  window.addEventListener("resize", syncToolboxToWidth);
  void installFileDrop();
});

onBeforeUnmount(() => {
  stopModelWarmUp?.();
  stopModelWarmUp = null;
  unlistenFileDrop?.();
  unlistenFileDrop = null;
  window.removeEventListener("resize", syncToolboxToWidth);
});

/**
 * 系统文件拖放（v0.4.7）：Tauri 的 `onDragDropEvent` 是 webview 级的，以前只有文献列表
 * 注册，拖到左栏目录节点上的文件也被它吞掉。现在在这里统一按光标坐标命中并分发：
 * 目录节点 → 该目录；首页 → 首页附件流程；聊天输入框 → 输入框自己处理；其余 → 当前范围。
 */
async function installFileDrop() {
  try {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    unlistenFileDrop = await getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === "leave") {
        clearFileDrag();
        return;
      }
      const target = hitTestFileDrop(toCssPoint(payload.position), activeView.value);
      fileDrag.active = true;
      fileDrag.zone = target.zone;
      fileDrag.collectionId = target.collectionId;
      if (payload.type === "drop") {
        clearFileDrag();
        void routeFileDrop(payload.paths, target);
      }
    });
  } catch {
    // 非 Tauri 环境（单测 / 浏览器调试）：没有系统拖放。
  }
}

function scopeTarget(scope: PaperScope): number | null {
  return scope.kind === "collection" ? scope.id : null;
}

async function routeFileDrop(
  paths: string[],
  target: { zone: string; collectionId: number | null },
) {
  if (target.zone === "home") {
    await homeView.value?.ingestDroppedFiles(paths);
    return;
  }
  if (target.zone === "chat" || target.zone === "ignore") {
    return;
  }
  if (importRunning.value) {
    return;
  }
  await runImport(paths, target.collectionId ?? scopeTarget(selectedScope.value));
}

/** 汇总条的「打开目录」：切到那个目录（文献列表露出来；阅读中则关掉阅读器）。 */
function openCollectionFromImport(id: number) {
  selectedScope.value = { kind: "collection", id };
  readingPaper.value = null;
  activeView.value = "library";
}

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
/** 首页引用：系统文件拖到首页时把路径交给它的附件 / 起名流程（v0.4.7）。 */
const homeView = ref<InstanceType<typeof HomeView> | null>(null);
/** 左栏（R6-A/E2：树里有文献行，列表增删后刷新它）。 */
const librarySidebar = ref<InstanceType<typeof LibrarySidebar> | null>(null);

function onTreeChanged() {
  void paperLibrary.value?.refresh();
}

/**
 * 文献列表那头增删 / 移动了文献（R6-A/E2）：左栏的混排树里也有文献行，跟着重读一遍。
 * 列表自己已经在各操作后刷新过，这里只刷左栏。
 */
function onLibraryChanged() {
  void librarySidebar.value?.refresh();
}

/** 左栏原位改了文献标题（v0.4.6 #5）：正开着的那篇，阅读器标题与窗口标题跟着换。 */
function onPaperRenamed(id: number, title: string) {
  if (readingPaper.value !== null && readingPaper.value.id === id) {
    readingPaper.value = { ...readingPaper.value, title };
  }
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

// ---------- 主区域视图（三期 R4/T3 起三个；R5-A/A1 加聊天视图）：首页 / 文献库 / 设置页 / 聊天 ----------

/** 中间区在哪个视图；首页是默认落地页，选目录 / 打开文献时才切走。 */
const activeView = ref<"home" | "library" | "settings" | "chat" | "knowledge" | "brain">("home");

/** 左栏两枚一级入口的高亮（v0.4 R1/T2）：当前视图对应的那枚亮边框，其余视图两枚都不亮。 */
const activeEntry = computed(() =>
  activeView.value === "home" ? "home" : activeView.value === "brain" ? "brain" : null,
);

/** 设置页里改了配置就加一：工具箱的模型状态据此重读（发送键偏好在 sendKey.ts 里是响应式的，不用经这里）。 */
const settingsVersion = ref(0);

/** 打开设置之前中间区在哪个视图：✕ 按它回去（library = 阅读器露着那一页）。 */
let settingsReturnView: "home" | "library" | "chat" = "home";

function openSettings() {
  const current: "home" | "library" | "chat" =
    activeView.value === "library" || activeView.value === "chat" ? activeView.value : "home";
  settingsReturnView = current;
  activeView.value = "settings";
}

/**
 * 设置页 ✕：回到进来之前的视图。例外（三期 R4 收尾轮）：开着文献、从阅读器进来的，
 * ✕ 回到阅读器——原来一律回首页，阅读器被首页盖住、自己的 ✕ 也够不着，正读着的文献
 * 就这么不见了。R5-A/A1 起从聊天视图进来的也回聊天视图（对话别丢）。
 */
function closeSettings() {
  activeView.value =
    settingsReturnView === "library" && readingPaper.value !== null
      ? "library"
      : settingsReturnView === "chat"
        ? "chat"
        : "home";
}

/**
 * 首页带附件发送时带过来的一句话（导入了几篇、重复跳过几篇）：R5-A/A1 起首页发送后
 * 落到聊天视图，这句话跟着过去，在聊天视图顶部显示一次（可关掉）。
 */
const chatNotice = ref<{ text: string; nonce: number } | null>(null);

/** 聊天视图退出去哪：进来之前是文献库那一页就回它（阅读器露出来），否则回首页。 */
const chatReturnView = ref<"home" | "library">("home");

/** 进聊天视图（R5-A/A1，owner 意见 1b/8/10a）。notice（有就带）是首页那句导入结果。 */
function enterChat(notice?: string) {
  if (activeView.value !== "chat") {
    chatReturnView.value = activeView.value === "library" ? "library" : "home";
  }
  activeView.value = "chat";
  if (notice !== undefined && notice !== "") {
    chatNotice.value = { text: notice, nonce: (chatNotice.value?.nonce ?? 0) + 1 };
  }
}

/** 退出聊天视图：回到进来之前的视图。要回文献库那页而文献已经不在了（正常不会），回首页。 */
function exitChat() {
  activeView.value =
    chatReturnView.value === "library" && readingPaper.value !== null ? "library" : "home";
  chatNotice.value = null;
}

/** 进「知识」3D 全屏（四期 M2）：只对打开的文献有意义（按钮在没开文献时置灰，这里兜底）。 */
function enterKnowledge() {
  if (readingPaper.value !== null) {
    activeView.value = "knowledge";
  }
}

/** 退出知识全屏：回到阅读器那页（进来时一定开着文献）。 */
function exitKnowledge() {
  activeView.value = readingPaper.value !== null ? "library" : "home";
}

/** 进「科研大脑」全库视图（四期 M3，设计案 A）：左栏按钮打开，盖住式铺满中间区。 */
function enterBrain() {
  activeView.value = "brain";
}

/** 退出科研大脑：开着文献回阅读器那页，否则回首页。 */
function exitBrain() {
  activeView.value = readingPaper.value !== null ? "library" : "home";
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
      ref="librarySidebar"
      v-model:collapsed="sidebarCollapsed"
      :selected="selectedScope"
      :reading="readingPaper !== null"
      :reading-paper-id="readingPaper?.id ?? null"
      :active-entry="activeEntry"
      @select="
        selectedScope = $event;
        activeView = 'library';
      "
      @changed="onTreeChanged"
      @paper-renamed="onPaperRenamed"
      @open-settings="openSettings"
      @open-home="activeView = 'home'"
      @open-paper="openPaper($event)"
      @open-brain="enterBrain"
    />
    <ReaderPane>
      <!-- 设置页与首页都是中间区的整页视图：铺满中间区、盖住下面的内容（不是弹窗），
           ✕（closeSettings：开着文献回阅读器，否则回首页）或点目录树 / 打开文献离开。 -->
      <SettingsPage
        v-if="activeView === 'settings'"
        @close="closeSettings"
        @changed="settingsVersion += 1"
      />
      <!-- 首页（三期 R4/T3）：默认落地页。大输入框 + 附件；发送后进聊天视图（R5-A/A1）。 -->
      <HomeView v-if="activeView === 'home'" ref="homeView" @sent="enterChat($event)" />
      <!-- 聊天视图（三期 R5-A/A1，owner 意见 1b/8/10a）：整页会话视图。开着的时候右侧
           工具箱整体隐藏；退出（返回文献库 / 阅读）恢复原来的布局。 -->
      <ChatView v-if="activeView === 'chat'" :notice="chatNotice" @exit="exitChat" />
      <!-- 知识 3D 全屏（四期 M2）：与设置页同一待遇——铺满中间区盖住阅读器（不卸载），
           Esc / ✕ 回阅读器。只从「知识」标签的「3D 全屏」进来，一定开着文献。 -->
      <KnowledgeFullscreen
        v-if="activeView === 'knowledge' && readingPaper !== null"
        :paper-id="readingPaper.id"
        :paper-title="readingPaper.title"
        @close="exitKnowledge"
      />
      <!-- 科研大脑全库视图（四期 M3，设计案 A）：同一待遇的盖住式整页视图；不依赖
           开着文献（全库图），开着时阅读器在底下不卸载。 -->
      <BrainView v-if="activeView === 'brain'" @close="exitBrain" />
      <!-- 阅读中切到首页 / 设置页 / 聊天视图：阅读器只是被盖住、不卸载——卸载重建会重载 PDF、
           把译文面板和缩放清掉，还会落回文献列表加载时记着的页码（实测读到 7/9，从设置页
           回来变成 3/9）。 -->
      <PdfReader
        v-if="readingPaper !== null"
        :key="readingPaper.id"
        :paper="readingPaper"
        :dev-source-url="devPdfUrl ?? undefined"
        :translate-on-open="translateOnOpen"
        :jump="readerJump"
        :covered="activeView !== 'library'"
        @close="closePaper"
        @open-settings="openSettings"
      />
      <PaperLibrary
        v-if="readingPaper === null && activeView === 'library'"
        ref="paperLibrary"
        :scope="selectedScope"
        @open="openPaper"
        @changed="onLibraryChanged"
        @open-collection="openCollectionFromImport"
      />
    </ReaderPane>
    <!-- AI 栏的展开状态放在 ai/store 里：划选「解释 / 提问」时它要能自己把栏拉开；
         工具箱的收起状态与标签记在 toolboxStore（三期 R1）。聊天视图开着时整个工具箱
         隐藏（R5-A/A1，owner 意见 10a：右栏的用武之地是浏览文献时调工具）。 -->
    <ToolDock
      v-if="activeView !== 'chat'"
      :paper="readingPaper"
      :settings-version="settingsVersion"
      @open-settings="openSettings"
      @open-chat="enterChat()"
      @open-knowledge="enterKnowledge"
    />
    <!-- 工具的确认框挂在应用顶层（R5-A/A1 从工具箱挪出来）：聊天视图模式下工具箱藏着，
         它也得在——工具在主应用那头阻塞等着，读者不答就按超时拒绝。固定在右上角。 -->
    <PermissionDialog class="app-permission" />
    <!-- 更新提示条（三期 R2/T3）：固定在右下角，只在静默检查发现新版本时出现。 -->
    <UpdateToast />
    <!-- 全应用 toast（v0.4.6 #5）：原位重命名的校验失败 / 接口失败，窗口底部居中。 -->
    <ToastHost />
    <!-- 导入进度浮条（v0.4.7）：文献列表没挂载时（阅读中 / 首页 / 聊天 / 设置）也能看到
         从目录树或拖放进来的导入进度与汇总；文献列表在时它自己渲染在 import-notices 顶部。 -->
    <ImportProgress
      v-if="readingPaper !== null || activeView !== 'library'"
      class="floating-import"
      @open-collection="openCollectionFromImport"
    />
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  height: 100%;
  overflow: hidden;
}

/* 工具确认框：浮在右上角（工具箱的头部下方），不管工具箱在不在都看得见、点得到。 */
.app-permission {
  position: fixed;
  top: 54px;
  right: 12px;
  z-index: 40;
  width: 340px;
  max-height: calc(100vh - 80px);
  overflow: auto;
  border: 1px solid var(--border-strong);
}

/* 铺实底色：确认框自己铺的是半透明的 --surface（从前在工具箱里挨着内容排，没问题），浮到内容
   上面以后底下的消息框线会透上来（R5-A 收尾在截图里看出来）。底色与投影跟权限菜单同一档；
   选择器多带一层 .app-shell，压过确认框组件自己那条同权重的背景。 */
.app-shell > .app-permission {
  background: var(--bg);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
}

/* 导入进度浮条（v0.4.7）：文献列表没挂载时固定在顶部中间，宽度收着，不挡三栏主体。 */
.app-shell > .floating-import {
  position: fixed;
  top: 54px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 41;
  width: min(520px, calc(100vw - 32px));
  margin: 0;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
  background: var(--bg);
}
</style>
