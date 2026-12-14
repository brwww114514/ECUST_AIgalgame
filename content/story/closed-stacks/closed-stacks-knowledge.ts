/**
 * 逐 NPC 的《闭架》剧情视图。
 *
 * 真源：剧本数据（事实、来源、stance、activeWhen/discloseWhen、称呼、本人所在场景）
 * + 本轮权威快照（step/地点/在场）+ 真实已提交的展示/证词记录。
 * 这里只做投影；不要在这里拼引擎协议，也不要把 secret 原文放进返回值。
 */
import type { WorldState } from "../../../packages/shared/src/contract/types.ts";
import { closedEvidence, closedKnowledgeById, closedProfiles, closedStacks, closedTasks } from "./closed-stacks-data.ts";
import { LEGACY_CLOSED_SEED_OPENING, LEGACY_CLOSED_SEED_TAGS, LEGACY_CLOSED_SEEDS } from "./legacy-seed.ts";
import {
  closedCompleted, closedProgress, closedStacksPlayer, deliveredTestimony, evidenceShownToNpc,
} from "./closed-stacks.ts";

export interface ClosedStoryLine {
  audience?: "direct" | "bystander";
  text: string;
  source?: string;
}

export interface ClosedMemorySuppression {
  exact?: readonly string[];
  dedupe?: readonly { tags: readonly string[]; contains: string }[];
}

export interface ClosedStoryView {
  premise: ClosedStoryLine[];
  profile?: string;
  /** 性格/关系/语气/压力：可核验的行为描述，不含示范台词（目前只有陈默有）。 */
  persona: ClosedStoryLine[];
  addresses: Record<string, string>;
  location?: { locId: string; locName: string; label: string };
  scene: ClosedStoryLine[];
  known: ClosedStoryLine[];
  suspects: ClosedStoryLine[];
  unknown: ClosedStoryLine[];
  withheld: ClosedStoryLine[];
  witnessed: ClosedStoryLine[];
  /** 直问/旁听的行为边界；按本人是否已正式交付证词切换。 */
  stance: ClosedStoryLine[];
  /** 已由核对/对话提交、已对玩家交付的权威顺序；旧表态不得覆盖。 */
  authoritative: ClosedStoryLine[];
  /** 本轮许可（仅纯函数预演输入可产生）：必说/可说事实，独立于已交付权威段。 */
  permit?: {
    required: ClosedStoryLine[];
    allowed: ClosedStoryLine[];
    /** 内部 typed exact 模式：可信证词原文，供引擎仅在真实 permitGate 通过后生成严格逐字指令。 */
    exact?: { content: string };
  };
  /** 预演候选：带许可的完整视图；引擎只在同次直问且计划允许时整体换用。 */
  permitCandidate?: ClosedStoryView;
  /** 旧档 seed/已核对证词的结构化过滤规则；按来源整条过滤，不屏蔽独立记忆。 */
  memorySuppress: ClosedMemorySuppression;
}

const SOURCE: Record<string, string> = {
  self: "本人",
  witness: "你亲眼所见",
  record: "档案/记录",
  case: "现场公开信息",
  hearsay: "听来的",
  inference: "推断",
  system: "行为边界",
};

interface FactCondition {
  beforeStep?: string;
  stepAtLeast?: string;
  testimonyDelivered?: string;
  evidenceShown?: string;
}

export type PersonaModeId = "normal" | "guidance" | "partial" | "formal" | "followup";

interface ModeSpec {
  label: string;
  direct: string;
  bystander: string;
  when?: { testimonyDelivered?: boolean; testimonyId?: string; evidenceShown?: string; currentTaskTarget?: boolean; previewPermit?: boolean };
}

/**
 * 只供纯函数预演：本轮明确许可（生产调用不传，路由也不暴露）。
 * 绑定当前任务、本人、对应证词和本轮直问目标；不接收任何自由文本。
 */
export interface FormalPermitPreview {
  formalPermit?: {
    /** 必须等于当前调查任务 id。 */
    taskId: string;
    /** 必须等于当前任务的证词 id。 */
    testimonyId: string;
    /** 本轮直问目标：必须就是被投影的 NPC 本人（旁听/问别人拿不到许可）。 */
    directTargetId: string;
  };
}

