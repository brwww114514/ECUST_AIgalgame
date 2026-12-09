/**
 * 推理模块的案卷状态/运行时投影读写（从 module.ts 拆出，保证单文件 ≤300 行，#166 复审 P2-8）。
 * 只做纯读取与 Proposal 生成；写入仍由 Arbiter 裁决。
 */
import { z } from "zod";
import caseJson from "../../deduction/case_blank_page.json" with { type: "json" };
import type { ModuleContext, ModuleOutcome, Proposal } from "../../../packages/shared/src/contract/types.ts";
import type { CaseFile } from "./judge.ts";

const BY = "mod.deduction";
const KEY_EVIDENCE = "deduction_evidence";
const KEY_FACTS = "deduction_facts";
const KEY_SOLVED = "deduction_solved";
const KEY_BOARD = "deduction_board";

export type EvidenceSource = { plot: string; leak: number; evidence: string };
export type CaseFactWithHint = CaseFile["facts"][number] & { hint?: string };
const CASE = caseJson as unknown as CaseFile & { sources?: EvidenceSource[]; facts: CaseFactWithHint[] };

export function csv(v: unknown): string[] {
  const s = typeof v === "string" ? v : "";
  return s
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
}

export type Holdings = { evidence: string[]; facts: string[] };

/**
 * 从 investigate 留下的标记实体里读「已经查到哪些 leak」：
 * 标记实体 tags 形如 investigate / plot:<id> / actor:<id> / leaks:0,2。
 * 这里只读、不写——所以 investigate 不需要知道推理模块的存在（解耦）。
 */
function evidenceFromMarkers(ctx: ModuleContext, playerId: string): string[] {
  const sources = CASE.sources ?? [];
  if (sources.length === 0) return [];
  const found: string[] = [];
  for (const entity of Object.values(ctx.state.entities)) {
    if (entity.tombstonedAt || !entity.tags.includes("investigate")) continue;
    if (!entity.tags.includes(`actor:${playerId}`)) continue;
    const plotId = entity.tags.find((t) => t.startsWith("plot:"))?.slice("plot:".length);
    const leaksTag = entity.tags.find((t) => t.startsWith("leaks:"))?.slice("leaks:".length) ?? "";
    if (!plotId) continue;
    const leaks = new Set(
      leaksTag
        .split(",")
        .filter((x) => /^\d+$/.test(x))
        .map(Number),
    );
    for (const s of sources) {
      if (s.plot === plotId && leaks.has(s.leak) && !found.includes(s.evidence)) found.push(s.evidence);
    }
  }
  return found;
}

/**
 * 运行时投影（A5 方案 A）：已结案/已推结论由服务端放在 `<dataDir>/deduction/<roomId>/<actorId>.json`，
 * 不进 `WorldState.attrs`（`/state` 原值通道看不到答案）。
 * 模块通过工具参数拿到它，处理完用 `ModuleOutcome.data` 交回；没有投影时只把旧档 attrs 作为**只读**迁移来源。
 */
export interface DeductionCaseState {
  solved?: Record<string, string>;
  facts?: string[];
}

export const CaseStateSchema = z
  .object({
    solved: z.record(z.string(), z.string()).optional(),
    facts: z.array(z.string()).optional(),
  })
  .strict();

/** 端点首调用允许从旧档 attrs 只读迁移（与 caseState 一起从工具参数取） */
export function migrateLegacyFrom(raw: unknown): boolean {
  return (raw as { migrateLegacy?: unknown } | null)?.migrateLegacy === true;
}

export function caseStateFrom(raw: unknown): DeductionCaseState | undefined {
  const parsed = CaseStateSchema.safeParse((raw as { caseState?: unknown } | null)?.caseState);
  return parsed.success ? parsed.data : undefined;
}

