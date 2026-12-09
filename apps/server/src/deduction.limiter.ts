/**
 * 指控频控（#164 I1）：冷却 + 每小时上限（每次指控最多触发 3 次判定模型调用）。
 * 从 deduction.service.ts 拆出，保证单文件 ≤300 行（#166 复审 P2-8）。
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

const ACCUSE_COOLDOWN_MS = 4_000;
const ACCUSE_PER_HOUR = 12;

/** 每房间的指控频控状态；落盘到 <dataDir>/deduction-limits.json，重启/多进程重启后仍有效 */
export interface RoomLimit {
  /** 上次成功指控时间戳（冷却用） */
  last: number;
  /** 当前小时窗口起点 */
  windowStart: number;
  /** 当前窗口内已成功次数 */
  count: number;
}

const LIMIT_FILE = "deduction-limits.json";
const LIMIT_STALE_MS = 2 * 3_600_000;

/**
 * 指控频控（#164 I1）：
 * - `check()` **只读**：失败/中断的请求不消耗次数；
 * - `commit()` 只在动作真的执行后记账（冷却 + 小时计数）；
 * - 落盘用 tmp + fsync + rename 原子写，避免进程被杀时留下半截 JSON。
 */
export class AccuseLimiter {
  private readonly state = new Map<string, RoomLimit>();
  private loaded = false;

  constructor(private readonly file: string | undefined) {}

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.file) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, RoomLimit>;
      for (const [roomId, v] of Object.entries(raw)) {
        if (v && typeof v.last === "number" && typeof v.windowStart === "number" && typeof v.count === "number") {
          this.state.set(roomId, v);
        }
      }
    } catch {
      // 坏文件/首次运行：从空状态开始
    }
  }

  private save(): void {
    if (!this.file) return;
    const now = Date.now();
    for (const [roomId, v] of this.state) if (now - v.last > LIMIT_STALE_MS) this.state.delete(roomId);
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const fd = openSync(tmp, "w");
      try {
        writeSync(fd, JSON.stringify(Object.fromEntries(this.state)));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.file);
    } catch {
      // 落盘失败只影响跨重启有效性，不阻断本次判定
    }
  }

  /** 只读检查：返回 null = 放行；不改变任何计数（失败路径不会白扣次数）。 */
  check(roomId: string, now: number): { code: string; message: string } | null {
    this.load();
    const last = this.state.get(roomId)?.last ?? 0;
    const waitMs = ACCUSE_COOLDOWN_MS - (now - last);
    if (waitMs > 0) {
      return { code: "E_RATE_LIMITED", message: `推理板刚处理过，${Math.ceil(waitMs / 1000)} 秒后再试` };
    }
    const cur = this.state.get(roomId);
    if (cur && now - cur.windowStart <= 3_600_000 && cur.count >= ACCUSE_PER_HOUR) {
      return { code: "E_RATE_LIMITED", message: "这一小时内的指控次数用完了，过一会儿再来" };
    }
    return null;
  }

  /** 动作真的执行后记账：冷却起点 + 当前窗口计数（跨窗口自动重置）。 */
  commit(roomId: string, now: number): void {
    this.load();
    const cur = this.state.get(roomId);
    if (!cur || now - cur.windowStart > 3_600_000) {
      this.state.set(roomId, { last: now, windowStart: now, count: 1 });
    } else {
      this.state.set(roomId, { last: now, windowStart: cur.windowStart, count: cur.count + 1 });
    }
    this.save();
  }
}

/** 频控状态落盘目录（缺省则只在内存里生效） */
export function createAccuseLimiter(dataDir: string | undefined): AccuseLimiter {
  return new AccuseLimiter(dataDir ? join(dataDir, LIMIT_FILE) : undefined);
}
