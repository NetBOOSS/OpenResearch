import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import RepoLinksSettings from "../RepoLinksSettings.vue";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  openUrl: vi.fn(),
  writeText: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: mocks.openUrl }));

const GITHUB = "https://github.com/NetBOOSS/OpenResearch";
const GITEE = "https://gitee.com/netboss/OpenResearch";

async function open() {
  const wrapper = mount(RepoLinksSettings, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openUrl.mockResolvedValue(undefined);
  mocks.writeText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: mocks.writeText },
    configurable: true,
  });
});

describe("RepoLinksSettings：设置页的「项目仓库」分区（v0.4.8）", () => {
  it("列出 GitHub 主仓库与 Gitee 镜像的完整地址", async () => {
    const wrapper = await open();
    expect(wrapper.find('[data-testid="repo-row-github"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="repo-row-gitee"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="repo-url-github"]').text()).toBe(GITHUB);
    expect(wrapper.find('[data-testid="repo-url-gitee"]').text()).toBe(GITEE);
    expect(wrapper.find('[data-testid="repo-row-github"] .repo-name').text()).toBe("GitHub");
    expect(wrapper.find('[data-testid="repo-row-gitee"] .repo-name').text()).toBe("Gitee");
    // 两个地址都能一键复制；点地址 / 「打开」走系统浏览器。
    expect(wrapper.find('[data-testid="repo-copy-github"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="repo-copy-gitee"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="repo-open-github"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="repo-open-gitee"]').exists()).toBe(true);
  });

  it("点地址用 Tauri opener 打开（GitHub / Gitee 各调各的地址）", async () => {
    const wrapper = await open();
    await wrapper.find('[data-testid="repo-url-github"]').trigger("click");
    await wrapper.find('[data-testid="repo-url-gitee"]').trigger("click");
    await wrapper.find('[data-testid="repo-open-gitee"]').trigger("click");
    expect(mocks.openUrl.mock.calls).toEqual([[GITHUB], [GITEE], [GITEE]]);
  });

  it("复制：写进剪贴板的是完整地址，各自显示「✓ 已复制」", async () => {
    const wrapper = await open();
    await wrapper.find('[data-testid="repo-copy-github"]').trigger("click");
    await flushPromises();
    expect(mocks.writeText).toHaveBeenCalledWith(GITHUB);
    expect(wrapper.find('[data-testid="repo-copy-result-github"]').text()).toBe("✓ 已复制");
    // 另一项不受影响。
    expect(wrapper.find('[data-testid="repo-copy-result-gitee"]').exists()).toBe(false);

    await wrapper.find('[data-testid="repo-copy-gitee"]').trigger("click");
    await flushPromises();
    expect(mocks.writeText).toHaveBeenLastCalledWith(GITEE);
    expect(wrapper.find('[data-testid="repo-copy-result-gitee"]').text()).toBe("✓ 已复制");
  });

  it("剪贴板写不进去 / 没有剪贴板：显示「✗ 复制失败」", async () => {
    mocks.writeText.mockRejectedValue(new Error("denied"));
    const wrapper = await open();
    await wrapper.find('[data-testid="repo-copy-github"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="repo-copy-result-github"]').text()).toBe("✗ 复制失败");

    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    await wrapper.find('[data-testid="repo-copy-gitee"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="repo-copy-result-gitee"]').text()).toBe("✗ 复制失败");
  });

  it("地址按字符断行、窄版地址独占一行：不横向溢出", () => {
    const source = readFileSync(
      resolve(process.cwd(), "src/components/settings/RepoLinksSettings.vue"),
      "utf8",
    );
    expect(source).toContain("overflow-wrap: anywhere");
    expect(source).toContain("word-break: break-all");
    expect(source).toContain("@container settings (max-width: 519px)");
    // 窄版：地址独占一行（url 跨两列），按钮仍在标签那行靠右。
    expect(source).toMatch(/grid-template-areas:\s*"label actions"\s*"url url"/u);
  });
});
