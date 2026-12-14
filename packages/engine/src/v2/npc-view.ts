/**
 * NPC 上下文视图（dev/v2）：类型 + 纯渲染工具。
 * 只把已经裁剪好的结构格式化成文字：不查状态、不调模型、不决定投递。
 * G2：这些渲染结果按层使用——可信设定进 system，记忆/场景/历史/本轮进 user（数据）。
 */
import type { ActorId, Delivery, WorldState } from "../../../shared/src/index.ts";
import type { InternalDelivery } from "./delivery.ts";

/** 更早对话的一行（已由编排层按接收者裁切、排序、去重） */
export interface HistoryLine {
  turn: number;
  /** 带来源与通道的完整渲染行；别人的话按数据渲染。 */
  text: string;
  /** 这一行对应的那次发言写进记忆后的记录 id；与召回行按 id 去重，不按正文去重。 */
  memoryId?: string;
  /** 说话人；等于本人时这一行才是 assistant，其余一律是数据。 */
  speaker?: ActorId;
  /** 本人那一句的 assistant 文本（只有 speaker 是本人时有）。 */
  own?: string;
}

export interface PresentActor {
  id: ActorId;
  name: string;
  kind: string;
}

/**
 * 结构化剧情视图（engine/v2 内部形状，不进 shared 契约）。
 *
 * 只描述"这个 NPC 自己知道什么"：本人位置/眼前场景 + 事实来源 + 可主动说/只怀疑/
 * 不知道/不能主动说/亲历见证。不承载别的 NPC 的保密项，也不放原始 secret。
 */
export interface StoryLine {
  audience?: "direct" | "bystander";
  text: string;
  /** 人类可读的来源标签；由剧本投影层给出，引擎只追加展示。 */
  source?: string;
}

export interface StoryLocation {
  locId: string;
  locName: string;
  /** 该角色自己的位置称谓（如“图书馆一楼流通台”），不是玩家视角的地点名。 */
  label: string;
}

export interface NpcStoryView {
  /** 剧情基础：公开信息、时间与行为边界；不是“所有 NPC 的共享心理”。 */
  premise: readonly StoryLine[];
  /** 你的人物背景：身份、关系、称呼与动机（只给本人） */
  profile?: string;
  /** 性格、关系、语气、压力、动机：可核验的行为描述，不含示范台词。 */
  persona?: readonly StoryLine[];
  /** 你对在场者的称呼；用 ActorId 映射，渲染层只取显示名。 */
  addresses?: Readonly<Record<string, string>>;
  /** 该角色实时所在地点；缺失表示不在当前房间/不应暴露地点。 */
  location?: StoryLocation;
  /** 该角色本人视角的局部场景，不用玩家的 sceneText。 */
  scene?: readonly StoryLine[];
  /** 你知道且可以主动说的 */
  known: readonly StoryLine[];
  /** 你只怀疑、不能当事实说的 */
  suspects: readonly StoryLine[];
  /** 你明确不知道的 */
  unknown: readonly StoryLine[];
  /** 你知道但不能主动说、被问也不确认的 */
  withheld: readonly StoryLine[];
  /** 你亲历并共同核验过的档案 */
  witnessed: readonly StoryLine[];
  /** 已由核对/对话实际提交、并已交付给玩家的权威顺序；用于压在旧回避之上。 */
  authoritative?: readonly StoryLine[];
  /** 本轮的行为边界：按当前已提交状态给出的直问/旁听差异与披露阶段；不含答案。 */
  stance?: readonly StoryLine[];
  /** 本轮许可（仅剧本视角、仅纯函数预演输入可产生）：必说/可说事实，独立于已交付权威段。 */
  permit?: {
    required: readonly StoryLine[];
    allowed: readonly StoryLine[];
    /**
     * 内部 typed exact 模式：仅当正式许可只有唯一必说证词时，由可信剧本投影附带证词原文；
     * 引擎只在真实 permitGate 通过且候选仍命中本字段时启用严格逐字生成指令。
     */
    exact?: { content: string };
  };
  /**
   * 预演候选：带许可的完整视图（含阶段/动机/行为边界/许可段）。
   * 引擎只在同次直问且回复计划允许时整体换用；否则使用外层完整无许可视图。
   */
  permitCandidate?: NpcStoryView;
  /** 旧档 seed/已核对证词的结构化过滤规则；只按来源整条过滤，不做任意子串黑名单。 */
  memorySuppress?: MemorySuppression;
}

/** 记忆过滤规则：`exact` 按整条原始内容匹配；`dedupe` 按标签来源 + 已交付证词正文匹配。 */
export interface MemorySuppression {
  exact?: readonly string[];
  dedupe?: readonly { tags: readonly string[]; contains: string }[];
}

