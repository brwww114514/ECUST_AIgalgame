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
