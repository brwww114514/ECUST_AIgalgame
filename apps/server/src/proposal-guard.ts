/**
 * proposal-guard：模型提案的唯一丢弃层（复审 P0 / M4 前置）。
 *
 * 为什么必须在这一层：
 * - `turn.llm.ts` 从 `res.raw` 解析出 proposals，`entity.create` / `attr.set` 进 Arbiter 时
 *   只校验结构、不校验来源（`reality.ts` 在正常回合 `kind=null` 时全放行）；
 * - 模块提案与模型提案在**同一个** `Arbiter.apply` 批里合并（cause=turn），
 *   所以在 Arbiter 层按 cause 过滤会误伤 `trade`/`study` 的合法 `entity.create`；
 * - 因此只能包 `LlmPort`：模型输出是唯一需要「一律丢弃」的入口。
 *
 * 受保护属性表在 `content/registry/protected-attrs.json`（数据驱动，不在代码里写死键名）。
 */
import { readFileSync } from "node:fs";
import type { LlmPort } from "../../../packages/shared/src/contract/types.ts";

/** 单条被丢弃的模型提案（用于审计/日志，不进世界状态） */
export interface GuardDrop {
  op: string;
  reason: "entity.create" | "protected-attr";
  key?: string;
}

const MAX_RAW = 200_000;

/** 读受保护属性表；坏文件直接 throw（启动期失败，好过带病运行） */
export function loadProtectedKeys(file: string): Set<string> {
  const raw = readFileSync(file, "utf8");
  const parsed = JSON.parse(raw) as { keys?: unknown };
  const keys = Array.isArray(parsed.keys) ? parsed.keys.filter((k): k is string => typeof k === "string") : [];
  if (keys.length === 0) throw new Error(`${file}: protected keys 为空`);
  return new Set(keys);
}

/**
 * 过滤模型输出里的 `proposals`：
 * 1. `entity.create` 一律丢弃（M4：回合内 LLM 不得新建实体）；
 * 2. 写受保护属性（`story_*` / `deduction_*` / `access_*` 等）的 `attr.set`/`attr.delta` 丢弃（M5）；
 * 3. 其余提案原样保留（narrative/dialogue/memory 字段完全不动）。
 */
export function sanitizeModelPayload(
  payload: unknown,
  protectedKeys: ReadonlySet<string>,
): { payload: unknown; dropped: GuardDrop[] } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { payload, dropped: [] };
  const obj = payload as Record<string, unknown>;
  const proposals = obj["proposals"];
  if (!Array.isArray(proposals)) return { payload, dropped: [] };

  const kept: unknown[] = [];
  const dropped: GuardDrop[] = [];
  for (const p of proposals) {
    const op = (p as { op?: unknown } | null)?.op;
    if (op === "entity.create") {
      dropped.push({ op: "entity.create", reason: "entity.create" });
      continue;
    }
    const key = (p as { args?: { key?: unknown } } | null)?.args?.key;
    if ((op === "attr.set" || op === "attr.delta") && typeof key === "string" && protectedKeys.has(key)) {
      dropped.push({ op, reason: "protected-attr", key });
      continue;
    }
    kept.push(p);
  }
  if (dropped.length === 0) return { payload, dropped };
  return { payload: { ...obj, proposals: kept }, dropped };
}

/** 容错取 JSON 对象：模型常带围栏/前后缀；取首尾大括号之间 */
function parseRawObject(raw: unknown): unknown {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_RAW) return undefined;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

/**
 * 包一层 LlmPort：只在**确有丢弃**时重写 `raw`/`json`，其余情况原样返回
 * （避免无谓地改动模型原文，影响既有解析/日志）。
 */
export function guardLlm(
  llm: LlmPort,
  protectedKeys: ReadonlySet<string>,
  onDrop?: (dropped: GuardDrop[]) => void,
): LlmPort {
  return {
    async chat(req) {
      const res = await llm.chat(req);
      const source = res.json === undefined ? parseRawObject(res.raw) : res.json;
      const { payload, dropped } = sanitizeModelPayload(source, protectedKeys);
      if (dropped.length === 0) return res;
      onDrop?.(dropped);
      const raw = JSON.stringify(payload);
      return { ...res, raw, ...(res.json === undefined ? {} : { json: payload }) };
    },
  };
}