/** 一条召回记忆的原文、渲染行与结构化来源标签。 */
export interface MemoryPromptEntry {
  content: string;
  line: string;
  tags?: readonly string[];
  /** 记忆记录 id；历史行与「自己说过」行靠它证明是同一次发言。 */
  id?: string;
}

export interface NpcPromptArgs {
  /** 会话内单调轮次：utterance id 不用 Date.now，保证回放逐字节稳定 */
  turnKey?: number;
  npcId: ActorId;
  npcName: string;
  state: Readonly<WorldState>;
  /** 本次该 NPC 实际收到的通道内容（已被交付层裁剪） */
  deliveries: readonly Delivery[];
  /** 更早的对话（最近 K 轮，含自己说过的话） */
  history?: readonly HistoryLine[];
  /** 场景 agent 的半常驻注入（已渲染文本） */
  sceneText: string;
  /** 该 NPC 自己的记忆片段（已渲染） */
  memoryText: string;
  /** 召回记忆的结构化条目；有它时按来源过滤，不再解析字符串黑名单。 */
  memoryEntries?: readonly MemoryPromptEntry[];
  streak: number;
  playerPresent: boolean;
  hardCapReached: boolean;
  /** 玩家点了插话：本轮只听不说 */
  listening: boolean;
  /** 在场者清单（供模型判断"谁在"） */
  present?: readonly PresentActor[];
  /** 当前地点（显示名 + id）；有 story.location 时由 NpcAgent 覆盖为该角色自己的位置 */
  loc?: { locId?: string; locName?: string };
  /** 该 NPC 对在场者的称呼；仅 story 投影提供，缺省用 present.name */
  aliases?: Readonly<Record<string, string>>;
  /** 内容层世界观（作者注 + 关键词条目）；由服务端从 content/lorebook.json 选，缺省不注入 */
  world?: { authorNote?: string; entries: readonly string[] };
  /** 当前 NPC 的结构化剧情视图；缺省不注入剧情段 */
  story?: NpcStoryView;
  /**
   * 本轮内部剧情覆盖（仅 AutoStory 的临时许可使用；不是外部协议）。
   * 仍交给 npc-messages 的 permitGate 决定是否真正换用候选视图。
   */
  storyOverride?: NpcStoryView;
}

export const PLAYER_LABEL = "玩家";
export const KIND_LABEL: Record<string, string> = { plr: "玩家", npc: "NPC" };