export function holdingsOf(ctx: ModuleContext, playerId: string, caseState?: DeductionCaseState, migrateLegacy = false): Holdings {
  // 线索 = 手动发放（属性）+ 调查标记（investigate 产出），两边取并集
  const manual = csv(ctx.query.attr(playerId, KEY_EVIDENCE));
  const fromMarkers = evidenceFromMarkers(ctx, playerId);
  return {
    evidence: [...manual, ...fromMarkers.filter((id) => !manual.includes(id))],
    // 结论优先取自运行时投影（A5）；无投影时回落 attrs；migrateLegacy 时把旧档 attrs 并进来（只读）
    facts: caseState
      ? migrateLegacy
        ? [...new Set([...(caseState.facts ?? []), ...csv(ctx.query.attr(playerId, KEY_FACTS))])]
        : caseState.facts ?? []
      : csv(ctx.query.attr(playerId, KEY_FACTS)),
  };
}

export function setAttr(playerId: string, key: string, value: string, reason: string): Proposal {
  return { op: "attr.set", args: { entityId: playerId, key, value }, reason, by: BY };
}

export function nameOf(id: string): string {
  return (
    CASE.evidence.find((e) => e.id === id)?.name ??
    CASE.facts.find((f) => f.id === id)?.name ??
    CASE.questions.flatMap((q) => q.answers).find((c) => c.id === id)?.label ??
    id
  );
}

export function ok(facts: string[], proposals: Proposal[] = [], data?: unknown): ModuleOutcome {
  return { ok: true, proposals, facts, ...(data === undefined ? {} : { data }) };
}

export function fail(message: string): ModuleOutcome {
  return { ok: false, proposals: [], error: { code: "E_SCHEMA_INVALID", message } };
}

/** 已结案映射：投影优先，否则读 attrs（含旧存档 solutionId 写法） */
export function solvedOf(ctx: ModuleContext, playerId: string, caseState?: DeductionCaseState, migrateLegacy = false): Map<string, string> {
  if (!caseState) return solvedMap(ctx.query.attr(playerId, KEY_SOLVED));
  const map = new Map(Object.entries(caseState.solved ?? {}));
  // 只读迁移：端点首调用时把旧档 attrs 里的已结案并进来，但**不写回 attrs**
  if (migrateLegacy) for (const [q, s] of solvedMap(ctx.query.attr(playerId, KEY_SOLVED))) if (!map.has(q)) map.set(q, s);
  return map;
}


/**
 * 把看板快照写进 `deduction_board`（public 属性）：
 * 前端只从 /state 读一次就能渲染卡片，不需要为看板单开 HTTP 端点（避免动契约）。
 */
export function syncBoard(ctx: ModuleContext, playerId: string, h: Holdings, solvedMapArg?: Map<string, string>): Proposal[] {
  // 快照只给「已解开哪几题」（questionId），不给 solutionId：
  // /state 是原值通道，board 是 public，写 solutionId 等于把答案下发（A5）
  const solved = [...(solvedMapArg ?? solvedMap(ctx.query.attr(playerId, KEY_SOLVED))).keys()];
  const snapshot = {
    caseId: CASE.caseId,
    title: CASE.title,
    questions: CASE.questions.map((q) => ({ id: q.id, text: q.text, answers: q.answers })),
    // 兼容旧前端：所有答案的并集（新前端按题分组，用 questions[].answers）
    candidates: CASE.questions.flatMap((qq) => qq.answers),
    evidence: h.evidence.map((id) => ({ id, name: nameOf(id) })),
    facts: h.facts.map((id) => ({ id, name: nameOf(id) })),
    solved,
  };
  const json = JSON.stringify(snapshot);
  if (ctx.query.attr(playerId, KEY_BOARD) === json) return [];
  return [setAttr(playerId, KEY_BOARD, json, "推理板快照")];
}


/** 已结案 → Map<questionId, solutionId>；兼容旧存档里只有 solutionId 的写法 */
function solvedMap(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of csv(raw)) {
    const idx = entry.indexOf(":");
    if (idx > 0) {
      out.set(entry.slice(0, idx), entry.slice(idx + 1));
      continue;
    }
    const sol = CASE.solutions.find((s) => s.id === entry);
    if (sol) out.set(sol.question, entry);
  }
  return out;
}


