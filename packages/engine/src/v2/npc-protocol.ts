/**
 * NPC 输出协议（G2）：模型只选 speak/think/silent、台词、动作和确需的合法意图（换对象、换说话方式）；
 * id、speaker、默认回复对象、默认说话方式与投递边界由程序确定。
 * 不合法一律沉默：系统不会替模型把私语补成公开，也不会把自称是别人的话投出去。
 */
import { z } from "zod";
import type {
  ActorId, ConversationPolicy, MentalActivity, NpcDecision, Utterance, UtteranceModeDef,
} from "../../../shared/src/index.ts";
import { validateUtterance } from "./delivery.ts";
import { planReply } from "./npc-messages.ts";
import type { NpcPromptArgs } from "./npc-view.ts";

/**
 * 模型原始输出：zod 在边界解析一次，之后都是强类型（AGENTS §6 zod-first）。
 * 程序拥有的字段（id、掩护动作、系统提示）不在 schema 里，模型写了也会被剥掉。
 * speaker 只为识别伪造而保留：模型自称是别人说话时整轮拒绝。
 */
export const RawDecisionSchema = z.object({
  kind: z.enum(["speak", "think", "silent"]).optional(),
  utterance: z
    .object({
      content: z.string().optional(),
      action: z.string().optional(),
      mode: z.string().min(1).optional(),
      target: z.union([z.string().min(1), z.array(z.string().min(1))]).optional(),
      salience: z.number().optional(),
      speaker: z.string().optional(),
    })
    .optional(),
  mental: z
    .object({
      thought: z.string().optional(),
      plan: z.string().optional(),
      salience: z.number().optional(),
      about: z.array(z.string()).optional(),
    })
    .optional(),
  reason: z.string().optional(),
  speaker: z.string().optional(),
});
export type RawDecision = z.infer<typeof RawDecisionSchema>;

