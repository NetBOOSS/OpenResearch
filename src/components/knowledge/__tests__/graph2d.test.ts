import { describe, expect, it } from "vitest";
import { distanceToSegment, pickNearestEdge } from "../graph2d";

function edge(key: string, source: { x: number; y: number }, target: { x: number; y: number }) {
  return {
    key,
    sourceNode: { screenX: source.x, screenY: source.y },
    targetNode: { screenX: target.x, screenY: target.y },
  };
}

describe("graph2d 边命中", () => {
  it("点到线段距离按投影夹取，端点外也算端点距离", () => {
    expect(distanceToSegment(0, 0, -10, 0, 10, 0)).toBe(0);
    expect(distanceToSegment(0, 5, -10, 0, 10, 0)).toBe(5);
    expect(distanceToSegment(20, 0, -10, 0, 10, 0)).toBe(10);
  });

  it("细边命中区有 6px 容差，超过阈值不选中", () => {
    const horizontal = edge("a", { x: -100, y: 0 }, { x: 100, y: 0 });
    expect(pickNearestEdge([horizontal], 0, 5)).toBe(horizontal);
    expect(pickNearestEdge([horizontal], 0, 7)).toBeNull();
  });

  it("交叉边距离几乎并列时优先更短的边，降低长边误命中", () => {
    const long = edge("long", { x: -100, y: 0 }, { x: 100, y: 0 });
    const short = edge("short", { x: 0, y: -10 }, { x: 0, y: 10 });
    expect(pickNearestEdge([long, short], 0, 0)?.key).toBe("short");
    expect(pickNearestEdge([long, short], 20, 0)?.key).toBe("long");
  });
});
