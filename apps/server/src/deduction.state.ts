/**
 * 推理运行时投影（复审 P0 的 A5 方案 A）：
 * 已结案 / 已推出结论**不进 WorldState.attrs**，写
 * `<dataDir>/deduction/<roomId>/<actorId>.json`（按玩家隔离，#164 I2）。
 *
 * 为什么：`/state` 按 `docs/03` §5.2.5 是权威原值通道，attrs 里的 secret 也会原样下发；
 * 答案一旦进 attrs，玩家用 devtools 就能看到。放运行时投影后，答案只存在于服务端文件 +
 * 审计日志里，前端只拿 `deduction_board`（public，且不含 solutionId）。
 *
 * 丢了怎么办：
 * 1. 旧版房间级文件（`<dataDir>/deduction/<roomId>.json`）存在时自动迁移到玩家级；
 * 2. 否则从 `<dataDir>/deduction-audit.jsonl` 里 `accepted=true` 的判定记录重建「问题→解」
 *    （按 roomId + actorId 过滤；早期没有 actorId 的记录视为同一玩家，兼容旧档）；
 * 3. 结论（facts）由下一次 `link` 重算。
 */
import { mkdir, open, readFile, readdir, rename } from "node:fs/promises";
import path from "node:path";

export interface DeductionProjection {
  /** questionId → solutionId */
  solved: Record<string, string>;
  /** 已推出的结论（fact id） */
  facts: string[];
}

interface AuditLine {
  /** "commit" = 判定结果已真正经 Arbiter 落库（恢复唯一可信来源） */
  type?: string;
  roomId?: string;
  actorId?: string;
  questionId?: string;
  solutionId?: string;
  accepted?: boolean;
  judgeId?: string;
  request?: { questionId?: string };
  verdict?: { kind?: string; solutionId?: string };
}

export class DeductionStateStore {
  constructor(private readonly dataDir: string) {}

  private dir(): string {
    return path.join(this.dataDir, "deduction");
  }

  private file(roomId: string, actorId: string): string {
    return path.join(this.dir(), roomId, `${actorId}.json`);
  }

  /** 旧版房间级投影（A5 首版曾按 room 存；读到就迁移到玩家级） */
  private legacyFile(roomId: string): string {
    return path.join(this.dir(), `${roomId}.json`);
  }

  /**
   * 读投影；**没有投影时返回 `undefined`**（不是空对象）——
   * 让调用方回落 attrs 旧写法，否则旧档里已结案的记录会被「空投影」永久遮蔽（#164 B5）。
   */
  async load(roomId: string, actorId: string): Promise<DeductionProjection | undefined> {
    const direct = await this.readFile(this.file(roomId, actorId));
    if (direct) return direct;
    const legacy = await this.readFile(this.legacyFile(roomId));
    if (legacy) {
      // 迁移：房间级 → 玩家级（链内合并：并发已写入的玩家级数据优先，不被旧文件覆盖）
      return this.update(
        roomId,
        actorId,
        (current) => ({
          solved: { ...legacy.solved, ...current.solved },
          facts: current.facts.length > 0 ? current.facts : legacy.facts,
        }),
        legacy,
      );
    }
    const rebuilt = await this.rebuildFromAudit(roomId, actorId);
    const empty = Object.keys(rebuilt.solved).length === 0 && rebuilt.facts.length === 0;
    return empty ? undefined : rebuilt;
  }

  private async readFile(file: string): Promise<DeductionProjection | undefined> {
    try {
      const raw = await readFile(file, "utf8");
      const parsed = JSON.parse(raw) as Partial<DeductionProjection>;
      return {
        solved: parsed.solved && typeof parsed.solved === "object" ? parsed.solved : {},
        facts: Array.isArray(parsed.facts) ? parsed.facts.filter((x): x is string => typeof x === "string") : [],
      };
    } catch {
      return undefined;
    }
  }

  /** 列出房间内所有玩家的投影（导出归档用；按 actorId 键）。 */
  async list(roomId: string): Promise<Record<string, DeductionProjection>> {
    const out: Record<string, DeductionProjection> = {};
    let names: string[] = [];
    try {
      names = await readdir(path.join(this.dir(), roomId));
    } catch {
      return out;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const actorId = name.slice(0, -".json".length);
      const parsed = await this.readFile(path.join(this.dir(), roomId, name));
      if (parsed) out[actorId] = parsed;
    }
    return out;
  }
  /** 从审计旁路日志重建「已结案」；facts 由下一次 link 重算。独立出来便于测试/运维。 */
  async rebuildFromAudit(roomId: string, actorId: string): Promise<DeductionProjection> {
    const solved: Record<string, string> = {};
    try {
      const raw = await readFile(path.join(this.dataDir, "deduction-audit.jsonl"), "utf8");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as AuditLine;
          // #166 review P1：只认「已提交」标记。accepted=true 只代表判定通过，
          // 判定后的 Arbiter 写入可能因并发/存储失败而没有落库，不能据此恢复成已结案。
          if (rec.type !== "commit") continue;
          if (rec.roomId !== roomId) continue;
          // actorId 缺失 = 早期记录（单玩家房间），按兼容处理
          if (rec.actorId !== undefined && rec.actorId !== actorId) continue;
          const q = rec.questionId;
          const s = rec.solutionId;
          if (q && s) solved[q] = s;
        } catch {
          // 坏行跳过，不影响其余记录
        }
      }
    } catch {
      // 没有审计文件：从空投影开始
    }
    return { solved, facts: [] };
  }

  /** 每房间/玩家一条写链：所有对投影的读-改-写都在链内串行（#164 B6 / #165 P1-1） */
  private readonly writeChains = new Map<string, Promise<unknown>>();

  private async enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeChains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => gate);
    this.writeChains.set(key, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.writeChains.get(key) === chain) this.writeChains.delete(key);
    }
  }

  /** 唯一 tmp + fsync + rename：断电/崩溃后不会留下"文件名对、内容空"的投影 */
  private async writeAtomic(target: string, projection: DeductionProjection): Promise<void> {
    await mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const body = JSON.stringify({ schemaVersion: 1, ...projection });
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(body, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, target);
  }

  /** 整份覆盖（导入归档等一次性写入用；运行期请用 update） */
  async save(roomId: string, actorId: string, projection: DeductionProjection): Promise<void> {
    await this.enqueue(`${roomId}/${actorId}`, () => this.writeAtomic(this.file(roomId, actorId), projection));
  }

  /**
   * 链内「读当前 → 合并 → 写」：运行期唯一写入路径（#165 P1-1）。
   * 不能用请求开头读到的 previous 直接覆盖——并发 board/link/accuse 会互相丢更新。
   * `fallback` 仅在没有文件时使用（旧档迁移/首次写入）；合并后为空则不写盘（见 #164 B5）。
   */
  async update(
    roomId: string,
    actorId: string,
    mutate: (current: DeductionProjection) => DeductionProjection,
    fallback?: DeductionProjection,
  ): Promise<DeductionProjection> {
    return this.enqueue(`${roomId}/${actorId}`, async () => {
      const target = this.file(roomId, actorId);
      const current = (await this.readFile(target)) ?? fallback ?? { solved: {}, facts: [] };
      const next = mutate(current);
      const merged: DeductionProjection = { solved: { ...current.solved, ...next.solved }, facts: next.facts };
      if (Object.keys(merged.solved).length === 0 && merged.facts.length === 0) return merged;
      await this.writeAtomic(target, merged);
      return merged;
    });
  }
}