interface ResolvedPermit {
  taskId: string;
  testimony: { id: string; text: string };
}

function resolveFormalPermit(
  state: Readonly<WorldState>,
  npcId: string,
  preview: FormalPermitPreview | undefined,
): ResolvedPermit | undefined {
  const permit = preview?.formalPermit;
  if (!permit) return undefined;
  if (permit.directTargetId !== npcId) return undefined;
  const player = closedStacksPlayer(state);
  if (!player) return undefined;
  const { index, ending } = closedProgress(player);
  const task = closedTasks[index];
  if (ending || !task || task.id !== permit.taskId) return undefined;
  if (task.doneOnTalk !== npcId) return undefined;
  if (!task.testimony || task.testimony.id !== permit.testimonyId) return undefined;
  // 已交付后归入“已交付后追问”，不再发本轮许可。
  if (deliveredTestimony(state, npcId).some((entry) => entry.id === permit.testimonyId)) return undefined;
  return { taskId: task.id, testimony: { id: task.testimony.id, text: task.testimony.text } };
}

/** 当前调查目标是不是这个 NPC（只用于选择“引导”策略，不据此给他新知识）。 */
function isCurrentTaskTarget(state: Readonly<WorldState>, npcId: string): boolean {
  const player = closedStacksPlayer(state);
  if (!player) return false;
  const current = closedTasks[closedProgress(player).index];
  return current?.doneOnTalk === npcId;
}

/**
 * 五种行为投影（两维组合：权限 = 已交付/部分/无；行为 = 普通/引导/当轮正式/后续追问）。
 * 求值顺序：已交付后追问 > 当轮正式披露（仅纯函数预演）> 部分披露 > 引导 > 普通。
 * “已交付”不因旧的出示证据或旧许可退回。
 */
function modeOf(
  state: Readonly<WorldState>,
  npcId: string,
  modes: Record<PersonaModeId, ModeSpec>,
  permit: ResolvedPermit | undefined,
): ModeSpec {
  const delivered = deliveredTestimony(state, npcId).length > 0;
  const shown = evidenceShownToNpc(state, npcId);
  const order: PersonaModeId[] = ["followup", "formal", "partial", "guidance", "normal"];
  for (const id of order) {
    const when = modes[id].when;
    if (when?.testimonyDelivered !== undefined && when.testimonyDelivered !== delivered) continue;
    if (when?.testimonyId !== undefined
      && !deliveredTestimony(state, npcId).some((entry) => entry.id === when.testimonyId)) continue;
    if (when?.evidenceShown !== undefined && !shown.has(when.evidenceShown)) continue;
    if (when?.currentTaskTarget !== undefined && when.currentTaskTarget !== isCurrentTaskTarget(state, npcId)) continue;
    if (when?.previewPermit === true && !permit) continue;
    return modes[id];
  }
  return modes.normal;
}

function stepIndexOf(stepId: string): number {
  return closedTasks.findIndex((task) => task.id === stepId);
}

function conditionMet(state: Readonly<WorldState>, npcId: string, condition: FactCondition | undefined): boolean {
  if (!condition) return true;
  const player = closedStacksPlayer(state);
  if (!player) return false;
  const { index } = closedProgress(player);
  if (condition.beforeStep !== undefined && index >= stepIndexOf(condition.beforeStep)) return false;
  if (condition.stepAtLeast !== undefined && index < stepIndexOf(condition.stepAtLeast)) return false;
  if (condition.testimonyDelivered !== undefined) {
    if (!deliveredTestimony(state, npcId).some((entry) => entry.id === condition.testimonyDelivered)) return false;
  }
  if (condition.evidenceShown !== undefined) {
    if (!evidenceShownToNpc(state, npcId).has(condition.evidenceShown)) return false;
  }
  return true;
}

function line(text: string, source?: string): ClosedStoryLine {
  return source ? { text, source } : { text };
}

/**
 * 7335306 实际旧档的整段开局 seed（三行）。冻结历史原文，不用当前 knowledge 重造；
 * 同时保留“旧标签 + 第三行开局特征”的兜底识别，避免角色文案后来改动后漏判。
 */
export function legacyClosedSeedContent(npcId: string): string | undefined {
  return LEGACY_CLOSED_SEEDS[npcId];
}

