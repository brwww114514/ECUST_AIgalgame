/**
 * G3.2b-C1-R1：按 firstSeq 之前的真实 EventLog 重建 t3 需要的前序属性。
 *
 * 只投影本人和陈默的少量属性，避免每条事件复制整房；语义与
 * packages/engine/src/projection.ts 的 entity.created/updated/attr.changed 一致。
 * 事件缺口、重复 seq、跨房、from 与当前权威值不一致都 fail-closed。
 */
import type { Envelope, WorldState } from "../../../packages/shared/src/contract/types.ts";
import { T3_STEP, T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { readT3Points, T3_POINTS_ATTR, type T3Points } from "./story-t3-points.ts";

export interface T3PriorState {
  step: string;
  points: T3Points;
  pointsFrom: string | null;
  playerEvidence: unknown;
  targetKnownEvidence: unknown;
  targetTestimony: unknown;
}

export type T3PriorResult =
  | { ok: true; state: T3PriorState }
  | { ok: false; message: string };

function sameRaw(left: unknown, right: unknown): boolean {
  return (left === undefined || left === null ? null : left) ===
    (right === undefined || right === null ? null : right);
}

/**
 * 校验权威 EventLog 还原出的 t3 前序与当前快照一致；不一致说明状态/日志
 * 已漂移，不能继续判词或签发自动写入。只比较 t3 相关的玩家/目标属性。
 */
export function t3PriorMatchesState(
  prior: T3PriorState,
  state: Readonly<WorldState>,
  playerId: string,
  targetId = T3_TARGET_ID,
): { ok: true } | { ok: false; message: string } {
  const player = state.entities[playerId];
  const target = state.entities[targetId];
  if (!player || player.kind !== "plr" || player.status !== "active") {
    return { ok: false, message: "t3 玩家不在当前快照或不是 active" };
  }
  if (!target || target.kind !== "npc" || target.status !== "active") {
    return { ok: false, message: "t3 目标不在当前快照或不是 active" };
  }
  if (state.room.id && prior.step !== String(player.attrs.story_step ?? "")) {
    return { ok: false, message: "t3 前序步骤与当前状态不一致" };
  }
  const point = readT3Points(player.attrs[T3_POINTS_ATTR]);
  if (!point.ok || point.points !== prior.points) {
    return { ok: false, message: "t3 前序单点与当前状态不一致" };
  }
  if (!sameRaw(player.attrs.story_evidence, prior.playerEvidence)) {
    return { ok: false, message: "t3 前序证据与当前状态不一致" };
  }
  if (!sameRaw(target.attrs.story_known_evidence, prior.targetKnownEvidence)) {
    return { ok: false, message: "t3 前序已见证据与当前状态不一致" };
  }
  if (!sameRaw(target.attrs.story_testimony, prior.targetTestimony)) {
    return { ok: false, message: "t3 前序证词与当前状态不一致" };
  }
  return { ok: true };
}

const RELEVANT_KEYS = new Set([
  "story_step",
  T3_POINTS_ATTR,
  "story_evidence",
  "story_known_evidence",
  "story_testimony",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

interface Tracked {
  exists: boolean;
  attrs: Record<string, unknown>;
}

function rawString(value: unknown, label: string): { text: string; from: string | null } | string {
  if (value === undefined || value === null) return { text: "", from: null };
  if (typeof value !== "string") return `${label}的历史值损坏，不能重放。`;
  return { text: value, from: value };
}

function readStep(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function t3PriorBefore(
  events: readonly Envelope[],
  roomId: string,
  playerId: string,
  firstSeq: number,
): T3PriorResult {
  if (!Number.isSafeInteger(firstSeq) || firstSeq < 1) {
    return { ok: false, message: "核对回执批次的前序号不合法，不能重放。" };
  }
  const prefix = new Map<number, Envelope>();
  for (const event of events) {
    if (event.seq >= firstSeq) continue;
    if (event.roomId !== roomId) return { ok: false, message: "核对回执前序含跨房事件，不能重放。" };
    if (prefix.has(event.seq)) return { ok: false, message: "核对回执前序事件重复，不能重放。" };
    prefix.set(event.seq, event);
  }
  for (let seq = 1; seq < firstSeq; seq += 1) {
    if (!prefix.has(seq)) return { ok: false, message: "核对回执前序事件不完整，不能重放。" };
  }

  const tracked = new Map<string, Tracked>([
    [playerId, { exists: false, attrs: {} }],
    [T3_TARGET_ID, { exists: false, attrs: {} }],
  ]);

  for (let seq = 1; seq < firstSeq; seq += 1) {
    const event = prefix.get(seq)!;
    const payload = asRecord(event.payload);
    if (!payload) continue;
    if (event.type === "entity.created" || event.type === "entity.updated") {
      const entity = asRecord(payload.entity);
      if (!entity || typeof entity.id !== "string") continue;
      const state = tracked.get(entity.id);
      if (!state) continue;
      const attrs = asRecord(entity.attrs);
      if (!attrs) return { ok: false, message: "核对回执前序角色属性损坏，不能重放。" };
      state.exists = true;
      state.attrs = { ...attrs };
      continue;
    }
    if (event.type !== "attr.changed") continue;
    const entityId = typeof payload.entityId === "string" ? payload.entityId : undefined;
    const key = typeof payload.key === "string" ? payload.key : undefined;
    if (!entityId || !key || !RELEVANT_KEYS.has(key)) continue;
    const state = tracked.get(entityId);
    if (!state) continue;
    // 与 applyEvent 一致：实体尚不存在时 attr.changed 不产生状态。
    if (!state.exists) continue;
    const current = state.attrs[key] ?? null;
    if (payload.from !== current) {
      return { ok: false, message: "核对回执前序属性 from 与权威历史不一致，不能重放。" };
    }
    state.attrs[key] = payload.to;
  }

  const player = tracked.get(playerId)!;
  const target = tracked.get(T3_TARGET_ID)!;
  if (!player.exists) return { ok: false, message: "核对回执前序缺少本人角色，不能重放。" };
  if (!target.exists) return { ok: false, message: "核对回执前序缺少指定角色，不能重放。" };
  const step = readStep(player.attrs.story_step);
  if (step === undefined || step !== T3_STEP) {
    return { ok: false, message: "核对回执前序步骤不是 t3，不能重放。" };
  }
  const points = readT3Points(player.attrs[T3_POINTS_ATTR]);
  if (!points.ok) return { ok: false, message: points.message };
  const pointsRaw = player.attrs[T3_POINTS_ATTR];
  const pointsFrom = pointsRaw === undefined ? null : pointsRaw as string | null;
  const playerEvidence = rawString(player.attrs.story_evidence, "本人证据");
  if (typeof playerEvidence === "string") return { ok: false, message: playerEvidence };
  const targetKnown = rawString(target.attrs.story_known_evidence, "陈默已见证据");
  if (typeof targetKnown === "string") return { ok: false, message: targetKnown };
  const targetTestimony = rawString(target.attrs.story_testimony, "陈默证词");
  if (typeof targetTestimony === "string") return { ok: false, message: targetTestimony };

  return {
    ok: true,
    state: {
      step,
      points: points.points,
      pointsFrom,
      playerEvidence: player.attrs.story_evidence,
      targetKnownEvidence: target.attrs.story_known_evidence,
      targetTestimony: target.attrs.story_testimony,
    },
  };
}
