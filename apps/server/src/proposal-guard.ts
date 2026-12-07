/**
 * proposal-guard：模型提案的唯一丢弃层（复审 P0 / M4 前置）。
 *
 * 为什么必须在这一层：
 * - `turn.llm.ts` 从 `res.raw` 解析 proposals，`entity.create` / `attr.set` 进 Arbiter 时
 *   只校验结构、不校验来源（`reality.ts` 在正常回合 `kind=null` 时全放行）；
 * - 模块提案与模型提案在**同一个** `Arbiter.apply` 批里合并（cause=turn）；
 * - 因此只能包 `LlmPort`：模型输出是唯一需要「一律丢弃」的入口。
 *
 * 关键约束（复审 #164 B1/B2）：
 * 1. **解析必须与引擎等价**：`packages/engine/src/turn.parse.ts` 用「平衡括号 + 去尾逗号 + 剥外层围栏」，
 *    而 Turn 只读 `res.raw`。这里用同一套算法（并与之对拍），否则 `...,}` / 尾随 `}` 会被我们判成
 *    "解析失败 → 放行"，引擎却能解析 → 恶意提案落库。
 * 2. **fail-closed**：json 模式下解析不出来就抛 `E_LLM_FORMAT`（Turn 会自动重问一次），绝不放行未知输出。
 * 3. **只信 raw**：`res.json` 与 `raw` 可能不一致，Turn 只读 raw，所以解析/重写都以 raw 为准。
 * 4. 模型侧**一律禁止 `plot.upsert`**：夜间密谋走导演通道（不经 Turn 的 LLM 提案），模型不应凭空造剧情线。
 */
import { readFileSync, statSync } from "node:fs";
import type { LlmPort } from "../../../packages/shared/src/contract/types.ts";

/** 单条被丢弃的模型提案（用于审计/日志，不进世界状态） */
export interface GuardDrop {
  op: string;
  reason: "entity.create" | "entity.update" | "entity.tombstone" | "protected-attr" | "plot.upsert";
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
 * 受保护键的**惰性提供者**（#164 I6）：
 * 启动期只读一次的话，换剧本/改 `protected-attrs.json` 必须重启才生效。
 * 这里按文件 mtime 缓存：文件变了下次调用自动重载；读失败沿用上一份（不因坏文件放行全部）。
 */
export function protectedKeysProvider(file: string): () => ReadonlySet<string> {
  let cached: { mtimeMs: number; keys: Set<string> } | undefined;
  const failClosed = (reason: string): ReadonlySet<string> => {
    // 绝不返回空集合：那等于「所有受保护属性都可写」。有旧缓存就用旧缓存（fail-safe 到上一份），
    // 从没成功读过则抛错（fail-closed）——bootstrap 启动时也会先精确校验一次。
    if (cached) return cached.keys;
    // 不把文件路径带进错误信息：turn.error 会原样回给客户端（只在服务端日志里能看到路径）
    console.error(`[proposal-guard] 受保护属性表不可用（${reason}）：${file}`);
    throw Object.assign(new Error(`受保护属性表不可用（${reason}）`), { code: "E_PRECONDITION" });
  };
  return () => {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      return failClosed("stat 失败");
    }
    if (cached && cached.mtimeMs === mtimeMs) return cached.keys;
    try {
      const keys = loadProtectedKeys(file);
      cached = { mtimeMs, keys };
      return keys;
    } catch {
      return failClosed("读取失败");
    }
  };
}
/**
 * 过滤模型输出里的 `proposals`：
 * 1. `entity.create` 一律丢弃（M4：回合内 LLM 不得新建实体）；`entity.update` / `entity.tombstone` 一律丢弃（防伪造/删除线索标记）；
 * 2. `plot.upsert` 一律丢弃（模型不得凭空造/改剧情线）；
 * 3. 写受保护属性（`story_*` / `deduction_*` / `access_*` 等）的 `attr.set`/`attr.delta` 丢弃（M5）；
 * 4. 其余提案原样保留（narrative/dialogue/memory 字段完全不动）。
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
    if (op === "entity.update") {
      dropped.push({ op: "entity.update", reason: "entity.update" });
      continue;
    }
    if (op === "entity.tombstone") {
      dropped.push({ op: "entity.tombstone", reason: "entity.tombstone" });
      continue;
    }
    if (op === "plot.upsert") {
      dropped.push({ op: "plot.upsert", reason: "plot.upsert" });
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

// ---------------------------------------------------------------- 解析（必须与 engine/turn.parse.ts 等价）

/**
 * 从模型原文里取第一个 JSON 对象：平衡括号 + 去尾逗号；先直解，失败再剥一层外层围栏。
 * 与 `packages/engine/src/turn.parse.ts` 的 `parseTurn` 行为一致（`proposal-guard.test.ts` 里对拍）。
 */
