/**
 * 3D 图模块的替身（科研大脑两个视图的悬停卡片用例用）：记下每个实例的
 * onHover / onSelect，用例直接调它们，不用真 WebGL。`fails` 置真时构造函数抛错——
 * 与 jsdom 里真模块起不来时一个样子（错误行的用例靠它）。
 */
import type { SpkNode } from "../graph3d";

export type HoverHandler = (node: SpkNode | null, x: number, y: number) => void;

class FakeGraph {
  onHover: HoverHandler | null = null;
  onSelect: ((node: SpkNode | null) => void) | null = null;

  constructor() {
    if (graphFake.fails) {
      throw new Error("WebGL 不可用");
    }
    graphFake.instances.push(this);
  }

  useStripedMultiNodes(): void {}
  applyPalette(): void {}
  nodeDegree(): number {
    return 2;
  }
  incidentLinks(): { other: string; predicate: string }[] {
    return [{ other: "Transformer", predicate: "基于" }];
  }
  focusNeighborhood(): { nodes: number; links: number } {
    return { nodes: 3, links: 2 };
  }
  dispose(): void {}
}

export const graphFake = {
  fails: true,
  instances: [] as FakeGraph[],
  /** 每个用例开头复位：缺省「起不来」，要用图的用例传 false。 */
  reset(fails = true): void {
    graphFake.fails = fails;
    graphFake.instances = [];
  },
  KgGraph: FakeGraph,
};
