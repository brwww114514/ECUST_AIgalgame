import { describe, expect, it } from "vitest";
import { clickToWorld, stepMove } from "./map-click-move.ts";

const bounds = { width: 6000, height: 4500 };

describe("clickToWorld（点击 → 世界坐标）", () => {
  it("相机偏移与缩放都算进去", () => {
    // 视口左上角在客户端 (100,50)，相机在 (1000,800)，缩放 0.85
    const p = clickToWorld(100 + 85, 50 + 170, { left: 100, top: 50 }, { x: 1000, y: 800 }, 0.85, bounds);
    expect(p.x).toBeCloseTo(1100, 5);
    expect(p.y).toBeCloseTo(1000, 5);
  });
  it("点击超出地图边界时被夹到 padding 内", () => {
    const p = clickToWorld(-500, 99999, { left: 0, top: 0 }, { x: 0, y: 0 }, 1, bounds, );
    expect(p.x).toBe(0 + 40);
    expect(p.y).toBe(4500 - 40);
  });
});

describe("stepMove（步进）", () => {
  it("键盘方向：按速度走一步", () => {
    const r = stepMove({ pos: { x: 100, y: 100 }, target: null, dir: { x: 1, y: 0 }, speed: 300, dt: 0.05, bounds });
    expect(r.pos.x).toBeCloseTo(115, 5);
    expect(r.pos.y).toBe(100);
    expect(r.moving).toBe(true);
  });

  it("点击目标：朝目标走并在 stopDistance 内到达", () => {
    let pos = { x: 100, y: 100 };
    const target = { x: 105, y: 100 };
    const r = stepMove({ pos, target, dir: { x: 0, y: 0 }, speed: 300, dt: 0.05, bounds });
    expect(r.arrived).toBe(true);
    expect(r.pos).toEqual(pos);
  });

  it("朝远处目标移动时方向归一化（斜向也不加速）", () => {
    const r = stepMove({ pos: { x: 0, y: 0 }, target: { x: 100, y: 100 }, dir: { x: 0, y: 0 }, speed: 300, dt: 0.05, bounds: { width: 10000, height: 10000, padding: 0 } });
    const dist = Math.hypot(r.pos.x, r.pos.y);
    expect(dist).toBeCloseTo(15, 5);
  });

  it("到达后返回 moving=false（避免原地踏步动画）", () => {
    const pos = { x: 1000, y: 1000 };
    const r = stepMove({ pos, target: { x: 1000, y: 1000 }, dir: { x: 0, y: 0 }, speed: 300, dt: 0.05, bounds });
    expect(r.moving).toBe(false);
    expect(r.arrived).toBe(true);
  });

  it("碰撞：被挡的轴不动，另一轴仍可滑行", () => {
    const blocked = (x: number) => x > 110; // 只挡 x 方向
    const r = stepMove({ pos: { x: 108, y: 100 }, target: { x: 200, y: 300 }, dir: { x: 0, y: 0 }, speed: 300, dt: 0.05, bounds, blocked });
    expect(r.pos.x).toBe(108);
    expect(r.pos.y).toBeGreaterThan(100);
  });

  it("不可达点：两轴都被挡时返回 stalled（组件可放弃目标）", () => {
    const blocked = () => true;
    const r = stepMove({ pos: { x: 100, y: 100 }, target: { x: 300, y: 300 }, dir: { x: 0, y: 0 }, speed: 300, dt: 0.05, bounds, blocked });
    expect(r.moving).toBe(false);
    expect(r.arrived).toBe(false);
    expect(r.stalled).toBe(true);
  });

  it("边界夹取", () => {
    const r = stepMove({ pos: { x: 45, y: 45 }, target: null, dir: { x: -1, y: -1 }, speed: 300, dt: 0.05, bounds });
    expect(r.pos.x).toBe(40);
    expect(r.pos.y).toBe(40);
  });
});