export function parseModelObject(raw: unknown): unknown | undefined {
  if (typeof raw !== "string" || raw.trim() === "" || raw.length > MAX_RAW) return undefined;
  const direct = parseFirstObject(raw);
  if (direct !== undefined) return direct;
  const stripped = stripOuterFences(raw);
  if (stripped === raw) return undefined;
  return parseFirstObject(stripped);
}

function parseFirstObject(text: string): unknown | undefined {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  const end = balancedEnd(text, start);
  if (end < 0) return undefined;
  try {
    return JSON.parse(removeTrailingCommas(text.slice(start, end + 1)));
  } catch {
    return undefined;
  }
}

/** 从 objStart 的 `{` 找配对 `}`；字符串内部与转义引号不计结构。未闭合返回 -1。 */
function balancedEnd(text: string, objStart: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = objStart; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 删除对象/数组末尾的多余逗号；字符串内部的 ",}" 不受影响。 */
function removeTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      const next = j < text.length ? text[j] : "";
      if (next === "}" || next === "]") continue;
    }
    out += ch;
  }
  return out;
}

/** 只剥**文本首尾**的 ``` 围栏；中间内容一律不碰。 */
function stripOuterFences(text: string): string {
  let t = text.trim();
  const open = /^```[a-zA-Z0-9_-]*[ \t]*\r?\n/.exec(t);
  if (open) t = t.slice(open[0].length);
  if (/```\s*$/.test(t)) t = t.replace(/```\s*$/, "");
  return t;
}

function formatError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = "E_LLM_FORMAT";
  return err;
}

/**
 * 包一层 LlmPort：json 模式下解析 raw 并清洗 proposals。
 * - 非 json 调用（散文/剧本草稿）不解析、原样返回；
 * - json 模式解析失败 → 抛 `E_LLM_FORMAT`（fail-closed，Turn 重问一次）；
 * - 确有丢弃时重写 `raw`（Turn 只读 raw），`json` 存在时同步重写。
 */
export function guardLlm(
  llm: LlmPort,
  protectedKeys: ReadonlySet<string> | (() => ReadonlySet<string>),
  onDrop?: (dropped: GuardDrop[]) => void,
): LlmPort {
  const keysOf = typeof protectedKeys === "function" ? protectedKeys : () => protectedKeys;
  return {
    async chat(req) {
      const res = await llm.chat(req);
      if (req.json !== true) return res;
      const source = parseModelObject(res.raw);
      if (source === undefined) {
        // 不能确定模型到底提交了什么 → 当格式错误处理（Turn 会自动重问一次），绝不放行
        throw formatError("模型输出无法被安全解析（proposal-guard fail-closed）");
      }
      const { payload, dropped } = sanitizeModelPayload(source, keysOf());
      if (dropped.length === 0) return res;
      onDrop?.(dropped);
      return {
        ...res,
        raw: JSON.stringify(payload),
        ...(res.json === undefined ? {} : { json: payload }),
      };
    },
  };
}