function buildKnowledge(
  state: Readonly<WorldState>,
  npcId: string,
  preview?: FormalPermitPreview,
): ClosedStoryView | undefined {
  const player = closedStacksPlayer(state);
  if (!player) return undefined;
  const profile = closedProfiles.find(({ id }) => id === npcId);
  const cast = closedStacks.setting.npcs.find(({ id }) => id === npcId);
  const knowledge = closedKnowledgeById.get(npcId);
  if (!profile || !cast || !knowledge) return undefined;

  const shown = [...evidenceShownToNpc(state, npcId)]
    .map((evidenceId) => closedEvidence.get(evidenceId))
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  const testimony = deliveredTestimony(state, npcId);

  const known: ClosedStoryLine[] = [];
  const suspects: ClosedStoryLine[] = [];
  const unknown: ClosedStoryLine[] = [];
  const withheld: ClosedStoryLine[] = [];
  const witnessed: ClosedStoryLine[] = [];
  const authoritative: ClosedStoryLine[] = [];

  // 模板必须明确启用预演，且后续追问与本轮许可绑定到同一份证词。
  const modes = knowledge.persona?.modes;
  const permit = modes?.formal.when?.previewPermit && modes.followup.when?.testimonyId &&
    modes.followup.when.testimonyId === preview?.formalPermit?.testimonyId
    ? resolveFormalPermit(state, npcId, preview) : undefined;
  for (const fact of knowledge.facts) {
    if (fact.liftedByTestimony && (permit?.testimony.id === fact.liftedByTestimony ||
        testimony.some((t) => t.id === fact.liftedByTestimony))) continue;
    if (!conditionMet(state, npcId, fact.activeWhen)) continue;
    const factLine = line(fact.text, SOURCE[fact.source] ?? fact.source);
    if (fact.stance === "shareable") known.push(factLine);
    else if (fact.stance === "witnessed") witnessed.push(factLine);
    else if (fact.stance === "rumor") suspects.push(factLine);
    else if (fact.stance === "unknown") unknown.push(factLine);
    else if (fact.stance === "assumption") suspects.push(factLine);
    else if (fact.discloseWhen && conditionMet(state, npcId, fact.discloseWhen)) known.push(factLine);
    else withheld.push(factLine);
  }

  for (const entry of testimony) {
    // 正式证词只投影一次：放在 authoritative，witnessed 仅保留普通亲历事实。
    const taskIndex = closedTasks.findIndex((task) => task.id === entry.taskId);
    const source = entry.inferred ? "旧档推断" : "本人陈述";
    authoritative.push(line(
      `你已经正式说明：${entry.text}（来源：${source}；第${taskIndex + 1}步核对后；已对玩家交付${entry.inferred ? "，不是本轮新对话" : ""}）`,
      source,
    ));
  }
  if (shown.length > 0) {
    known.push(line(
      `对方已经向你出示过：${shown.map((entry) => entry.text).join("；")}`,
      "对方出示",
    ));
  }

  const present = state.room.scene.presentIds.includes(npcId);
  const locId = state.room.scene.locId;
  const sceneSpec = present ? knowledge.scenes[locId] : undefined;
  const locName = state.entities[locId]?.name ?? locId;
  const location = present
    ? { locId, locName, label: sceneSpec?.label ?? locName }
    : undefined;
  const scene = present
    ? [line(sceneSpec?.text ?? `你在${locName}。`, "你所在的位置")]
    : [];

  const playerLabel = knowledge.addresses.player;
  const addresses: Record<string, string> = {};
  if (player) addresses[player.id] = playerLabel;
  for (const [id, label] of Object.entries(knowledge.addresses)) {
    if (id !== "player") addresses[id] = label;
  }

  const premise = [
    line(closedStacks.setting.summary, SOURCE.case),
    line(`现在是${closedStacks.setting.playtest.timeLabel}之后的案发当晚。`, "时间"),
    line("玩家对你说的话可能只是猜测；只有你亲眼见过、档案或证据确认的才算事实。不要替玩家确认未公开的真相。", SOURCE.system),
  ];

  const mode = knowledge.persona ? modeOf(state, npcId, knowledge.persona.modes, permit) : undefined;
  const motive = knowledge.persona?.motives
    ? mode === knowledge.persona.modes.partial
      ? knowledge.persona.motives.partial ?? knowledge.persona.motives.before
      : mode === knowledge.persona.modes.formal
        ? knowledge.persona.motives.formal ?? knowledge.persona.motives.before
        : mode === knowledge.persona.modes.followup
          ? knowledge.persona.motives.after ?? knowledge.persona.motives.before
          : knowledge.persona.motives.before
    : cast.motive ?? "按你的性格和立场说话；只讲你知道、也愿意说的事，不主动交代你不想让人知道的部分。";
  const persona = knowledge.persona ? [
    line(`性格：${knowledge.persona.traits.join("、")}。`, "人物设定"),
    line(knowledge.persona.bond, "关系"),
    line(knowledge.persona.tone, "语气"),
    line(
      mode === knowledge.persona.modes.formal || mode === knowledge.persona.modes.followup
        ? knowledge.persona.stressAssured ?? knowledge.persona.stress
        : knowledge.persona.stress,
      "压力",
    ),
    ...(mode ? [line(`本轮阶段：${mode.label}。`, "披露阶段")] : []),
  ] : [];
  const stance: ClosedStoryLine[] = mode ? [
    { ...line(mode.direct, "直问"), audience: "direct" },
    { ...line(mode.bystander, "旁听"), audience: "bystander" },
  ] : [];
  const permitView = permit
    ? {
        // 必说：剧本真源里的证词原文（本轮明确许可，不等于已交付）。
        required: [line(permit.testimony.text, "本人陈述")],
        // 内部 typed exact：引擎不认剧本键/人名，只认这个正式许可派生字段。
        exact: { content: permit.testimony.text },
        // 可说：当前阶段允许公开分享的事实（仍只限本人可确认的部分）。
        allowed: knowledge.facts
          .filter((fact) => fact.stance === "shareable" && conditionMet(state, npcId, fact.activeWhen))
          .map((fact) => line(fact.text, SOURCE[fact.source] ?? fact.source)),
      }
    : undefined;

  return {
    premise,
    profile: [knowledge.identity, knowledge.relationship, `你称呼玩家：${playerLabel}`, `你现在的目标：${motive}`].join("\n"),
    persona,
    addresses,
    ...(location ? { location } : {}),
    scene,
    known,
    suspects,
    unknown,
    withheld,
    witnessed,
    stance,
    authoritative,
    ...(permitView ? { permit: permitView } : {}),
    memorySuppress: {
      exact: [legacyClosedSeedContent(npcId) ?? ""].filter(Boolean),
      dedupe: [
        ...testimony.map((entry) => ({
          tags: ["story", "closed_stacks", "核对"],
          contains: entry.text,
        })),
        { tags: [...LEGACY_CLOSED_SEED_TAGS], contains: LEGACY_CLOSED_SEED_OPENING },
      ],
    },
  };
}

