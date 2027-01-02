import { globalIgnores } from "eslint/config";
import { defineConfigWithVueTs, vueTsConfigs } from "@vue/eslint-config-typescript";
import pluginVue from "eslint-plugin-vue";
import skipFormatting from "@vue/eslint-config-prettier/skip-formatting";

export default defineConfigWithVueTs(
  {
    name: "app/files-to-lint",
    files: ["**/*.{ts,mts,tsx,vue}"],
  },
  globalIgnores([
    "**/dist/**",
    "**/dist-ssr/**",
    "**/coverage/**",
    "src-tauri/target/**",
    "src-tauri/gen/**",
    "src-tauri/resources/**",
    ".tmp/**",
    // Playwright 冒烟调试时落在仓库根的快照与脚本副本，不是要 lint 的源码
    ".playwright-mcp/**",
    // OpenDesign 交付的设计原型，不是要 lint 的源码
    "prototype/**",
  ]),
  pluginVue.configs["flat/recommended"],
  vueTsConfigs.recommended,
  skipFormatting,
);
