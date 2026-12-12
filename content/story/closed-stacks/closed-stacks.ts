import { z } from "zod";
import type { Entity, ModuleOutcome, Proposal, WorldState } from "../../../packages/shared/src/contract/types.ts";
import { closedProfiles, closedProps, closedStacks, closedTasks } from "./closed-stacks-data.ts";

const keys = closedStacks.keys;
const prefix = "end_";
const id = z.string().trim().min(1).max(64);

export const InvestigationBody = z.union([
  z.object({ step: id, text: z.string().trim().min(1).max(1000), target: id.optional() }).strict(),
  z.object({ step: id, propId: id }).strict(),
]);
type InvestigationInput = z.infer<typeof InvestigationBody>;

function set(actorId: string, key: string, value: string): Proposal {
  return { op: "attr.set", args: { entityId: actorId, key, value }, by: "mod.story", reason: closedStacks.title };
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

/** 只有当前剧本能读写剧情进度。用已存标记识别退役房间，连已清空 arc 的结局也算。 */
export function isRetiredStoryRoom(state: Readonly<WorldState>): boolean {
  return Object.values(state.entities).some((entity) =>
    entity.kind === "plr" &&
    entity.attrs[keys.arc] !== closedStacks.scenarioId &&
    [entity.attrs[keys.arc], entity.attrs[keys.step]].some((value) => typeof value === "string" && value !== ""),
  );
}

function progress(player: Entity) {
  const step = String(player.attrs[keys.step] ?? "");
  const index = closedTasks.findIndex((task) => task.id === step);
  const choiceIndex = closedTasks.at(-1)?.choiceReplies?.findIndex((_, i) => player.attrs[keys.route] === String(i + 1)) ?? -1;
  const ending = choiceIndex >= 0 && step === prefix + (choiceIndex + 1)
    ? closedTasks.at(-1)?.choiceReplies?.[choiceIndex]?.reply
    : undefined;
  return { step, index, ending };
}

export function closedInvestigation(player: Entity) {
  const { step, index, ending } = progress(player);
  const task = closedTasks[index];
  const completed = ending ? closedTasks.length : Math.max(0, index);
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
        .map(({ id, name, action, x, y, locId }) => ({ id, name, action, x, y, locId })),
    } : null,
    journal: [...closedTasks.slice(0, completed).map(({ reveal }) => reveal), ...(ending ? [ending] : [])],
  };
}

function feedback(...facts: string[]): ModuleOutcome {
  return { ok: true, facts, proposals: [] };
}

function unavailable(message: string): ModuleOutcome {
  return { ok: false, error: { code: "E_PRECONDITION", message }, proposals: [] };
}

const normalize = (text: string) => text.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();

export function investigateClosedStacks(state: Readonly<WorldState>, player: Entity, input: InvestigationInput): ModuleOutcome {
  if (!hasClosedStacks(player)) return unavailable("这个房间没有《闭架》调查。");
  const { step, index } = progress(player);
  const task = closedTasks[index];
  if (!task || input.step !== step) return unavailable("调查步骤已经改变，请查看当前行动。");
  const { locId, presentIds } = state.room.scene;
  if (!presentIds.includes(player.id)) return unavailable("你需要先到达调查场景。");
  if ("propId" in input) {
    const prop = closedProps.find((entry) => entry.id === input.propId && entry.locId === locId && entry.taskIds.includes(task.id));
    return prop ? feedback(prop.inspect) : unavailable("这个地点当前无法查看该线索。");
  }
  if (locId !== task.doneAtLoc) return feedback(`先去${task.location}。`);
  if (task.doneOnTalk && (task.doneOnTalk !== input.target || !presentIds.includes(task.doneOnTalk) ||
      state.entities[task.doneOnTalk]?.status !== "active")) {
    return feedback("请找当前行动指定的在场人物。");
  }
  const text = normalize(input.text);
  const matches = (group: string[]) => group.some((word) => text.includes(normalize(word)));
  if (task.choiceReplies) {
    const choices = task.choiceReplies.flatMap((choice, i) => matches(choice.match) ? [i] : []);
    if (choices.length !== 1) return feedback(task.failHint);
    const route = String(choices[0]! + 1);
    return {
      ok: true, facts: [task.reveal, task.choiceReplies[choices[0]!]!.reply],
      proposals: [set(player.id, keys.step, prefix + route), set(player.id, keys.route, route)],
    };
  }
  if (!task.gateGroups.every(matches) || (task.doneKeywords.length > 0 && !matches(task.doneKeywords))) return feedback(task.failHint);
  return {
    ok: true, facts: [task.gateReply, task.reveal],
    proposals: [set(player.id, keys.step, closedTasks[index + 1]!.id)],
  };
}

export function closedStacksKnowledge(state: Readonly<WorldState>, npcId: string) {
  const member = state.room.members.find(({ role }) => role === "player");
  if (!member || !hasClosedStacks(state.entities[member.actorId])) return undefined;
  const profile = closedProfiles.find(({ id }) => id === npcId);
  const cast = closedStacks.setting.npcs.find(({ id }) => id === npcId);
  if (!profile || !cast) return undefined;
  return {
    premise: [closedStacks.setting.summary],
    profile: cast.goal,
    known: [profile.role],
    suspects: [],
    unknown: [],
    withheld: [profile.memory],
    witnessed: [],
  };
}
