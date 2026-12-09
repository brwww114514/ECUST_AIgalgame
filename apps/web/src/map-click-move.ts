/**
 * 点击移动（P2）：把"点哪走哪"的坐标换算与步进抽成纯函数，组件只负责读 ref / 写 DOM。
 *
 * 为什么抽纯函数：地图主循环里不允许 setState（CampusMap 顶部注释），
 * 定时/步进逻辑埋进 rAF 闭包后只能靠真人走查（见 AGENTS §13.3）。
 */
export interface Point {
  x: number;
  y: number;
}

export interface ClickBounds {
  width: number;
  height: number;
  padding?: number;
}

/** 客户端坐标 → 世界坐标（相机 cam 以世界单位记录，SCALE 是地图缩放倍率） */
export function clickToWorld(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number },
  cam: Point,
  scale: number,
  bounds: ClickBounds,
): Point {
  const padding = bounds.padding ?? 40;
  return {
    x: clamp(cam.x + (clientX - rect.left) / scale, padding, bounds.width - padding),
    y: clamp(cam.y + (clientY - rect.top) / scale, padding, bounds.height - padding),
  };
}

export interface StepOptions {
  pos: Point;
  /** 点击目标；为 null 时用 dir（键盘方向） */
  target: Point | null;
  /** 键盘方向，未按键时为 (0,0) */
  dir: Point;
  speed: number;
  dt: number;
  bounds: { width: number; height: number; padding?: number };
  /** 碰撞：返回 true 表示该点不可走（分轴检测，撞墙可沿墙滑动） */
  blocked?: (x: number, y: number) => boolean;
  /** 距离目标小于它就算到达（默认 8 世界单位） */
  stopDistance?: number;
}

export interface StepResult {
  pos: Point;
  moving: boolean;
  /** 本次移动后是否到达点击目标（键盘移动恒为 false） */
  arrived: boolean;
  /** 有目标但两轴都被挡住、没能位移（组件可连续计数后放弃目标） */
  stalled: boolean;
  /** 归一化后的实际移动方向；(0,0) 表示没动 */
  dir: Point;
}

export function stepMove(opts: StepOptions): StepResult {
  const padding = opts.bounds.padding ?? 40;
  const minX = padding;
  const maxX = opts.bounds.width - padding;
  const minY = padding;
  const maxY = opts.bounds.height - padding;

  let unit: Point = { x: 0, y: 0 };
  if (opts.dir.x !== 0 || opts.dir.y !== 0) {
    const len = Math.hypot(opts.dir.x, opts.dir.y);
    unit = { x: opts.dir.x / len, y: opts.dir.y / len };
  } else if (opts.target) {
    const dx = opts.target.x - opts.pos.x;
    const dy = opts.target.y - opts.pos.y;
    const dist = Math.hypot(dx, dy);
    if (dist <= (opts.stopDistance ?? 8)) {
      return { pos: opts.pos, moving: false, arrived: true, stalled: false, dir: { x: 0, y: 0 } };
    }
    unit = { x: dx / dist, y: dy / dist };
  }

  if (unit.x === 0 && unit.y === 0) {
    return { pos: opts.pos, moving: false, arrived: false, stalled: false, dir: { x: 0, y: 0 } };
  }

  const step = opts.speed * Math.max(0, Math.min(opts.dt, 0.05));
  let nx = clamp(opts.pos.x + unit.x * step, minX, maxX);
  let ny = clamp(opts.pos.y + unit.y * step, minY, maxY);
  if (opts.blocked) {
    // 分轴：撞墙时只停下被挡的那一轴，另一轴仍可滑行
    if (opts.blocked(nx, opts.pos.y)) nx = opts.pos.x;
    if (opts.blocked(nx, ny)) ny = opts.pos.y;
  }
  const moved = nx !== opts.pos.x || ny !== opts.pos.y;
  return {
    pos: { x: nx, y: ny },
    moving: moved,
    arrived: false,
    stalled: !moved && Boolean(opts.target),
    dir: moved ? unit : { x: 0, y: 0 },
  };
}

/** 不可达点：连续 stalled 帧数超过阈值就放弃目标（默认 20 帧 ≈ 0.33s） */
export function shouldAbandonTarget(stalledFrames: number, threshold = 20): boolean {
  return stalledFrames > threshold;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}
