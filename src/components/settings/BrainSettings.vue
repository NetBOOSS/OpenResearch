<script setup lang="ts">
/**
 * 科研大脑的抽取产线设置（四期 M1）：说明句 + 进度（X/Y 篇）+ 暂停/继续 +
 * 自动抽取开关 + 失败重抽全部 + 补中文译名（五期 UX1/G3）。worker 在应用启动时
 * 就跑着（Rust 侧），这里只读状态和发命令；打开设置页时拉一次状态，每两秒刷一次。
 * v0.4.7 起「自动抽取新文献」缺省关：知识图谱默认不自动抽取，读者在知识页 / 脉络页点
 * 「立即抽取」的那一篇才跑；两个勾选框都以库里存的值为准（总览里的 autoExtract / autoDigest）。
 *
 * 补译名的进度条（五期 B1/B2，owner 反馈 8）：抽取那根下面第二根，读「已完成 / 总数」，
 * 运行中报「正在翻第 k / n 批」；总数是开关打开那一刻记下的，暂停续跑比例不回退。
 *
 * 「自动生成要点」（五期 E-2/F6）：与自动抽取同一类的 worker 开关，v0.4.7 起缺省关，勾选框读
 * 总览里的 autoDigest。拨了它要告诉阅读器一声（emit changed）：脉络页的状态行据此改口、重读要点状态。
 */
import { computed, onBeforeUnmount, onMounted, reactive } from "vue";
import {
  kgBrainStatus,
  kgRetryFailedExtractions,
  kgSetBrainAuto,
  kgSetBrainAutoDigest,
  kgSetBrainBackfillZh,
  kgSetBrainQueuePaused,
  type BrainStatus,
} from "../../api/brain";

const emit = defineEmits<{
  /** 「自动生成要点」拨过了：设置页转告 App（settingsVersion 加一），阅读器那一侧重读状态。 */
  changed: [];
}>();

const state = reactive({
  loaded: false,
  paused: false,
  auto: false,
  autoDigest: false,
  error: "",
  status: null as BrainStatus | null,
});

let timer: ReturnType<typeof setInterval> | null = null;

async function refresh(): Promise<void> {
  try {
    const status = await kgBrainStatus();
    state.status = status;
    // 两个勾选框都以库里存的为准（每次刷新都对一遍：拨动失败、别的入口改过，这里都跟得上）。
    state.auto = status.autoExtract;
    state.autoDigest = status.autoDigest;
    state.loaded = true;
  } catch (cause) {
    // 不在 Tauri 环境里（测试 / 浏览器调试）：停轮询，界面显示不可用。
    state.error = cause instanceof Error ? cause.message : String(cause);
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }
}

onMounted(() => {
  void refresh();
  timer = setInterval(() => void refresh(), 2000);
});

onBeforeUnmount(() => {
  if (timer !== null) clearInterval(timer);
});

async function togglePaused(): Promise<void> {
  const next = !state.paused;
  state.paused = next;
  try {
    await kgSetBrainQueuePaused(next);
    await refresh();
  } catch (cause) {
    state.paused = !next;
    state.error = cause instanceof Error ? cause.message : String(cause);
  }
}

async function toggleAuto(): Promise<void> {
  const next = !state.auto;
  state.auto = next;
  try {
    await kgSetBrainAuto(next);
    await refresh();
  } catch (cause) {
    state.auto = !next;
    state.error = cause instanceof Error ? cause.message : String(cause);
  }
}

/**
 * 「自动生成要点」（五期 E-2/F6）：关 = 后台不再认领新的节（正在生成的那一节跑完才停），
 * 已有的要点照常显示。拨完告诉阅读器一声——脉络页的状态行要改口。
 */
async function toggleAutoDigest(): Promise<void> {
  const next = !state.autoDigest;
  state.autoDigest = next;
  try {
    await kgSetBrainAutoDigest(next);
    emit("changed");
  } catch (cause) {
    state.autoDigest = !next;
    state.error = cause instanceof Error ? cause.message : String(cause);
  }
}

async function retryFailed(): Promise<void> {
  try {
    await kgRetryFailedExtractions();
    await refresh();
  } catch (cause) {
    state.error = cause instanceof Error ? cause.message : String(cause);
  }
}

/**
 * 译名回填（五期 UX1/G3）：与抽取队列同一口径——worker 在 Rust 侧一批一批翻
 * （一批 40 个名字），这里只读状态（上面的两秒轮询）、发开 / 关。关 = 暂停，
 * 正在翻的那批跑完才停；跑完、出错 worker 自己关掉并留下话（zhNote）。
 */
