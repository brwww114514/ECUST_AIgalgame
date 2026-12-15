import { z } from "zod";
import scriptJson from "./story.json" with { type: "json" };
import tasksJson from "./tasks.json" with { type: "json" };
import profilesJson from "./profiles.json" with { type: "json" };
import caseJson from "./case.json" with { type: "json" };
import knowledgeJson from "./knowledge.json" with { type: "json" };

const text = z.string().min(1);
const notes = z.array(text);
const named = z.object({ id: text, name: text });
const Prop = named.extend({
  x: z.number(), y: z.number(), kind: z.enum(["stretcher", "story"]),
  icon: text.optional(), action: text, inspect: text, taskIds: notes.min(1),
});
const Playtest = z.object({
  actionPoints: z.boolean(),
  autoChat: z.boolean(),
  autoClock: z.boolean(),
  timeLabel: text,
});
const Script = z.object({
  scenarioId: text, title: text,
  keys: z.object({ arc: text, step: text, route: text, receipt: text, points: text }),
  briefing: z.object({ identity: text, situation: text, objective: text }),
  setting: z.object({
    worldId: text, summary: text,
    rules: z.array(z.object({ id: text, text })),
    locs: z.array(named.extend({ exits: notes })).min(1),
    npcs: z.array(named.extend({ role: text, traits: notes, goal: text, motive: text.optional(), locId: text })),
    facts: z.array(z.object({ id: text, text })),
    playtest: Playtest,
    sceneNotes: z.record(text),
  }),
  props: z.record(z.array(Prop)),
});
const Profile = z.object({
  id: text, role: text, traits: notes, line: text, mutter: text,
  appearance: text,
});
const Testimony = z.object({ id: text, npcId: text, text });
const Task = z.object({
  id: text, title: text, detail: text, location: text, reason: text, clue: text,
  gateGroups: z.array(notes.min(1)).min(1), failHint: text, gateReply: text, reveal: text,
  doneAtLoc: text, doneOnTalk: text.optional(),
  doneKeywords: notes.default([]), actionCue: text.optional(),
  choiceReplies: z.array(z.object({ match: notes.min(1), reply: text })).length(4).optional(),
  requires: notes,
  yield: notes,
  verify: z.object({ claims: notes, reject: text }),
  testimony: Testimony.optional(),
});
const EvidenceSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("prop"), propId: text }),
  z.object({ kind: z.literal("testimony"), stepId: text }),
]);
const Evidence = z.object({
  id: text, name: text, text, from: EvidenceSource, showTo: notes.optional(),
});
const Ending = z.object({
  id: z.enum(["police", "principal", "broker", "keep"]),
  route: z.enum(["1", "2", "3", "4"]),
  label: text, confirm: text, reply: text,
});
const Case = z.object({
  schemaVersion: z.number().int(),
  evidence: z.array(Evidence).min(1),
  endings: z.array(Ending).length(4),
});
const FactCondition = z.object({
  beforeStep: text.optional(),
  stepAtLeast: text.optional(),
  testimonyDelivered: text.optional(),
  evidenceShown: text.optional(),
}).strict();
const FactSource = z.enum(["self", "witness", "record", "case", "hearsay", "inference", "system"]);
const FactStance = z.enum(["shareable", "witnessed", "rumor", "unknown", "withheld", "assumption"]);
const KnowledgeFact = z.object({
  id: text,
  text,
  source: FactSource,
  stance: FactStance,
  activeWhen: FactCondition.optional(),
  discloseWhen: FactCondition.optional(),
  liftedByTestimony: text.optional(),
}).strict();
const SceneView = z.object({ label: text, text });
/**
 * 角色样板：性格/关系/语气/压力 + 直问与旁听的行为边界。
 * 只写可核验的行为描述，不写示范台词；directBefore/After 按“本人是否已正式交付证词”切换。
 */
const PersonaMode = z.object({
  label: text,
  when: z.object({
    testimonyDelivered: z.boolean().optional(),
    /** 精确匹配本人交付的证词 id（不按“有任意证词”判断）。 */
    testimonyId: text.optional(),
    evidenceShown: text.optional(),
    currentTaskTarget: z.boolean().optional(),
    previewPermit: z.boolean().optional(),
  }).strict().optional(),
  direct: text,
  bystander: text,
}).strict();
const Persona = z.object({
  traits: z.array(text).min(1),
  bond: text,
  tone: text,
  stress: text,
  /** 正式披露/已交付追问时的压力表现：保留情绪，但不许答非所问。 */
  stressAssured: text.optional(),
  /** 五种可验证的行为投影；求值顺序见 closed-stacks-knowledge.ts（已交付 > 当轮许可 > 部分 > 引导 > 普通）。 */
  modes: z.object({
    normal: PersonaMode, guidance: PersonaMode, partial: PersonaMode, formal: PersonaMode, followup: PersonaMode,
  }).strict(),
  motives: z.object({ before: text, partial: text.optional(), formal: text.optional(), after: text.optional() }).strict().optional(),
}).strict();
const Knowledge = z.object({
  npcId: text, identity: text, relationship: text,
  addresses: z.record(text),
  scenes: z.record(SceneView),
  facts: z.array(KnowledgeFact).min(1),
  persona: Persona.optional(),
  secret: notes,
});

