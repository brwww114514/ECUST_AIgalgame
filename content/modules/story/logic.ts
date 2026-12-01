/**
 * 主线「空白页」的纯逻辑层：谓词求值、命痕表、命运值、结局判定。
 *
 * 这里不碰 ctx、不碰 IO —— 全部是 (输入, 数据) → 输出，方便单测与仿真：
 * 剧本参数（权重、上限）全在 content/story/*.json，代码里不写死任何数值。
 */

export type Phase = "morning" | "noon" | "afternoon" | "evening" | "night";

export interface MetaFile {
  fCap: number;
  maxFPerAct1: number;
  escalation: number;
  absentTax: number;
  maxMarksPerAct: number;
}

export interface MarkDef {
  id: string;
  w: number;
  label: string;
  closures?: string[];
  echo?: string;
  /** 该痕在第 N 幕之前不计入 F（早锁用） */
  actExempt?: number;
}

export interface CounterDef {
  id: string;
  negates: string;
  w: number;
  requires: Predicate[];
  cost?: string;
  window?: string;
}

export interface Beat {
  id: string;
  act: number;
  where?: string;
  must: Predicate;
  brief?: string;
  mark?: string;
  unlock?: string;
  absentMark?: string;
  absorbAfter?: number;
  next?: string;
  patience?: number;
}

export interface Ending {
  id: string;
  title: string;
  when: Predicate;
  text: string;
}

/** 谓词：只查 WorldState 可见的事实（地点/时钟/属性/命痕数/节点） */
export type Predicate =
  | { all: Predicate[] }
  | { any: Predicate[] }
  | { not: Predicate }
  | { at: string }
  | { phase: Phase }
  | { day: { gte?: number; lte?: number } }
  | { attr: { who: string; key: string; gte?: number; lte?: number; eq?: string | number | boolean } }
  | { marks: { gte?: number; lte?: number } }
  | { step: string };

export interface StoryView {
  arc: string;
  step: string;
  marks: string;
  fate: number;
  momentum: number;
  /** 已使用的逆命 id 表（P2 才写，P0 恒为空） */
  counters: string;
  locId: string;
  phase: Phase;
  day: number;
  /** who 可以是 "plr" 或 npc id；返回 undefined 表示查不到 */
  attr(who: string, key: string): unknown;
}

export function parseList(csv: string | undefined): string[] {
  if (!csv) return [];
  return csv
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
}

/** 命痕只追加、去重；顺序即发生顺序（escalation 按这个顺序放大） */
export function appendId(csv: string | undefined, id: string): string {
  const list = parseList(csv);
  if (list.includes(id)) return list.join(",");
  return [...list, id].join(",");
}

export function hasId(csv: string | undefined, id: string): boolean {
  return parseList(csv).includes(id);
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** 谓词求值：任一分支不认识的写法一律按 false 处理（fail-closed，绝不"猜"） */
export function evalPredicate(p: Predicate | undefined, v: StoryView): boolean {
  if (!p) return false;
  if ("all" in p) return p.all.every((x) => evalPredicate(x, v));
  if ("any" in p) return p.any.some((x) => evalPredicate(x, v));
  if ("not" in p) return !evalPredicate(p.not, v);
  if ("at" in p) return v.locId === p.at;
  if ("phase" in p) return v.phase === p.phase;
  if ("step" in p) return v.step === p.step;
  if ("day" in p) {
    if (p.day.gte !== undefined && v.day < p.day.gte) return false;
    if (p.day.lte !== undefined && v.day > p.day.lte) return false;
    return true;
  }
  if ("marks" in p) {
    const n = parseList(v.marks).length;
    if (p.marks.gte !== undefined && n < p.marks.gte) return false;
    if (p.marks.lte !== undefined && n > p.marks.lte) return false;
    return true;
  }
  if ("attr" in p) {
    const raw = v.attr(p.attr.who, p.attr.key);
    if (raw === undefined || raw === null) return false;
    if (p.attr.eq !== undefined) return raw === p.attr.eq;
    const n = num(raw);
    if (n === undefined) return false;
    if (p.attr.gte !== undefined && n < p.attr.gte) return false;
    if (p.attr.lte !== undefined && n > p.attr.lte) return false;
    return true;
  }
  return false;
}

/**
 * F = Σ w_i × (1 + escalation × i) / fCap，clamp 到 [0,1]。
 * i 是命痕发生的序号（第 0 道不放大），actExempt 的痕在该幕之前不计入。
 * 逆命按 counter 的 w 直接抵扣（只抵它 negates 指定的那道痕）。
 */
export function computeF(
  markIds: string[],
  marks: readonly MarkDef[],
  counters: readonly CounterDef[],
  meta: MetaFile,
  opts: { act: number; negated?: readonly string[]; absent?: readonly string[] } = { act: 99 },
): number {
  const byId = new Map(marks.map((m) => [m.id, m]));
  const negated = new Set(opts.negated ?? []);
  const absent = new Set(opts.absent ?? []);
  const counterById = new Map(counters.map((c) => [c.id, c]));
  let raw = 0;
  let slot = 0;
  for (const id of markIds) {
    const def = byId.get(id);
    if (!def) continue;
    if (def.actExempt !== undefined && opts.act <= def.actExempt) continue;
    const weight = def.w * (absent.has(id) ? meta.absentTax : 1);
    raw += weight * (1 + meta.escalation * slot);
    slot += 1;
  }
  const cancelled = new Set<string>();
  for (const c of negated) {
    const def = counterById.get(c);
    if (!def || cancelled.has(def.negates)) continue;
    if (!byId.has(def.negates)) continue;
    raw -= def.w;
    cancelled.add(def.negates);
  }
  const f = raw / Math.max(0.0001, meta.fCap);
  return Math.round(clamp(f, 0, 1) * 1000) / 1000;
}

/** 结局判定：按剧本顺序取第一个命中的；最后一条必须是 {all:[]} 保底 */
export function pickEnding(endings: readonly Ending[], v: StoryView): Ending | undefined {
  return endings.find((e) => evalPredicate(e.when, v));
}

export function beatById(beats: readonly Beat[], id: string): Beat | undefined {
  return beats.find((b) => b.id === id);
}