const zhRunning = computed(() => state.status?.zhRunning ?? false);
const zhPending = computed(() => state.status?.zhPending ?? 0);
const zhNote = computed(() => state.status?.zhNote ?? "");
/** 没活干（名字都补齐了）就不摆这两个控件。 */
const zhRelevant = computed(() => zhRunning.value || zhPending.value > 0);

/** 这轮补译名的进度：总数是开关打开那一刻记下的（没跑过是 0），已完成数另存。 */
const zhTotal = computed(() => state.status?.zhTotal ?? 0);
const zhDone = computed(() => state.status?.zhDone ?? 0);
const zhBatches = computed(() => state.status?.zhBatches ?? 0);
/** 跑过一轮就常显进度条，跑完停在 100%；从没跑过不摆。 */
const zhProgressRelevant = computed(() => zhTotal.value > 0);
const zhPercent = computed(() =>
  zhTotal.value > 0 ? Math.min(100, Math.round((zhDone.value / zhTotal.value) * 100)) : 100,
);
/**
 * 正在翻第几批：后端每开翻一批记一步（重试那一批不超出批数），这里只兜一下底。
 * 不拿已完成数折算——前一批有名字没翻出来时已完成数不足一批，「第 k 批」会落后一拍。
 */
const zhBatchIndex = computed(() =>
  Math.min(zhBatches.value, Math.max(1, state.status?.zhBatch ?? 1)),
);

async function toggleBackfillZh(): Promise<void> {
  try {
    await kgSetBrainBackfillZh(!zhRunning.value);
    await refresh();
  } catch (cause) {
    state.error = cause instanceof Error ? cause.message : String(cause);
  }
}

/** 进度分母：进了队列的篇（done + pending + running + failed）。 */
const queued = computed(() => {
  const s = state.status;
  if (!s) return 0;
  return s.done + s.pending + s.running + s.failed;
});

const done = computed(() => state.status?.done ?? 0);

const percent = computed(() => {
  if (queued.value > 0) {
    return Math.min(100, Math.round((done.value / queued.value) * 100));
  }
  return 100;
});

/** 状态行：进度 + 正在抽的篇。 */
const summaryText = computed(() => {
  const s = state.status;
  if (!s) return "读取中…";
  const parts = [`已抽取 ${s.done} / ${queued.value} 篇`];
  if (s.current) {
    parts.push(
      `正在抽《${s.current.title}》第 ${s.current.segmentsDone}/${s.current.segmentsTotal} 段`,
    );
  } else if (s.pending > 0) {
    parts.push(`${s.pending} 篇排队中`);
  }
  if (s.failed > 0) {
    parts.push(`${s.failed} 篇失败`);
  }
  if (s.pending > 0 && !state.auto) {
    // 自动抽取关着：排队里的自动篇没人会来抽（手动点过的照常跑），说清楚。
    parts.push("自动抽取已关，手动点的篇照常抽");
  }
  if (s.totalTriples > 0) {
    parts.push(`共 ${s.totalTriples} 条三元组`);
  }
  return parts.join("，");
});

/**
 * 状态点（v0.4 R1/T4，原型 .dot 体系）：红=有失败、黄=进行中（正在抽 / 有排队 / 暂停）、
 * 绿=全部抽完、灰=还没进队列。
 */
const dotClass = computed(() => {
  const s = state.status;
  if (!s) {
    return "dot-grey";
  }
  if (s.failed > 0) {
    return "dot-red";
  }
  if (s.current || s.pending > 0 || state.paused) {
    return "dot-yellow";
  }
  return queued.value > 0 && s.done >= queued.value ? "dot-green" : "dot-grey";
});

const dotLabel = computed(
  () =>
    ({ "dot-red": "有失败", "dot-yellow": "进行中", "dot-green": "已完成", "dot-grey": "未开始" })[
      dotClass.value
    ] ?? "",
);
</script>

