import { z } from "zod";
import type { Entity, ModuleOutcome, Proposal, WorldState } from "../../../packages/shared/src/contract/types.ts";
import {
  closedCase, closedEndings, closedEvidence, closedProps, closedStacks, closedTasks,
} from "./closed-stacks-data.ts";

const keys = closedStacks.keys;
const prefix = "end_";
const id = z.string().trim().min(1).max(64);

export const InspectBody = z.object({ step: id, propId: id }).strict();
export const VerifyBody = z.object({ step: id, target: id.optional(), text: z.string().trim().min(1).max(1000), clientTurnId: id }).strict();
export const EndingBody = z.object({
  choice: z.enum(["police", "principal", "broker", "keep"]),
  confirm: z.literal(true),
  clientTurnId: id,
}).strict();

export type VerifyInput = z.infer<typeof VerifyBody>;
export type EndingInput = z.infer<typeof EndingBody>;

function set(actorId: string, key: string, value: string, reason = closedStacks.title): Proposal {
  return { op: "attr.set", args: { entityId: actorId, key, value }, by: "mod.story", reason };
}

export function startClosedStacks(actorId: string): Proposal[] {
  return [set(actorId, keys.arc, closedStacks.scenarioId), set(actorId, keys.step, closedTasks[0]!.id)];
}

export function hasClosedStacks(player: Entity | undefined): player is Entity {
  return player?.attrs[keys.arc] === closedStacks.scenarioId;
}

export function isClosedStacksRoom(state: Readonly<WorldState>): boolean {
  const member = state.room.members.find(({ role }) => role === "player");
  return !!member && hasClosedStacks(state.entities[member.actorId]);
}

export function closedStacksPlayer(state: Readonly<WorldState>): Entity | undefined {
  const member = state.room.members.find(({ role }) => role === "player");
  const player = member ? state.entities[member.actorId] : undefined;
  return hasClosedStacks(player) ? player : undefined;
}

/** 只有当前剧本能读写剧情进度。用已存标记识别退役房间，连已清空 arc 的结局也算。 */
export function isRetiredStoryRoom(state: Readonly<WorldState>): boolean {
  return Object.values(state.entities).some((entity) =>
    entity.kind === "plr" &&
    entity.attrs[keys.arc] !== closedStacks.scenarioId &&
    [entity.attrs[keys.arc], entity.attrs[keys.step]].some((value) => typeof value === "string" && value !== ""),
  );
}

export function parseIds(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  return [...new Set(raw.split(",").map((value) => value.trim()).filter(Boolean))];
}

export function mergeIds(raw: unknown, add: readonly string[]): string {
  return [...new Set([...parseIds(raw), ...add])].join(",");
}

export function closedProgress(player: Entity) {
  const step = String(player.attrs[keys.step] ?? "");
  const index = closedTasks.findIndex((task) => task.id === step);
  const ending = closedEndings.find((choice) => player.attrs[keys.route] === choice.route && step === prefix + choice.route);
  return { step, index, ending };
}

/** 已完成步数：结局算 15；未知步骤算 0，绝不把坏档当成已推进。 */
export function closedCompleted(player: Entity): number {
  const { index, ending } = closedProgress(player);
  return ending ? closedTasks.length : Math.max(0, index);
}

/**
 * 玩家手里的证据：既有存档只按已完成步骤回填“剧本明确交付过”的产出与证词，
 * 不猜测玩家是否查看过某个道具、也不回填任何私聊内容。
 */
export function heldEvidence(player: Entity): Set<string> {
  const held = new Set(parseIds(player.attrs["story_evidence"]));
  const completed = closedCompleted(player);
  for (const task of closedTasks.slice(0, completed)) {
    for (const evidenceId of task.yield) held.add(evidenceId);
  }
  return held;
}

export function evidenceEntry(evidenceId: string) {
  return closedEvidence.get(evidenceId);
}

export function evidenceSourceText(evidenceId: string): string {
  const entry = closedEvidence.get(evidenceId);
  if (!entry) return "";
  return entry.from.kind === "prop" ? "道具" : "剧情";
}

