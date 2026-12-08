/**
 * 推理判定的审计旁路日志（P2）。
 *
 * 为什么是旁路：判定审计只用于"为什么这么判"的追溯，不参与世界状态、不参与重放，
 * 所以不进 EventLog / WorldState（与 admin-log 同类）。
 * 落点：`<dataDir>/deduction-audit.jsonl`，一行一条 JudgeAuditRecord（含三票明细）。
 */
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { JudgeAuditRecord } from "../../../content/modules/deduction/judge.ts";

export function deductionAuditPath(dataDir: string): string {
  return path.join(dataDir, "deduction-audit.jsonl");
}

/** 同一文件的 append 串行队列（#165 遗留：审计 append 无串行，坏行会破坏重建） */
const appendChains = new Map<string, Promise<unknown>>();

/**
 * 记录"判定已真正落库"的提交标记。恢复时只认这类记录：
 * JudgeAuditRecord 的 accepted=true 只代表判定通过，Arbiter 写入可能失败（#166 review P1）。
 */
export function appendDeductionCommit(
  dataDir: string,
  rec: { roomId: string; actorId?: string; questionId: string; solutionId: string },
): Promise<void> {
  const file = deductionAuditPath(dataDir);
  const line = JSON.stringify({ type: "commit", at: Date.now(), ...rec }) + "\\n";
  const prev = appendChains.get(file) ?? Promise.resolve();
  const next = prev.then(async () => {
    await mkdir(path.dirname(file), { recursive: true });
    await appendFile(file, line, "utf8");
  }).catch(() => undefined).finally(() => {
    if (appendChains.get(file) === next) appendChains.delete(file);
  });
  appendChains.set(file, next);
  return next as Promise<void>;
}

/**
 * 幂等安装：重复调用只是覆盖 sink（测试里可反复装）。
 *
 * 这里用**动态 import**：内容模块（content/）属于可热改的数据层，
 * 一旦它有语法错误，静态 import 会让整个服务起不来；动态 import + catch
 * 则退化成"没有审计"，服务照常运行（与 ModuleHost 的 fault-soft 一致）。
 */
export function installDeductionAudit(dataDir: string): void {
  const file = deductionAuditPath(dataDir);
  void (async () => {
    try {
      const mod = await import("../../../content/modules/deduction/module.ts");
      let ready: Promise<unknown> | undefined;
      mod.setDeductionAuditSink((r: JudgeAuditRecord) => {
        ready ??= mkdir(path.dirname(file), { recursive: true });
        void ready
          .then(() => appendFile(file, `${JSON.stringify(r)}\n`, "utf8"))
          .catch(() => undefined); // 审计写失败不影响判定结果
      });
    } catch (e) {
      console.warn("[deduction] 审计未安装（内容模块不可用），判定照常：", e instanceof Error ? e.message : e);
    }
  })();
}
