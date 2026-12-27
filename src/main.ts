import { createApp } from "vue";
import "./style.css";
// 阅读器里的标注件（选区浮条、右键菜单、底色、角标、图钉、备注浮层；三期 R4/T5）。
import "./annotations.css";
import App from "./App.vue";
import { initTheme } from "./theme";

// 主题（三期 R4/T1）：同步段先用 localStorage 缓存把 data-theme 摆对（首帧打底），
// 再异步用设置表的权威值校正。见 theme.ts。
void initTheme();

createApp(App).mount("#app");
