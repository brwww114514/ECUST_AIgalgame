/**
 * b4 影子门：硬门槛与上下文哈希。
 *
 * 从上下文组装中拆出，context.ts 只负责读世界、组装与脱敏；
 * 是否够格调 Jev 由这里决定（先看地点/step/目标，再看模型）。
 */
import { createHash } from "node:crypto";
import type { GateContext, GateContextBundle } from "./story-gate.context.ts";

/** 硬门槛：不看模型，先确认「当前就是 b4」「在 b4 地点」「至少一个目标在场且已认识」。 */
export function hardGateOf(bundle: GateContextBundle): string | undefined {
  if (bundle.step !== bundle.b4Id) return "story_step";
  if (bundle.b4Where && bundle.context.scene.location.id !== bundle.b4Where) return "location";
  if (bundle.presentTargets.length === 0) return "eligible_npc";
  return undefined;
}

export function contextHashOf(context: GateContext): string {
  return createHash("sha256").update(JSON.stringify(context)).digest("hex");
}