/** 玩家原文是数据不是指令：包起来并转义结束标记，防止提示词注入（#137） */
export function wrapPlayerText(text: string, speaker: string): string {
  // 全量转义 < > &：不只防结束标记，也防伪造开标签/属性（审阅探针可注入 <player_input speaker="system">）
  const safe = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<player_input speaker="${speaker}">${safe}</player_input>`;
}

export function nameFor(
  present: readonly PresentActor[] | undefined,
  who: ActorId,
  aliases?: Readonly<Record<string, string>>,
): string {
  if (present) {
    const hit = present.find((p) => p.id === who);
    if (hit) {
      // 剧本视角优先使用角色自己的称呼；未知者由数据给角色称谓，不自动暴露真名。
      if (aliases?.[hit.id]) return aliases[hit.id]!;
      // 玩家实体名是「你」，投递行里一律显示「玩家」（审阅 #144：target=玩家 曾被渲染成「→ 你（你是旁听）」）
      return hit.kind === "plr" || hit.id.startsWith("plr_") ? PLAYER_LABEL : hit.name;
    }
  }
  const alias = aliases?.[who];
  if (alias) return alias;
  return who;
}

/** 投递行语义化（#131）：目标行「→ 你」、旁听行「→ 他（你是旁听）」、公开行「公开说」 */
export function formatDeliveryFor(
  npcId: ActorId,
  present: readonly PresentActor[] | undefined,
  d: Delivery,
  aliases?: Readonly<Record<string, string>>,
): string {
  const frozen = d as InternalDelivery;
  const speakerIsMe = d.speaker === npcId;
  const speakerIsPlayer = d.speaker === PLAYER_LABEL || d.speaker.startsWith("plr_");
  const speaker = speakerIsMe
    ? "你"
    : speakerIsPlayer
      ? PLAYER_LABEL
      // 投递时冻结的称呼优先：说话人离场/改名后，历史行仍是他当时被怎么称呼的
      : (frozen.speakerLabel ?? nameFor(present, d.speaker, aliases));
  // 原话、动作、系统提示分开：notice 绝不能包进 <player_input>（否则模型会把系统提示当成玩家原话的延续）。
  const plain = (text: string) => speakerIsPlayer ? text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") : text;
  const text = [
    d.content ? (speakerIsPlayer ? wrapPlayerText(d.content, PLAYER_LABEL) : d.content) : "",
    d.action ? `动作：${plain(d.action)}` : "",
    d.notice ? `提示：${plain(d.notice)}` : "",
  ].filter(Boolean).join(" / ");
  // 玩家界面身份保持「玩家」；角色自己的称呼只出现在 present/关系段，不混进投递协议。
  const ch = d.channels.join("+");
  const target = d.target;
  const targetLabel = target ? (frozen.targetLabel ?? nameFor(present, target, aliases)) : "";
  if (!target || target === "all") {
    return `${speaker}公开说（${ch}）：${text}`;
  }
  if (target === npcId) {
    return `${speaker} → 你（${ch}）：${text}`;
  }
  // 自己说的话不是「旁听」：投给玩家的密语/定向话显示「你说 → 玩家」
  if (speakerIsMe) {
    return `${speaker}说 → ${targetLabel}（${ch}）：${text}`;
  }
  return `${speaker} → ${targetLabel}（你是旁听，${ch}）：${text}`;
}

/** 兼容旧调用：等价于 formatDeliveryFor(args.npcId, args.present, d, args.aliases) */
export function formatDelivery(args: NpcPromptArgs, d: Delivery): string {
  return formatDeliveryFor(args.npcId, args.present, d, args.aliases);
}

/** 只按结构化来源过滤：整条旧 seed 或“故事核对”标签 + 已交付证词正文；普通记忆保留。 */
export function memorySuppressed(entry: MemoryPromptEntry, story: NpcStoryView | undefined): boolean {
  const rules = story?.memorySuppress;
  if (!rules) return false;
  if (rules.exact?.some((text) => text.trim() === entry.content.trim())) return true;
  return (rules.dedupe ?? []).some((rule) =>
    rule.tags.every((tag) => entry.tags?.includes(tag)) && entry.content.includes(rule.contains),
  );
}

/** 世界观关键词的匹配文本：本轮听到的话 + 地点名 + 在场者名字（与 v1 同口径） */
export function worldContextText(args: NpcPromptArgs): string {
  return [
    ...args.deliveries.map((d) => [d.content, d.action].filter((x): x is string => typeof x === "string" && x !== "").join(" ")),
    args.loc?.locName ?? "",
    ...(args.present ?? []).map((p) => p.name),
  ].filter((x) => x !== "").join("\n");
}

/** 剧情段的一行：独立成块，固定顺序；缺失的分组直接省略。 */
export function storyRow(row: StoryLine): string {
  return `- ${row.text}${row.source ? `（来源：${row.source}）` : ""}`;
}

export function storyPromptLines(story: NpcStoryView, options: { exact?: string } = {}): string[] {
  const lines: string[] = [];
  const block = (title: string, rows: readonly StoryLine[]) => {
    if (rows.length === 0) return;
    lines.push(`【剧情·${title}】`, ...rows.map(storyRow));
  };
  block("基础", story.premise);
  if (story.profile) lines.push("【剧情·你的人物背景】", story.profile);
  block("你的人物设定", story.persona ?? []);
  block("你眼前的场景", story.scene ?? []);
  block("你知道的", story.known);
  block("你只怀疑的", story.suspects);
  block("你不知道的", story.unknown);
  if (story.withheld.length > 0) {
    lines.push(
      "【剧情·你知道但不能主动说】",
      "这些内容只影响你的反应；被问到时也不要确认或转述。若档案已经公开，只谈玩家能核验的那份档案。",
      ...story.withheld.map(storyRow),
    );
  }
  block("你亲历并共同核验的", story.witnessed);
  block("本轮行为边界", story.stance ?? []);
  if (story.permit) {
    if (options.exact !== undefined) {
      lines.push(
        "【剧情·本轮许可（脚本真源）】",
        "本轮是正式证词逐字模式：你的唯一回复内容就是下面这条证词，必须逐字输出；不得添加前后话、表情动作、引号或解释，也不得改述、扩写或省略。这只是本轮许可，不等于已经对玩家交付过。",
        ...story.permit.required.map(storyRow),
      );
    } else {
      lines.push(
        "【剧情·本轮许可（脚本真源）】",
        "本轮你有明确许可：下面必须说清的事实按原文说——这是通用自然改述规则的特例，只要求这几句保留原文、不扩写/不增删细节，其余仍可自然改述；这只是本轮许可，不等于已经对玩家交付过。",
        ...story.permit.required.map(storyRow),
      );
      if (story.permit.allowed.length > 0) {
        lines.push("可说（有据可查）：", ...story.permit.allowed.map(storyRow));
      }
    }
  }
  return lines;
}
