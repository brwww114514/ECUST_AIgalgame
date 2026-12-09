import { describe, expect, it } from "vitest";
import { stepMove, shouldAbandonTarget } from "./map-click-move.ts";

const bounds = { width: 6000, height: 4500 };

describe("点击移动补充用例（#166 复审 P3）", () => {
  it("连续点击改目标：方向立即转向新目标", () => {
    const first = stepMove({ pos: { x: 100, y: 100 }, target: { x: 300, y: 100 }, dir: { x: 0, y: 0 }, speed: 300, dt: 0.05, bounds });
    expect(first.dir.x).toBeCloseTo(1, 5);
    const second = stepMove({ pos: first.pos, target: { x: 100, y: 300 }, dir: { x: 0, y: 0 }, speed: 300, dt: 0.05, bounds });
    expect(Math.abs(second.dir.x)).toBeLessThan(0.1);
    expect(second.dir.y).toBeCloseTo(1, 2);
  });

  it("不可达点：20 帧内保留目标、超过阈值放弃", () => {
    expect(shouldAbandonTarget(0)).toBe(false);
    expect(shouldAbandonTarget(20)).toBe(false);
    expect(shouldAbandonTarget(21)).toBe(true);
    expect(shouldAbandonTarget(5, 3)).toBe(true);
  });
});