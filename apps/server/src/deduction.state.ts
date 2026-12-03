/**
 * 推理运行时投影（复审 P0 的 A5 方案 A）：
 * 已结案 / 已推出结论**不进 WorldState.attrs**，写 `<dataDir>/deduction/<roomId>.json`。
 *
 * 为什么：`/state` 按 `docs/03` §5.2.5 是权威原值通道，attrs 里的 secret 也会原样下发；
 * 答案一旦进 attrs，玩家用 devtools 就能看到。放运行时投影后，答案只存在于服务端文件 +
 * 审计日志里，前端只拿 `deduction_board`（public，且不含 solutionId）。
 *
 * 丢了怎么办：投影文件缺失/损坏时，从 `<dataDir>/deduction-audit.jsonl` 里
 * `accepted=true` 的判定记录重建「问题 → 解」；结论（facts）由下一次 `link` 重算。
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export interface DeductionProjection {
  /** questionId → solutionId */
  solved: Record<string, string>;
  /** 已推出的结论（fact id） */
  facts: string[];
}

interface AuditLine {
  roomId?: string;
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

  private file(roomId: string): string {
    return path.join(this.dir(), `${roomId}.json`);
  }

  /**
   * 读投影；**没有投影时返回 `undefined`**（不是空对象）——
   * 让调用方回落 attrs 旧写法，否则旧档里已结案的记录会被「空投影」永久遮蔽（复审 #164 B5）。
   * 文件损坏时尝试从审计日志重建；重建不出来也算"没有投影"。
   */
  async load(roomId: string): Promise<DeductionProjection | undefined> {
    try {
      const raw = await readFile(this.file(roomId), "utf8");
      const parsed = JSON.parse(raw) as Partial<DeductionProjection>;
      return {
        solved: parsed.solved && typeof parsed.solved === "object" ? parsed.solved : {},
        facts: Array.isArray(parsed.facts) ? parsed.facts.filter((x): x is string => typeof x === "string") : [],
      };
    } catch {
      const rebuilt = await this.rebuildFromAudit(roomId);
      const empty = Object.keys(rebuilt.solved).length === 0 && rebuilt.facts.length === 0;
      return empty ? undefined : rebuilt;
    }
  }

  /** 从审计旁路日志重建「已结案」；facts 由下一次 link 重算。独立出来便于测试/运维。 */
  async rebuildFromAudit(roomId: string): Promise<DeductionProjection> {
    const solved: Record<string, string> = {};
    try {
      const raw = await readFile(path.join(this.dataDir, "deduction-audit.jsonl"), "utf8");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as AuditLine;
          if (rec.roomId !== roomId || rec.accepted !== true) continue;
          if (rec.verdict?.kind !== "confirmed") continue;
          const q = rec.request?.questionId;
          const s = rec.verdict.solutionId;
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

  async save(roomId: string, projection: DeductionProjection): Promise<void> {
    await mkdir(this.dir(), { recursive: true });
    const target = this.file(roomId);
    const tmp = `${target}.tmp`;
    await writeFile(tmp, JSON.stringify({ schemaVersion: 1, ...projection }), "utf8");
    await rename(tmp, target);
  }
}