export const closedStacks = Script.parse(scriptJson);
export const closedProfiles = z.array(Profile).parse(profilesJson);
export const closedTasks = z.array(Task).length(8).parse(tasksJson);
export const closedCase = Case.parse(caseJson);
export const closedKnowledge = z.array(Knowledge).parse(knowledgeJson);
export const closedProps = Object.entries(closedStacks.props).flatMap(([locId, props]) =>
  props.map((prop) => ({ ...prop, locId })),
);
export const closedEvidence = new Map(closedCase.evidence.map((entry) => [entry.id, entry]));
export const closedEndings = closedCase.endings;
export const closedKnowledgeById = new Map(closedKnowledge.map((entry) => [entry.npcId, entry]));

function ids(rows: Array<{ id: string }>): Set<string> {
  const values = new Set(rows.map(({ id }) => id));
  if (values.size !== rows.length) throw new Error("《组会前夜》内容有重复 ID");
  return values;
}

const locs = ids(closedStacks.setting.locs);
const npcs = new Map(closedStacks.setting.npcs.map((npc) => [npc.id, npc.locId]));
const profiles = ids(closedProfiles);
const tasks = ids(closedTasks);
const props = ids(closedProps);
ids(closedCase.evidence);
ids(closedCase.endings);
ids(closedKnowledge.map(({ npcId }) => ({ id: npcId })));

const evidenceIds = new Set(closedCase.evidence.map(({ id }) => id));
const propById = new Map(closedProps.map((prop) => [prop.id, prop]));
const stepIndex = new Map(closedTasks.map((task, index) => [task.id, index]));
const testimonies = closedTasks.flatMap((task) => (task.testimony ? [task.testimony] : []));
ids(testimonies);

const badEvidence = closedCase.evidence.some(({ id, name, text: body, from, showTo }) =>
  !id.startsWith("ev_") || !name || !body ||
  (from.kind === "prop" && !props.has(from.propId)) ||
  (from.kind === "testimony" && !stepIndex.has(from.stepId)) ||
  (showTo ?? []).some((npcId) => !npcs.has(npcId)),
);
const badTasks = closedTasks.some((task, index) =>
  !locs.has(task.doneAtLoc) ||
  (task.doneOnTalk !== undefined && npcs.get(task.doneOnTalk) !== task.doneAtLoc) ||
  Boolean(task.choiceReplies) !== (index === closedTasks.length - 1) ||
  task.requires.some((id) => !evidenceIds.has(id)) ||
  task.yield.some((id) => !evidenceIds.has(id)) ||
  (task.doneOnTalk !== undefined && !task.testimony) ||
  (task.testimony !== undefined && task.testimony.npcId !== task.doneOnTalk),
);
const factIds = new Set<string>();
const testimonyIds = new Set(testimonies.map((entry) => entry.id));
function badCondition(condition: { beforeStep?: string; stepAtLeast?: string; testimonyDelivered?: string; evidenceShown?: string } | undefined): boolean {
  if (!condition) return false;
  return (condition.beforeStep !== undefined && !stepIndex.has(condition.beforeStep)) ||
    (condition.stepAtLeast !== undefined && !stepIndex.has(condition.stepAtLeast)) ||
    (condition.testimonyDelivered !== undefined && !testimonyIds.has(condition.testimonyDelivered)) ||
    (condition.evidenceShown !== undefined && !evidenceIds.has(condition.evidenceShown));
}
const badKnowledge = closedKnowledge.some((entry) =>
  !npcs.has(entry.npcId) ||
  !entry.addresses.player ||
  Object.keys(entry.addresses).some((key) => key !== "player" && !npcs.has(key)) ||
  Object.keys(entry.scenes).some((locId) => !locs.has(locId)) ||
  entry.facts.some((fact) => {
    if (factIds.has(fact.id)) return true;
    factIds.add(fact.id);
    if (fact.liftedByTestimony && (fact.stance !== "withheld" ||
      !testimonies.some((t) => t.npcId === entry.npcId && t.id === fact.liftedByTestimony))) return true;
    return badCondition(fact.activeWhen) || badCondition(fact.discloseWhen);
  }),
);
const badEnding = new Set(closedCase.endings.map(({ id }) => id)).size !== 4 ||
  new Set(closedCase.endings.map(({ route }) => route)).size !== 4;
const badSteps = closedTasks.at(-1)!.yield.length !== 0 ||
  closedTasks.slice(0, -1).some((task) => task.verify.claims.length === 0) ||
  closedTasks.some((task) => task.testimony !== undefined && !task.doneOnTalk);

if (npcs.size !== closedStacks.setting.npcs.length || profiles.size !== npcs.size ||
    [...npcs].some(([id, loc]) => !profiles.has(id) || !locs.has(loc)) ||
    closedStacks.setting.locs.some(({ exits }) => exits.some((id) => !locs.has(id))) ||
    closedProps.some((prop) => !locs.has(prop.locId) || prop.taskIds.some((id) => !tasks.has(id))) ||
    badEvidence || badTasks || badKnowledge || badEnding || badSteps ||
    closedCase.evidence.some(({ from }) => from.kind === "prop" && !propById.get(from.propId)?.taskIds.length)) {
  throw new Error("《组会前夜》地点、人物、道具、证据、证词或调查步骤的引用不一致");
}
