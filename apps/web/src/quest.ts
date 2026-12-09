/**
 * 任务日志的数据层：把 content/story/arc.json 的节拍与玩家状态（attrs）对起来，
 * 给 UI 一个"当前目标 + 下一步条件 + 已获命痕"，避免玩家靠猜。
 * 纯函数，不改世界状态。
 */
import type { WorldState } from "../../../packages/shared/src/contract/types.ts";
import arcJson from "../../../content/story/arc.json";
import fateJson from "../../../content/story/fate.json";

export interface BeatCondition {
  at?: string;
  phase?: string;
  attr?: { who: string; key: string; gte?: number; lte?: number };
  all?: BeatCondition[];
  any?: BeatCondition[];
  not?: BeatCondition;
}

export interface Beat {
  id: string;
  act: number;
  where?: string;
  must?: BeatCondition;
  brief?: string;
  next?: string;
  mark?: string;
  unlock?: string;
}

const ARC = arcJson as { beats?: Beat[]; endings?: { id: string; name?: string }[] };
export const BEATS: Beat[] = ARC.beats ?? [];
export const ENDINGS: Ending[] = (ARC.endings ?? []) as Ending[];

const PHASE_LABEL: Record<string, string> = {
  morning: "上午",
  noon: "中午",
  afternoon: "下午",
  evening: "傍晚",
  night: "晚上",
};

function csv(raw: unknown): string[] {
  return typeof raw === "string" ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [];
}

function entityName(state: WorldState, id: string): string {
  return state.entities[id]?.name ?? id;
}

/** 把 must 条件翻译成一句人话（给日志面板用） */
export function describeCondition(state: WorldState, cond: BeatCondition | undefined): string {
  if (!cond) return "顺其自然";
  const parts: string[] = [];
  if (cond.at) parts.push(`前往 ${entityName(state, cond.at)}`);
  if (cond.phase) parts.push(`${PHASE_LABEL[cond.phase] ?? cond.phase}时段`);
  if (cond.attr) {
    const who = cond.attr.who === "plr" ? "你" : entityName(state, cond.attr.who);
    const key = cond.attr.key === "trust" ? "信任" : cond.attr.key;
    parts.push(`${who}的${key} ≥ ${cond.attr.gte ?? "?"}`);
  }
  if (cond.all) parts.push(cond.all.map((c) => describeCondition(state, c)).join(" 且 "));
  if (cond.any) parts.push(cond.any.map((c) => describeCondition(state, c)).join(" 或 "));
  if (cond.not) parts.push(`不要：${describeCondition(state, cond.not)}`);
  return parts.join(" · ") || "顺其自然";
}

export interface QuestLog {
  act: number;
  step: string;
  current: Beat | null;
  next: Beat | null;
  marks: string[];
  markNames: string[];
  endings: number;
}

export interface FateMark {
  id: string;
  label: string;
  echo?: string;
}

export const FATE_MARKS: FateMark[] = ((fateJson as { marks?: FateMark[] }).marks ?? []).map((m) => ({
  id: m.id,
  label: m.label ?? m.id,
  echo: m.echo,
}));

const MARK_NAME: Record<string, string> = Object.fromEntries(FATE_MARKS.map((m) => [m.id, m.label]));

export interface Ending {
  id: string;
  title: string;
  when?: unknown;
  text?: string;
}

function markCount(state: WorldState): number {
  const playerId = state.room.members.find((m) => m.role === "player")?.actorId ?? "";
  const raw = state.entities[playerId]?.attrs["story_marks"];
  return typeof raw === "string" ? raw.split(",").filter(Boolean).length : 0;
}

function condSatisfied(state: WorldState, cond: unknown): boolean {
  if (!cond || typeof cond !== "object") return false;
  const c = cond as { all?: unknown[]; any?: unknown[]; marks?: { gte?: number }; attr?: { who: string; key: string; gte?: number } };
  // 空 all 是"兜底结局"（没凑齐任何条件时的空白页），不能算已达成
  if (c.all) return c.all.length > 0 && c.all.every((x) => condSatisfied(state, x));
  if (c.any) return c.any.length > 0 && c.any.some((x) => condSatisfied(state, x));
  if (c.marks?.gte !== undefined) return markCount(state) >= c.marks.gte;
  if (c.attr?.gte !== undefined) {
    const v = state.entities[c.attr.who]?.attrs[c.attr.key];
    return typeof v === "number" && v >= c.attr.gte;
  }
  return false;
}

export function endingUnlocked(state: WorldState, ending: Ending): boolean {
  return condSatisfied(state, ending.when);
}

export function describeEnding(state: WorldState, ending: Ending): string {
  const walk = (cond: unknown): string => {
    if (!cond || typeof cond !== "object") return "？";
    const c = cond as { all?: unknown[]; any?: unknown[]; marks?: { gte?: number }; attr?: { who: string; key: string; gte?: number } };
    if (c.all) return c.all.length === 0 ? "默认结局（没凑齐条件时）" : c.all.map(walk).join(" 且 ");
    if (c.any) return c.any.map(walk).join(" 或 ");
    if (c.marks?.gte !== undefined) return `命痕 ≥ ${c.marks.gte}`;
    if (c.attr?.gte !== undefined) return `${entityName(state, c.attr.who)}的${c.attr.key === "trust" ? "信任" : c.attr.key} ≥ ${c.attr.gte}`;
    return "？";
  };
  return walk(ending.when);
}

export function questLogOf(state: WorldState): QuestLog {
  const playerId = state.room.members.find((m) => m.role === "player")?.actorId ?? "";
  const attrs = state.entities[playerId]?.attrs ?? {};
  const step = typeof attrs["story_step"] === "string" ? attrs["story_step"] : "";
  const marks = csv(attrs["story_marks"]);
  const current = BEATS.find((b) => b.id === step) ?? null;
  const next = current?.next ? BEATS.find((b) => b.id === current.next) ?? null : null;
  return {
    act: current?.act ?? 1,
    step,
    current,
    next,
    marks,
    markNames: marks.map((m) => MARK_NAME[m] ?? m),
    endings: ENDINGS.length,
  };
}