/** 去围栏 + 取首尾大括号（与 turn.parse 同样的容错，但不依赖 v1 的 TurnJson） */
export function parseDecision(raw: string): RawDecision | null {
  let text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  text = text.slice(a, b + 1);
  try {
    const parsed = RawDecisionSchema.safeParse(JSON.parse(text) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function strictJsonObjectOf(raw: string): Record<string, unknown> | null {
  const text = raw.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/i.exec(text);
  if (!fenced && (text.startsWith("```") || text.endsWith("```"))) return null;
  const body = fenced ? fenced[1]!.trim() : text;
  try {
    const value = JSON.parse(body) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

/**
 * NPC 编排专用：先走 `parseDecision` 的旧兼容路径（说明文字、半围栏等旧合法包）；
 * 只有旧解析失败后，才要求整个 trim 是单个 JSON object 或完整配对 json 围栏。
 * 严格校验优先；只有“显式 kind=speak、utterance 是对象、严格校验的**全部**
 * issue 都落在未消费的 mental 上”时，整段丢弃 mental 后再用同一 schema 重验。
 * 不修 about、不补思考、不碰其他字段；think/silent/缺 kind、坏 utterance、坏
 * speaker 等一律仍返回 null。
 */
export function parseDecisionForNpc(raw: string): RawDecision | null {
  const legacy = parseDecision(raw);
  if (legacy) return legacy;

  const value = strictJsonObjectOf(raw);
  if (!value) return null;

  const check = RawDecisionSchema.safeParse(value);
  if (check.success) return check.data;
  if (value.kind !== "speak") return null;
  if (typeof value.utterance !== "object" || value.utterance === null || Array.isArray(value.utterance)) return null;
  const utterance = value.utterance as Record<string, unknown>;
  if (typeof utterance.content !== "string" && typeof utterance.action !== "string") return null;
  if (typeof value.mental !== "object" || value.mental === null || Array.isArray(value.mental)) return null;
  if (check.error.issues.length === 0) return null;
  if (!check.error.issues.every((issue) => issue.path[0] === "mental")) return null;

  const withoutMental: Record<string, unknown> = { ...value };
  delete withoutMental.mental;
  const reparsed = RawDecisionSchema.safeParse(withoutMental);
  return reparsed.success ? reparsed.data : null;
}

/**
 * 剧情视图下，模型只看到角色称呼；这里把模型给出的称呼/实际 ActorId 确定映射回在场 ActorId。
 * - 只接受在场者、且映射唯一；不把未知名字猜成玩家。
 * - 模型没写 target 时由 planReply 给默认对象，不在这里猜。
 */
export function resolveStoryTarget(
  args: NpcPromptArgs,
  raw: unknown,
  requireTarget: boolean,
): { ok: true; target?: string } | { ok: false; reason: string } {
  const present = args.present ?? [];
  const presentIds = new Set(present.map((p) => p.id));
  if (raw !== undefined && (Array.isArray(raw) || typeof raw !== "string")) return { ok: false, reason: "bad_target" };
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "all") return requireTarget ? { ok: false, reason: "bad_target" } : { ok: true };
  // 自指（含本人称呼“你”）永远不是合法的回复对象。
  if (value === args.npcId || value === "你" || value === args.story?.addresses?.[args.npcId]) {
    return { ok: false, reason: "self_target" };
  }
  const matches = new Map<string, number>();
  for (const p of present) {
    const labels = new Set<string>([p.id]);
    const alias = args.story?.addresses?.[p.id];
    if (alias) {
      labels.add(alias);
      const short = alias.replace(/\s*[（(].*$/u, "").trim();
      if (short) labels.add(short);
    }
    for (const label of labels) {
      if (label === value) matches.set(p.id, (matches.get(p.id) ?? 0) + 1);
    }
  }
  const ids = [...matches.keys()];
  if (ids.length === 0) return { ok: false, reason: "unknown_target" };
  if (ids.length > 1) return { ok: false, reason: "ambiguous_target" };
  if (ids[0] === args.npcId) return { ok: false, reason: "self_target" };
  return { ok: true, target: ids[0] };
}

function mentalOf(
  raw: RawDecision["mental"],
  npcId: ActorId,
  policy: ConversationPolicy,
): MentalActivity | null {
  if (!raw || typeof raw.thought !== "string" || !raw.thought.trim()) return null;
  if (raw.thought.length > policy.maxThought) return null;
  const salience = typeof raw.salience === "number" ? Math.min(5, Math.max(1, Math.round(raw.salience))) : 3;
  const mental: MentalActivity = { actorId: npcId, thought: raw.thought.trim(), salience };
  if (typeof raw.plan === "string" && raw.plan.trim() && raw.plan.length <= policy.maxPlan) mental.plan = raw.plan.trim();
  if (Array.isArray(raw.about)) mental.about = raw.about.filter((x): x is ActorId => typeof x === "string").slice(0, 8);
  return mental;
}

const silent = (reason: string): NpcDecision => ({ kind: "silent", reason });

/** 一句 speak：补程序字段 → 校验意图 → 复用 validateUtterance；任何一步不合法都沉默。 */
function speakOf(
  u: NonNullable<RawDecision["utterance"]>,
  claimed: string | undefined,
  args: NpcPromptArgs,
  modes: Map<string, UtteranceModeDef>,
  policy: ConversationPolicy,
): NpcDecision {
  // 两处 speaker 都要查：外层伪造不能被内层正确值覆盖。
  for (const who of [claimed, u.speaker]) {
    if (who !== undefined && who !== args.npcId) return silent("forged_speaker");
  }
  const plan = planReply(args, modes, policy);
  if (plan.privateBoundary === "ambiguous") return silent("ambiguous_private");
  let modeId: string;
  let target: ActorId | undefined;
  if (plan.privateBoundary) {
    // 非公开输入的回复封顶：同模式、同对象；显式改成公开/换人/换方式一律拒绝。
    if (!plan.privateBoundary.speakerPresent) return silent("target_absent");
    if (u.mode !== undefined && u.mode.trim() !== plan.privateBoundary.mode) return silent("private_boundary");
    if (u.target !== undefined) {
      if (Array.isArray(u.target) || u.target === "all") return silent("private_boundary");
      if (args.story) {
        const resolved = resolveStoryTarget(args, u.target, true);
        if (!resolved.ok || resolved.target !== plan.privateBoundary.speaker) return silent("private_boundary");
      } else if (u.target !== plan.privateBoundary.speaker) {
        return silent("private_boundary");
      }
    }
    modeId = plan.privateBoundary.mode;
    target = plan.privateBoundary.speaker;
  } else {
    modeId = u.mode?.trim() || plan.defaultMode;
    const mode = modes.get(modeId);
    if (!mode) return silent("unknown_mode");
    const needsTarget = mode.requiresTarget === true;
    if (u.target === undefined) {
      if (needsTarget) {
        target = plan.defaultTarget;
        if (target === undefined) return silent("missing_target");
      }
    } else {
      // 数组、给需要目标的说话方式写 @所有人，都不是合法意图。
      if (Array.isArray(u.target) || (u.target === "all" && needsTarget)) return silent("bad_target");
      if (args.story) {
        const resolved = resolveStoryTarget(args, u.target, needsTarget);
        if (!resolved.ok) return silent(resolved.reason);
        target = resolved.target;
      } else {
        target = u.target === "all" ? undefined : u.target;
      }
      // 不需要目标的说话方式不接受具体对象：要么公开，要么换一个需要目标的方式。
      if (target !== undefined && !needsTarget) return silent("bad_target");
    }
  }
  const mode = modes.get(modeId);
  if (!mode) return silent("unknown_mode");
  // 模式允许任意在场性（如 dm）时，NPC 收件人的身份真源是本房 state.entities：
  // 必须存在、active、且 kind 为 plr/npc；地点/物品/墓碑/不存在一律拒绝。
  // 在场名单只影响“谁在场”，不能替代实体存在性（只凭名单放行会放过投影视图里没有的对象）。
  // 离场但还活着的角色仍可私信（targetPresence=any 的既有语义），不新增离线投递。
  if (target !== undefined && mode.targetPresence === "any") {
    const entity = args.state.entities[target];
    const isActor = entity !== undefined && (entity.kind === "plr" || entity.kind === "npc");
    if (!entity || entity.status !== "active" || !isActor) return silent("unknown_target");
  }
  const utterance: Utterance = {
    id: `utt_${args.npcId}_${args.turnKey ?? args.state.clock.tick ?? 0}`,
    speaker: args.npcId,
    mode: modeId,
    ...(target ? { target } : {}),
    ...(typeof u.content === "string" ? { content: u.content } : {}),
    ...(typeof u.action === "string" ? { action: u.action } : {}),
    ...(typeof u.salience === "number" ? { salience: u.salience } : {}),
  };
  const present = args.state.room.scene.presentIds ?? [];
  const v = validateUtterance(utterance, modes, policy, present);
  return v.ok && v.value ? { kind: "speak", utterance: v.value } : silent(v.code ?? "bad_utterance");
}

/** 模型输出降级：不合法就 silent / think，绝不让坏数据变成 world 变更。 */
export function coerceDecision(
  raw: RawDecision,
  args: NpcPromptArgs,
  modes: Map<string, UtteranceModeDef>,
  policy: ConversationPolicy,
): NpcDecision {
  if (args.listening || args.hardCapReached) {
    const m = mentalOf(raw.mental, args.npcId, policy);
    return m ? { kind: "think", mental: m } : silent("phase_or_cap");
  }
  if (raw.kind === "think") {
    const m = mentalOf(raw.mental, args.npcId, policy);
    return m ? { kind: "think", mental: m } : silent("bad_mental");
  }
  if (raw.kind === "speak" && raw.utterance) return speakOf(raw.utterance, raw.speaker, args, modes, policy);
  return silent(typeof raw.reason === "string" ? raw.reason : "no_speech");
}