export function evidenceForProp(propId: string) {
  return closedCase.evidence.find((entry) => entry.from.kind === "prop" && entry.from.propId === propId);
}

export function canShowEvidence(evidenceId: string, npcId: string | undefined): boolean {
  const entry = closedEvidence.get(evidenceId);
  if (!entry) return false;
  // 没有指定对象（自己核对/整理线索）不受“能出示给谁”限制；
  // 指定对象时才要求该对象在证据的可见名单里。
  if (!npcId || !entry.showTo || entry.showTo.length === 0) return true;
  return entry.showTo.includes(npcId);
}

export interface EvidenceView {
  id: string;
  name: string;
  text: string;
  source: string;
  showTo: string[];
}

export function evidenceViews(player: Entity): EvidenceView[] {
  const held = heldEvidence(player);
  return closedCase.evidence
    .filter((entry) => held.has(entry.id))
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      text: entry.text,
      source: evidenceSourceText(entry.id),
      showTo: entry.showTo ? [...entry.showTo] : [],
    }));
}

export function missingRequiredEvidence(player: Entity, taskIndex: number): string[] {
  const task = closedTasks[taskIndex];
  if (!task) return [];
  const held = heldEvidence(player);
  return task.requires.filter((evidenceId) => !held.has(evidenceId));
}

/** 逐 NPC 已见证据：属性 + 已完成证词步骤的回填（只回填剧本交付过的证词）。 */
export function evidenceShownToNpc(state: Readonly<WorldState>, npcId: string): Set<string> {
  const entity = state.entities[npcId];
  const shown = new Set(parseIds(entity?.attrs["story_known_evidence"]));
  const member = state.room.members.find(({ role }) => role === "player");
  const player = member ? state.entities[member.actorId] : undefined;
  if (!player || !hasClosedStacks(player)) return shown;
  const completed = closedCompleted(player);
  for (const [index, task] of closedTasks.entries()) {
    if (index >= completed || task.testimony?.npcId !== npcId) continue;
    for (const evidenceId of task.requires) shown.add(evidenceId);
  }
  return shown;
}

export function testimonyUnlocked(state: Readonly<WorldState>, npcId: string, taskId: string): boolean {
  const task = closedTasks.find((entry) => entry.id === taskId);
  if (!task?.testimony || task.testimony.npcId !== npcId) return false;
  const member = state.room.members.find(({ role }) => role === "player");
  const player = member ? state.entities[member.actorId] : undefined;
  if (!player || !hasClosedStacks(player)) return false;
  if (closedCompleted(player) > closedTasks.findIndex((entry) => entry.id === taskId)) return true;
  return parseIds(state.entities[npcId]?.attrs["story_testimony"]).includes(task.testimony.id);
}

export function recentSceneNote(state: Readonly<WorldState>): string {
  const locId = state.room.scene.locId ?? "";
  return closedStacks.setting.sceneNotes[locId] ?? "";
}

export function closedInvestigation(player: Entity, state?: Readonly<WorldState>) {
  const { step, index, ending } = closedProgress(player);
  const task = closedTasks[index];
  const completed = ending ? closedTasks.length : Math.max(0, index);
  const held = heldEvidence(player);
  const missing = task ? task.requires.filter((evidenceId) => !held.has(evidenceId)) : [];
  const targetPresent = task?.doneOnTalk && state ? state.room.scene.presentIds.includes(task.doneOnTalk) : undefined;
  const atLocation = task && state ? state.room.scene.locId === task.doneAtLoc : undefined;
  return {
    step,
    completed,
    total: closedTasks.length,
    briefing: closedStacks.briefing,
    current: task ? {
      title: task.title,
      detail: task.detail,
      location: task.location,
      locId: task.doneAtLoc,
      clue: task.clue,
      ...(task.doneOnTalk ? { target: task.doneOnTalk } : {}),
      props: closedProps.filter((prop) => prop.taskIds.includes(task.id))
        .map(({ id: propId, name, action, x, y, locId }) => ({ id: propId, name, action, x, y, locId })),
    } : null,
    evidence: evidenceViews(player),
    verify: task && !ending ? {
      ready: missing.length === 0 && atLocation !== false && targetPresent !== false,
      missing: missing.map((evidenceId) => ({ id: evidenceId, name: closedEvidence.get(evidenceId)?.name ?? evidenceId })),
      ...(task.doneOnTalk ? { target: task.doneOnTalk } : {}),
      ...(atLocation !== undefined ? { atLocation } : {}),
      ...(targetPresent !== undefined ? { targetPresent } : {}),
    } : null,
    endings: ending ? [] : (completed >= closedTasks.length - 1 ? closedEndings.map(({ id: choiceId, label, confirm }) => ({ id: choiceId, label, confirm })) : []),
    journal: [...closedTasks.slice(0, completed).map(({ reveal }) => reveal), ...(ending ? [ending.reply] : [])],
  };
}