/** 生产入口：story 依赖的第三个参数是关键词上下文，这里不使用；预演候选只在 WithPreview 里附加。 */
export function closedStacksKnowledge(state: Readonly<WorldState>, npcId: string, _contextText?: string): ClosedStoryView | undefined {
  return buildKnowledge(state, npcId);
}

/**
 * 纯函数预演入口（仅测试传 preview；没有任何路由或玩家输入能走到这里）。
 * 默认视图始终是不带许可的完整投影；许可版本只作为 permitCandidate 附加，
 * 由引擎在“同次真实直问本人且计划允许”时整体换用。
 */
export function closedStacksKnowledgeWithPreview(
  state: Readonly<WorldState>,
  npcId: string,
  preview: FormalPermitPreview,
): ClosedStoryView | undefined {
  const base = buildKnowledge(state, npcId);
  if (!base) return undefined;
  const candidate = buildKnowledge(state, npcId, preview);
  if (!candidate?.permit) return base;
  return { ...base, permitCandidate: candidate };
}

/** 只用于测试/诊断：确认模型输入里不含其他角色的 secret 或未来步骤。 */
export function knowledgeDiagnostics(state: Readonly<WorldState>, npcId: string) {
  const view = closedStacksKnowledge(state, npcId);
  const player = closedStacksPlayer(state);
  if (!view || !player) return undefined;
  return { npcId, text: JSON.stringify(view), completed: closedCompleted(player) };
}