<template>
  <div class="cache-row" data-testid="brain-section">
    <div class="cache-info">
      <p class="meta-note cache-desc" data-testid="brain-desc">
        文献的知识图谱（科研大脑的数据来源，用来回答「这几篇方法之间什么关系」这类问题）默认不自动抽取：在文献的「知识」或「脉络」页点「立即抽取」才跑。打开「自动抽取新文献」后，导入和打开过的文献才在后台自动整理，可暂停。
      </p>
      <div class="cache-line" data-testid="brain-summary">
        <span
          v-if="state.loaded"
          class="dot"
          :class="dotClass"
          role="img"
          :aria-label="`抽取状态：${dotLabel}`"
          :title="`抽取状态：${dotLabel}`"
          data-testid="brain-status-dot"
        ></span>
        {{ state.loaded ? summaryText : "读取中…" }}
      </div>
      <div
        class="progress"
        role="progressbar"
        aria-label="抽取进度"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-valuenow="percent"
        data-testid="brain-progress"
      >
        <div class="progress-fill" :style="{ width: `${percent}%` }"></div>
      </div>
      <!-- 补译名的进度（五期 B1/B2）：第二根进度条，已完成 / 总数；运行中报第几批。 -->
      <template v-if="zhProgressRelevant">
        <div class="cache-line zh-progress-line" data-testid="brain-zh-summary">
          译名 已完成 {{ zhDone }} / {{ zhTotal }}
          <span v-if="zhRunning" class="mono" data-testid="brain-zh-batch">
            正在翻第 {{ zhBatchIndex }} / {{ zhBatches }} 批
          </span>
        </div>
        <div
          class="progress zh-progress"
          role="progressbar"
          aria-label="译名进度"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-valuenow="zhPercent"
          data-testid="brain-zh-bar"
        >
          <div class="progress-fill" :style="{ width: `${zhPercent}%` }"></div>
        </div>
      </template>
      <p
        v-for="paper in state.status?.failedPapers ?? []"
        :key="paper.paperId"
        class="meta-note is-error"
        :title="paper.error"
        data-testid="brain-failed-paper"
      >
        《{{ paper.title }}》抽取失败
      </p>
      <p v-if="state.error !== ''" class="meta-note is-error" data-testid="brain-error">
        {{ state.error }}
      </p>
      <p v-if="zhNote !== ''" class="meta-note" data-testid="brain-zh-note">补译名：{{ zhNote }}</p>
    </div>
    <div class="cache-actions">
      <label
        class="brain-auto"
        title="打开后导入和打开过的文献在后台自动排队抽取（要调用模型）。关着时只有在知识页 / 脉络页点过「立即抽取」的篇才跑。"
        data-testid="brain-auto"
      >
        <input type="checkbox" :checked="state.auto" @change="toggleAuto()" />
        自动抽取新文献
      </label>
      <!-- 自动生成要点（五期 E-2/F6）：脉络页每一节的小结与要点；与上面那个同一类的 worker 开关。 -->
      <label
        class="brain-auto"
        title="打开文献时在后台给每一节生成小结和要点（要调用模型）。关着时已有的要点照常显示，只有点过「立即抽取」的那一篇生成新的。"
        data-testid="brain-auto-digest"
      >
        <input type="checkbox" :checked="state.autoDigest" @change="toggleAutoDigest()" />
        自动生成要点
      </label>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="brain-pause"
        @click="togglePaused()"
      >
        {{ state.paused ? "继续" : "暂停" }}
      </button>
      <button
        v-if="(state.status?.failed ?? 0) > 0"
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="brain-retry"
        @click="retryFailed()"
      >
        失败重抽全部
      </button>
      <!-- 补中文译名（五期 UX1/G3）：worker 在 Rust 侧翻，这里只读状态、发开 / 关；
           名字都补齐了就不摆这两个控件。 -->
      <button
        v-if="zhRelevant"
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="brain-backfill-zh"
        @click="toggleBackfillZh()"
      >
        {{ zhRunning ? "暂停补译名" : "补中文译名" }}
      </button>
      <span v-if="zhRelevant" class="mono cache-meta" data-testid="brain-zh-progress">
        译名剩 {{ zhPending }}
      </span>
      <span class="mono cache-meta" data-testid="brain-meta">
        {{ state.paused ? "已暂停" : `${percent}%` }}
      </span>
    </div>
  </div>
</template>

<style scoped>
/* 这一行控件放不下时换行：窄版里（设置栏不到 520px）这一行是通栏，控件多于一行宽度时 flex 会去挤
   带 min-width 的「译名剩 N」（实测 1100×800 下 scrollWidth 58 > clientWidth 40）。五期 E-2/F6
   加了第二个开关以后就到了这个宽度，让它换行。 */
.cache-actions {
  flex-wrap: wrap;
  row-gap: 6px;
}

.brain-auto {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-sm, 13px);
  color: var(--fg-2);
  white-space: nowrap;
}

/* 补译名进度：与抽取进度同一套读数行 + 进度条，只是紧挨着上面那根。 */
.zh-progress-line {
  margin-top: 12px;
  margin-bottom: 6px;
}

.zh-progress-line .mono {
  margin-left: 8px;
  color: var(--fg);
  /* 右栏工具箱展开时这一栏很窄：批次标签整段换行，别从「第 2 / 3 批」中间折断。 */
  white-space: nowrap;
}
</style>