function feedback(...facts: string[]): ModuleOutcome {
  return { ok: true, facts, proposals: [] };
}

function unavailable(message: string): ModuleOutcome {
  return { ok: false, error: { code: "E_PRECONDITION", message }, proposals: [] };
}

/** 查看道具：只记录“玩家检查过”的证据，不推进步骤、不调用 Jev。 */
export function inspectClosedStacks(state: Readonly<WorldState>, player: Entity, input: { step: string; propId: string }): ModuleOutcome {
  if (!hasClosedStacks(player)) return unavailable("这个房间没有《闭架》调查。");
  const { step, index } = closedProgress(player);
  const task = closedTasks[index];
  if (!task || input.step !== step) return unavailable("调查步骤已经改变，请查看当前行动。");
  const { locId, presentIds } = state.room.scene;
  if (!presentIds.includes(player.id)) return unavailable("你需要先到达调查场景。");
  const prop = closedProps.find((entry) => entry.id === input.propId && entry.locId === locId && entry.taskIds.includes(task.id));
  if (!prop) return unavailable("这个地点当前无法查看该线索。");
  const evidence = evidenceForProp(prop.id);
  const proposals: Proposal[] = [];
  if (evidence && !heldEvidence(player).has(evidence.id)) {
    proposals.push(set(player.id, "story_evidence", mergeIds(player.attrs["story_evidence"], [evidence.id]), `取得证据：${evidence.name}`));
  }
  return {
    ok: true,
    facts: [prop.inspect, ...(evidence ? [`【已取得证据】${evidence.name}`] : [])],
    proposals,
  };
}

/**
 * 结局确认：服务端只认四个明确选项 + confirm=true，不做任何子串猜测。
 * 结局文本不提前下发，只有提交成功后才写进手记。
 */
export function endingClosedStacks(state: Readonly<WorldState>, player: Entity, input: EndingInput): ModuleOutcome {
  if (!hasClosedStacks(player)) return unavailable("这个房间没有《闭架》调查。");
  const { step, index } = closedProgress(player);
  const task = closedTasks[index];
  if (!task || step !== closedTasks.at(-1)!.id) return unavailable("还没到最后一步，不能决定名册交给谁。");
  if (state.room.scene.locId !== task.doneAtLoc) return unavailable(`先去${task.location}。`);
  const choice = closedEndings.find((entry) => entry.id === input.choice);
  if (!choice) return unavailable("这不是一个有效的结局选项。");
  const held = heldEvidence(player);
  const missing = task.requires.filter((evidenceId) => !held.has(evidenceId));
  if (missing.length > 0) {
    return unavailable(`还缺证据：${missing.map((evidenceId) => closedEvidence.get(evidenceId)?.name ?? evidenceId).join("、")}。`);
  }
  return {
    ok: true,
    facts: [choice.reply],
    proposals: [
      set(player.id, keys.step, prefix + choice.route, "《闭架》结局"),
      set(player.id, keys.route, choice.route, "《闭架》结局"),
      {
        op: "memory.write",
        args: {
          ownerId: player.id,
          content: choice.reply.slice(0, 480),
          tags: ["story", "closed_stacks", "ending"],
          salience: 100,
          visibility: "private",
        },
        by: "story.ending",
        reason: "《闭架》结局",
      },
    ],
  };
}

export { keys, prefix, set };
