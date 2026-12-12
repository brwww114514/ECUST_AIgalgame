import { z } from "zod";
import scriptJson from "../../story/closed-stacks/story.json" with { type: "json" };
import tasksJson from "../../story/closed-stacks/tasks.json" with { type: "json" };
import profilesJson from "../../story/closed-stacks/profiles.json" with { type: "json" };

const text = z.string().min(1);
const notes = z.array(text);
const named = z.object({ id: text, name: text });
const Prop = named.extend({
  x: z.number(), y: z.number(), kind: z.enum(["stretcher", "story"]),
  icon: text.optional(), action: text, inspect: text, taskIds: notes.min(1),
});
const Script = z.object({
  scenarioId: text, title: text,
  keys: z.object({ arc: text, step: text, route: text }),
  briefing: z.object({ identity: text, situation: text, objective: text }),
  setting: z.object({
    worldId: text, summary: text,
    rules: z.array(z.object({ id: text, text })),
    locs: z.array(named.extend({ exits: notes })).min(1),
    npcs: z.array(named.extend({ role: text, traits: notes, goal: text, locId: text })),
    facts: z.array(z.object({ id: text, text })),
  }),
  props: z.record(z.array(Prop)),
});
const Profile = z.object({
  id: text, role: text, traits: notes, line: text, mutter: text,
  appearance: text, memory: text,
});
const Task = z.object({
  id: text, title: text, detail: text, location: text, reason: text, clue: text,
  gateGroups: z.array(notes.min(1)).min(1), failHint: text, gateReply: text, reveal: text,
  doneAtLoc: text, doneOnTalk: text.optional(),
  doneKeywords: notes.default([]), actionCue: text.optional(),
  choiceReplies: z.array(z.object({ match: notes.min(1), reply: text })).length(4).optional(),
});

export const closedStacks = Script.parse(scriptJson);
export const closedProfiles = z.array(Profile).parse(profilesJson);
export const closedTasks = z.array(Task).length(15).parse(tasksJson);
export const closedProps = Object.entries(closedStacks.props).flatMap(([locId, props]) =>
  props.map((prop) => ({ ...prop, locId })),
);

function ids(rows: Array<{ id: string }>): Set<string> {
  const values = new Set(rows.map(({ id }) => id));
  if (values.size !== rows.length) throw new Error("《闭架》内容有重复 ID");
  return values;
}

const locs = ids(closedStacks.setting.locs);
const npcs = new Map(closedStacks.setting.npcs.map((npc) => [npc.id, npc.locId]));
const profiles = ids(closedProfiles);
const tasks = ids(closedTasks);
ids(closedProps);
if (npcs.size !== closedStacks.setting.npcs.length || profiles.size !== npcs.size ||
    [...npcs].some(([id, loc]) => !profiles.has(id) || !locs.has(loc)) ||
    closedStacks.setting.locs.some(({ exits }) => exits.some((id) => !locs.has(id))) ||
    closedTasks.some((task, index) => !locs.has(task.doneAtLoc) ||
      (task.doneOnTalk !== undefined && npcs.get(task.doneOnTalk) !== task.doneAtLoc) ||
      Boolean(task.choiceReplies) !== (index === closedTasks.length - 1)) ||
    closedProps.some((prop) => !locs.has(prop.locId) || prop.taskIds.some((id) => !tasks.has(id)))) {
  throw new Error("《闭架》地点、人物、道具或调查步骤的引用不一致");
}
