/**
 * P3S「译文排版保真」spike 页入口（实验页，不属于应用本体）。
 * 只有开发服务器经仓库根的 layout-spike.html 加载；构建产物不含它。
 */
import { createApp } from "vue";
import "../style.css";
import LayoutSpike from "./LayoutSpike.vue";

createApp(LayoutSpike).mount("#app");
