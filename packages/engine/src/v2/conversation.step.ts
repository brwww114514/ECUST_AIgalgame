/**
 * 单轮群聊结算（dev/v2）：从宿主拆出，保持 conversation.ts 在 300 行以内。
 * 这里只做编排：投递 → 并行 NPC 决策 → 审核 → 一次性 Proposal；不直接写状态。
 * 每个私有步骤都控制在 50 行以内（AGENTS.md §6）；runStep 只保留顺序。
 */
import { createHash } from "node:crypto";
import { expectAttrsFor } from "../attr-expect.ts";
import { isRoomSyncFault } from "../store-write.ts";
import {
  createRestrictedWriteAuthority, proposalSignature, snapshotProposal, snapshotProposals,
  type RestrictedWriteGrant, type RestrictedWriteOpenContext, type RestrictedWriteOpenResult,
} from "../restricted-writes.ts";
import type { ArbiterApplyResult } from "../arbiter.ts";
import type {
  ActorId, AttrExpectation, ConversationEvent, ConversationSessionV2, ConversationTurnInput,
  Delivery, Envelope, Id, MemoryHit, NpcOutcome, Proposal, RoomId, Utterance, WorldState,
} from "../../../shared/src/index.ts";
import { deliver, validateUtterance, type InternalDelivery } from "./delivery.ts";
import type {
  AutoStoryFinalizeResult, AutoStoryPlan, AutoStoryPrepareResult, AutoStorySettleResult,
} from "./auto-story.ts";
import type { UtteranceModeDef } from "../../../shared/src/index.ts";
import { shouldWake, type SceneManager } from "./scene.ts";
import { fitMemoryContent, mentalFields, mentalProposal, memoryProposals, publicSceneText, utteranceFields } from "./conversation.helpers.ts";
import type { ConversationDeps } from "./conversation.ts";
import { MAX_RECENT_ROUNDS, type RecentRound } from "./conversation-snapshot.ts";
import {
  formatDeliveryFor, type HistoryLine, type MemoryPromptEntry, type NpcDecisionResult, type PresentActor,
} from "./npc-agent.ts";
import type { TalkChannel } from "./talk-budget.ts";

// 唯一可信实例：只在模块私有持有；Arbiter 通过导出的验签函数只认这一实例的 grant。
const atomicWrites = createRestrictedWriteAuthority();

/** 只导出验签；Arbiter 只认这个私有实例签出的 grant，其他实例无法兑换。 */
export function verifyRestrictedWrites(
  grant: unknown,
  ctx: RestrictedWriteOpenContext,
): RestrictedWriteOpenResult {
  return atomicWrites.verify(grant, ctx);
}

/** 重放一次落盘失败所需的全部输入；宿主重试时用同一 cause + expectedSeq + expectAttrs 重新裁决 */
export interface StoreRetry {
  ops: Proposal[];
  cause: Envelope;
  expectedSeq: number;
  expectAttrs: AttrExpectation[];
  /** 原子自动剧情批次重试时必须带上同一份受限写能力，否则受限键 E_FORBIDDEN。 */
  restrictedWrites?: RestrictedWriteGrant;
}

export class StoreFlushError extends Error {
  constructor(
    readonly roomId: string,
    readonly applied: ArbiterApplyResult,
    message = "store.flush failed",
    readonly retry?: StoreRetry,
    readonly fresh: InternalDelivery[] = [],
    readonly outcomes: NpcOutcome[] = [],
    readonly autoStoryTarget?: ActorId,
  ) {
    super(message);
  }
}

const CHANNEL: TalkChannel = "scene";
/** 更早对话的硬字符上限：超出丢最旧的行，避免一个话痨挤爆上下文 */
const HISTORY_MAX_CHARS = 1800;

/**
 * ① 每个会话记住"已经成功提交的投递"，给下轮 NPC 做上下文。
 * Delivery 自带逐接收方 channels，原文里没有的通道不会出现在这里，可见性天然保持。
 * 近期历史是生产会话的内部字段（随快照持久化），不再用 WeakMap：WeakMap 重启即丢。
 */
type SessionWithRecent = ConversationSessionV2 & { recent?: RecentRound[] };

export function recentOf(s: ConversationSessionV2): readonly RecentRound[] {
  const rounds = (s as SessionWithRecent).recent ?? [];
  return rounds.slice(-MAX_RECENT_ROUNDS);
}

export function rememberRecent(s: ConversationSessionV2, turn: number, fresh: readonly InternalDelivery[]): void {
  if (!fresh.length) return;
  const rounds = [...recentOf(s), { turn, deliveries: [...fresh] }];
  (s as SessionWithRecent).recent = rounds.slice(-MAX_RECENT_ROUNDS);
}

export function __resetRecentForTest(s: ConversationSessionV2): void {
  delete (s as SessionWithRecent).recent;
}

type CommitFn = (s: ConversationSessionV2, applied: ArbiterApplyResult, outcomes: NpcOutcome[]) => Promise<ConversationEvent>;
type NpcResult = NpcDecisionResult & { npcId: ActorId };
type PlayerResult =
  | { aborted: true }
  | { aborted: false; utterance?: Utterance; deliveries: ConversationEvent[] };

/**
 * 目标 NPC 已通过审核、但尚未获 finalize 许可的候选。
 * 暂存期间不能 recordSent / 进 out / fresh / memory / outcomes；通过后才按原位置发布。
 */
interface AutoTargetStage {
  targetId: ActorId;
  deliveries: InternalDelivery[];
  /** 仅目标对玩家的公开副本；finalize 只能看这份。 */
  visible: InternalDelivery[];
  proposals: Proposal[];
  outcome: NpcOutcome;
  outIndex: number;
  freshIndex: number;
  proposalIndex: number;
  outcomeIndex: number;
}

interface StepCtx {
  deps: ConversationDeps;
  s: ConversationSessionV2;
  input: ConversationTurnInput;
  out: ConversationEvent[];
  now: number;
  state: WorldState;
  present: readonly ActorId[];
  actors: readonly PresentActor[];
  nameOf: (id: ActorId) => string;
  kindOf: (id: ActorId) => string | undefined;
  playerId?: ActorId;
  seq: number;
  commit: CommitFn;
  proposals: Proposal[];
  /** 本轮通过审核的投递，提交成功后才写入 recentBySession */
  fresh: InternalDelivery[];
  outcomes: NpcOutcome[];
  /** 本轮 AutoStory 临时计划；只活在 ctx，不写会话/快照/外部输出。 */
  autoStory?: AutoStoryPlan;
  /** prepare 时已验证并吞下的 reservation；proof 独立于可被端口改写的 plan。 */
  autoStoryReservation?: AutoStoryReservationProof;
  /** 已获 finalize 批准、待提交的目标；仅用于 pendingFlush 成功后补记冷却。 */
  autoStoryTarget?: ActorId;
  /** 本步内各角色当时的剧情视图（称呼表）；按角色缓存，投递与历史渲染共用 */
  views: Map<ActorId, ReturnType<ConversationDeps["npc"]["storyView"]>>;
  /** 本轮 atomic 自动剧情成功后的受限写能力；只交给同一轮 commitStep/重试。 */
  restrictedWrites?: RestrictedWriteGrant;
}

interface AutoStoryReservationProof {
  preSeq: number;
  postSeq: number;
  state: WorldState;
  stateFingerprint: string;
  roomId: RoomId;
  plan: AutoStoryPlan;
  reservation: NonNullable<AutoStoryPlan["reservation"]>;
  targetId: ActorId;
}

/** 已暂存、等待唯一终回执的原子自动剧情目标。 */
interface AtomicAutoStoryState {
  stage: AutoTargetStage;
  business: readonly Proposal[];
  expectedReceipt: Proposal;
  /** 只用于关联本次 port settle 的不可序列化 token，不是 Arbiter 写能力。 */
  portToken: object;
  targetId: ActorId;
  clientTurnId: string;
  requestFingerprint: string;
  reservation: AutoStoryReservationProof;
}

type AutoStoryFinalizeOutcome =
  | { kind: "published" }
  | { kind: "dropped"; atomicAttempted?: boolean }
  | { kind: "atomic"; atomic: AtomicAutoStoryState };

function autoStoryRequestFingerprint(
  roomId: RoomId, clientTurnId: string, utterance: Utterance, playerId: ActorId, targetId: ActorId,
): string {
  const request = {
    roomId, clientTurnId, playerId, targetId,
    speaker: utterance.speaker, mode: utterance.mode, target: utterance.target ?? null,
    content: utterance.content ?? null, action: utterance.action ?? null,
    coverAction: utterance.coverAction ?? null, notice: utterance.notice ?? null,
    salience: utterance.salience ?? null,
  };
  return createHash("sha256").update(JSON.stringify(request)).digest("hex");
}

/** 统一 turn 口径：day*100+tick（#135；写入侧同口径，老存档在 memory 里归一） */
export function turnNow(state: WorldState): number {
  return (state.clock.day ?? 0) * 100 + (state.clock.tick ?? 0);
}

function targetsOf(u: Utterance | undefined): ActorId[] {
  const t = u?.target;
  if (!t || t === "all") return [];
  return Array.isArray(t) ? [...t] : [t];
}

/** 接收者 `to` 当时怎么称呼 `who`：剧情房间用角色自己的称呼表，普通房间用实体名（玩家统一「玩家」） */
function labelFor(ctx: StepCtx, to: ActorId, who: ActorId): string {
  let view = ctx.views.get(to);
  if (view === undefined) {
    view = ctx.deps.npc.storyView(ctx.state, to);
    ctx.views.set(to, view);
  }
  const alias = view?.addresses?.[who];
  if (alias) return alias;
  const entity = ctx.state.entities[who];
  if (!entity) return who;
  return entity.kind === "plr" ? "玩家" : entity.name;
}

const labeler = (ctx: StepCtx) => (to: ActorId, who: ActorId): string => labelFor(ctx, to, who);

/** ① 插话：切 phase；若同一请求带了台词，就继续走玩家发言流程（#136 不再丢这句话） */
function interject(ctx: StepCtx): boolean {
  const { s, input, out, now, present, kindOf } = ctx;
  if (!input.interject) return false;
  // 插话对象必须是在场 NPC：不能拿任意 id 把会话切进 listening（#136）
  if (!present.includes(input.interject) || kindOf(input.interject) !== "npc") {
    out.push({ type: "conversation.error", sessionId: s.id, code: "E_REF_NOT_FOUND", message: "interject target is not a present NPC" });
    return true;
  }
  s.phase = "listening";
  s.listenSince = now;
  out.push({ type: "conversation.phase", sessionId: s.id, phase: "listening" });
  // 同一请求带了台词就继续走玩家发言流程，不扔这句话（#136）
  return !input.utterance;
}

/** ② 玩家发言：校验 + 审核必须在投递之前，坏话绝不能被别人看见 */
async function playerStep(ctx: StepCtx): Promise<PlayerResult> {
  const { deps, s, input, out, present, nameOf, state, seq } = ctx;
  const raw = input.utterance;
  if (!raw) return { aborted: false, deliveries: [] };
  const v = validateUtterance(raw, deps.modes, deps.policy, present);
  if (!v.ok || !v.value) {
    out.push({
      type: "conversation.error", sessionId: s.id,
      code: v.code ?? "E_SCHEMA_INVALID", message: v.message ?? deps.policy.messages.invalidUtterance,
    });
    return { aborted: true };
  }
  const utterance = v.value;
  const review = await deps.audit.review({
    roomId: s.roomId, actorId: utterance.speaker,
    playerInput: utterance.content ?? utterance.action ?? "", fields: utteranceFields(utterance),
  });
  if (review.kind === "blocked") {
    const p = await deps.audit.punishPlayer({
      roomId: s.roomId, actorId: utterance.speaker, clientTurnId: input.clientTurnId,
      verdict: review.verdict, state, seq,
    });
    out.push({ type: "conversation.notice", text: p.text, facts: p.facts });
    return { aborted: true };
  }
  if (review.kind === "unavailable") {
    out.push({ type: "conversation.error", sessionId: s.id, code: "E_CONTENT_BLOCKED", message: deps.policy.messages.auditUnavailable });
    return { aborted: true };
  }
  // 行动点：与 v1 同源（`TurnActionPolicy`）。旧存档没有该属性 → 不扣也不拦。
  const actionPolicy = typeof deps.actionPolicy === "function" ? deps.actionPolicy(ctx.state) : deps.actionPolicy;
  const cost = actionPolicy?.costPerTurn ?? 0;
  const actionKey = actionPolicy?.attrKey;
  if (cost > 0 && actionKey && ctx.kindOf(utterance.speaker) === "plr") {
    const points = ctx.state.entities[utterance.speaker]?.attrs?.[actionKey];
    if (typeof points === "number") {
      if (points < cost) {
        out.push({
          type: "conversation.error", sessionId: s.id, code: "E_PRECONDITION",
          message: deps.policy.messages.actionPointsInsufficient.replace("{now}", String(points)).replace("{cost}", String(cost)),
        });
        return { aborted: true };
      }
      // 排在最前：与 v1 一致，扣点在整批里先于其它提案；mustKeep 保证余额不足时整批回滚
      ctx.proposals.push({ op: "attr.delta", args: { entityId: utterance.speaker, key: actionKey, delta: -cost, mustKeep: true }, reason: "行动消耗" });
    }
  }
  const deliveries: ConversationEvent[] = deliver(utterance, { recipients: present, modes: deps.modes, noticeFor: nameOf, nameOf, labelFor: labeler(ctx) })
    .map((d) => ({ type: "conversation.utterance" as const, delivery: d }));
  return { aborted: false, utterance, deliveries };
}

/** ③ 换地点/多目标唤醒；返回场景事件，顺序由 order 决定 */
async function wakeStep(ctx: StepCtx, utterance: Utterance | undefined, deliveries: ConversationEvent[]): Promise<ConversationEvent[]> {
  const { deps, s, state } = ctx;
  const locationChanged = !!s.lastLocId && s.lastLocId !== state.room.scene.locId;
  const currentLocId = state.room.scene.locId;
  const loc = locationChanged
    ? { ...(currentLocId ? { locId: currentLocId } : {}), ...(currentLocId && state.entities[currentLocId]?.name ? { locName: state.entities[currentLocId]!.name } : {}) }
    : (deps.scene.location(s.id) ?? { locId: currentLocId });
  const wake = shouldWake({
    utterance, locationChanged,
    wakeOnMultiTarget: deps.wakeOnMultiTarget ?? deps.policy.wakeOnMultiTarget,
    wakeOnLocationChange: deps.wakeOnLocationChange ?? deps.policy.wakeOnLocationChange,
  });
  if (!wake) return [];
  // 共享场景总结只读 public 通道：悄悄话/暗号的正文不进 SceneAgent 的 recent
  const received = deliveries.flatMap((e) => (e.type === "conversation.utterance" ? [e.delivery] : []));
  const recent = publicSceneText(received, deps.modes);
  const beat = await deps.scene.wake(s.id, s.roomId, wake, recent, loc);
  s.sceneBeats.push(beat);
  return [{ type: "conversation.scene", beat }];
}

/** ④ 玩家记忆草稿 + 连续 NPC 发言计数 */
function playerMemory(ctx: StepCtx, utterance?: Utterance): void {
  const { s, deps, playerId } = ctx;
  if (utterance) {
    ctx.proposals.push(...memoryProposals(utterance, s.roomId, deps.modes));
    s.npcSpeechStreak = 0;
    s.autoRounds = 0;
    s.listenSince = undefined;
  } else if (playerId) {
    s.npcSpeechStreak += 1;
  }
}

/** 更早对话：按接收者过滤 + 丢最旧行到字符上限（#131） */
function historyFor(ctx: StepCtx, npcId: ActorId): HistoryLine[] {
  const rounds = recentOf(ctx.s);
  const lines: HistoryLine[] = [];
  for (const r of rounds) {
    for (const d of r.deliveries) {
      if (d.to !== npcId) continue;
      const view = viewFor(ctx, npcId, d);
      lines.push({
        turn: r.turn,
        text: formatDeliveryFor(npcId, ctx.actors, view),
        speaker: d.speaker,
        ...(d.memoryId ? { memoryId: d.memoryId } : {}),
        // G2：只有本人已经说出口并已提交的那句才作 assistant；其余一律是数据。
        ...(d.speaker === npcId ? { own: ownLine(r.turn, view, ctx.deps.modes.get(d.mode)) } : {}),
      });
    }
  }
  let total = 0;
  const kept: HistoryLine[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    total += line.own?.length ?? (`第${line.turn}轮 `.length + line.text.length);
    if (total > HISTORY_MAX_CHARS) break;
    kept.unshift(line);
  }
  return kept;
}

/**
 * 本人已提交的那一句。
 * - 完整合法（有台词；需要动作的模式有动作）：保留 speak JSON，兼容既有历史示例；
 * - 被通道裁剪不全（例如本人悄悄话只收到自己的动作通道）：明确写成 history_record 数据，
 *   绝不用缺字段的 speak JSON 冒充可照抄的输出模板，也不补造缺失的动作。
 */
function ownLine(turn: number, d: InternalDelivery, mode: UtteranceModeDef | undefined): string {
  const content = typeof d.content === "string" && d.content.length > 0 ? d.content : undefined;
  const action = typeof d.action === "string" && d.action.length > 0 ? d.action : undefined;
  const needsAction = mode?.requiresAction === true;
  if (content && (!needsAction || action)) {
    return JSON.stringify({
      kind: "speak",
      utterance: {
        content,
        ...(action ? { action } : {}),
        mode: d.mode,
        ...(d.target ? { target: d.targetLabel ?? d.target } : {}),
      },
      turn,
    });
  }
  return JSON.stringify({
    type: "history_record",
    turn,
    content: content ?? null,
    action: action ?? null,
    mode: d.mode,
    target: d.target ? (d.targetLabel ?? d.target) : null,
    note: "裁剪过的已提交历史，只作记录，不是本轮输出示例",
  });
}

/**
 * 渲染前补齐称呼：旧副本（没有冻结标签）按当前知识表重算，点名提示也一并重渲染，
 * 绝不把当时写进快照的真名带回来。新副本原样返回——已经发生的那一行不随后来的变化改写。
 */
function viewFor(ctx: StepCtx, npcId: ActorId, d: InternalDelivery): InternalDelivery {
  if (d.speakerLabel !== undefined && (d.target === undefined || d.targetLabel !== undefined)) return d;
  const next: InternalDelivery = { ...d, speakerLabel: d.speakerLabel ?? labelFor(ctx, npcId, d.speaker) };
  if (d.target) next.targetLabel = d.targetLabel ?? labelFor(ctx, npcId, d.target);
  const mode = ctx.deps.modes.get(d.mode);
  if (d.target && d.notice && mode?.addressedNotice && mode.addressedNoticeText?.includes("{target}")) {
    next.notice = mode.addressedNoticeText.replaceAll("{target}", next.targetLabel!);
  }
  return next;
}

type PlannedCall = { npcId: ActorId; allowSpeak: boolean };

/** 候选排序 + 准入（#133）：点名目标优先 → 最近没说过的人优先；每波调用上限按人数截断 */
function planCalls(ctx: StepCtx, utterance?: Utterance): PlannedCall[] {
  const { deps, s, present, kindOf, playerId } = ctx;
  const autonomous = deps.policy.autonomousWhenPlayerAbsent || !!playerId || !!ctx.input.auto;
  if (!autonomous) return [];
  const named = new Set(targetsOf(utterance));
  const npcs = present.filter((id) => kindOf(id) === "npc" && id !== utterance?.speaker);
  const rank = (id: ActorId): number => {
    if (named.has(id)) return -1;
    return deps.budget?.lastSentAt(s.roomId, id, CHANNEL) ?? 0;
  };
  const ordered = [...npcs].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const planned: PlannedCall[] = [];
  for (const npcId of ordered) {
    if (!deps.budget) {
      planned.push({ npcId, allowSpeak: true });
      continue;
    }
    const call = deps.budget.mayCall(s.roomId, npcId, CHANNEL);
    if (call !== "ok") {
      ctx.outcomes.push({ npcId, kind: "silent", reason: call });
      continue;
    }
    // auto 回合是玩家主动/系统显式驱动的"继续聊"，不按"距离上次发言"节流；
    // 真正的防线是 maxAutoRounds（默认 3 轮）与每小时的条数/调用上限。
    const speak = deps.budget.canSpeak(s.roomId, npcId, CHANNEL, ctx.now, {
      ignoreMinInterval: named.has(npcId) || ctx.input.auto === true,
    });
    if (speak !== "ok") {
      ctx.outcomes.push({ npcId, kind: "silent", reason: speak });
      continue;
    }
    deps.budget.recordCall(s.roomId, npcId, CHANNEL);
    planned.push({ npcId, allowSpeak: true });
  }
  return planned;
}

const MEMORY_LINES_MAX = 5;

/**
 * 记忆注入行（#135）：最近 1–2 条自己的话固定占位，不参与打分排序，
 * 避免「当天刚说的话」被 5 条高分旧记忆挤出窗口（P1-c）。
 */
/** 最近 1–2 条自己的台词（来自本会话已发生的投递；同日 tick 恒 0 时比 maxTurn 可靠） */
export function ownSpeechEntries(rounds: readonly RecentRound[], npcId: ActorId): MemoryPromptEntry[] {
  const seen = new Set<string>();
  const out: MemoryPromptEntry[] = [];
  for (const r of rounds) {
    for (const d of r.deliveries) {
      if (d.speaker !== npcId) continue;
      // 与 memoryProposals 同一拼法（content + " (action)"）+ 同一 500 字截断，
      // 保证与召回行的正文一致（#146）；去重本身只看身份，不看正文。
      const text = fitMemoryContent(`${d.content ?? ""}${d.action ? ` (${d.action})` : ""}`.trim());
      if (!text) continue;
      // 同一次发言的多份副本只算一次：有记录 id 用它；旧副本退回「轮次+说话人+utteranceId」；
      // 两者都没有就不去重——宁可多一行，也不吞掉别的轮次。
      const identity = d.memoryId ?? (d.utteranceId ? `${r.turn}\u0000${d.speaker}\u0000${d.utteranceId}` : undefined);
      if (identity) {
        if (seen.has(identity)) continue;
        seen.add(identity);
      }
      out.push({
        ...(d.memoryId ? { id: d.memoryId } : {}),
        content: text,
        tags: ["dialogue"],
        line: `- [第${Math.floor(r.turn / 100) || 1}天] 你说过：${text}`,
      });
    }
  }
  return out.slice(-2);
}

export function memoryEntriesFor(hits: readonly MemoryHit[], locName?: string): MemoryPromptEntry[] {
  if (hits.length === 0) return [];
  const maxTurn = hits.reduce((m, h) => Math.max(m, h.record.turn), -1);
  const pinned = hits.filter((h) => h.record.turn === maxTurn).slice(0, 2);
  const rest = hits.filter((h) => !pinned.includes(h));
  return [...pinned, ...rest]
    .slice(0, MEMORY_LINES_MAX)
    .map((h) => {
      const day = Math.floor(h.record.turn / 100) || 1;
      const tag = locName && h.record.tags.includes(locName) ? `·${locName}` : "";
      const mine = h.record.tags.includes("dialogue") ? "你说过：" : "";
      return {
        id: h.record.id,
        content: h.record.content,
        tags: h.record.tags,
        line: `- [第${day}天${tag}] ${mine}${h.record.content}`,
      };
    });
}

/**
 * 自己的台词固定前置；只按记忆记录 id 去重。
 * 正文相同但不是同一条（别的轮次、别的来源）必须各自保留；旧副本没有 id 时无法证明是同一条，就都留着。
 */
export function mergeMemoryEntries(
  own: readonly MemoryPromptEntry[],
  recalled: readonly MemoryPromptEntry[],
): MemoryPromptEntry[] {
  const ownIds = new Set(own.flatMap((entry) => (entry.id ? [entry.id] : [])));
  const rest = recalled.filter((entry) => !entry.id || !ownIds.has(entry.id));
  return [...own, ...rest].slice(0, MEMORY_LINES_MAX + 2);
}

/**
 * 本轮 memory.write 落库后，把记录 id 挂到同一次发言的每份投递上：
 * 之后历史与记忆按 id 去重，不靠正文猜。同一次发言按「说话人 + utteranceId」归并，一句话只配一个 id。
 */
export function linkMemoryIds(
  fresh: readonly InternalDelivery[],
  events: readonly Envelope[],
  roomId: string,
): InternalDelivery[] {
  const byOwner = new Map<string, string[]>();
  for (const ev of events) {
    if (ev.roomId !== roomId || ev.type !== "memory.written") continue;
    const p = ev.payload as { memoryId?: unknown; ownerId?: unknown; tags?: unknown };
    if (typeof p.memoryId !== "string" || typeof p.ownerId !== "string") continue;
    if (!Array.isArray(p.tags) || !p.tags.includes("dialogue")) continue;
    const list = byOwner.get(p.ownerId) ?? [];
    list.push(p.memoryId);
    byOwner.set(p.ownerId, list);
  }
  const used = new Map<string, number>();
  const assigned = new Map<string, string>();
  return fresh.map((d) => {
    const key = `${d.speaker}\u0000${d.utteranceId}`;
    let id = assigned.get(key);
    if (id === undefined) {
      const list = byOwner.get(d.speaker);
      const n = used.get(d.speaker) ?? 0;
      if (!list || n >= list.length) return d;
      used.set(d.speaker, n + 1);
      id = list[n]!;
      assigned.set(key, id);
    }
    return { ...d, memoryId: id };
  });
}

function deliveriesOf(events: readonly ConversationEvent[]): InternalDelivery[] {
  return events.flatMap((event) => (event.type === "conversation.utterance" ? [event.delivery] : []));
}

/**
 * 自动剧情的资格预检（引擎通用，不认剧本/关键词）：
 * 只接受普通玩家、单一时在场 active NPC、公开具名直问、非空正文，且真实投递里
 * 目标确实收到玩家带正文的 addressed 副本；广播/私信/旁听/action-only/notice 全部排除。
 */
function directPublicTarget(
  ctx: StepCtx,
  utterance: Utterance | undefined,
  deliveries: readonly InternalDelivery[],
): ActorId | undefined {
  if (!ctx.playerId || !utterance || ctx.input.auto || ctx.input.interject || ctx.s.phase === "listening") return undefined;
  const targetId = typeof utterance.target === "string" ? utterance.target : undefined;
  if (!targetId || targetId === "all") return undefined;
  const target = ctx.state.entities[targetId];
  if (!target || target.kind !== "npc" || target.status !== "active" || !ctx.present.includes(targetId)) return undefined;
  const mode = ctx.deps.modes.get(utterance.mode);
  if (!mode || mode.visibility !== "public" || mode.requiresTarget !== true) return undefined;
  if (typeof utterance.content !== "string" || utterance.content.trim().length === 0) return undefined;
  const direct = deliveries.filter((delivery) =>
    delivery.speaker === ctx.playerId
    && delivery.to === targetId
    && delivery.target === targetId
    && delivery.channels.includes("content")
    && typeof delivery.content === "string"
    && delivery.content.trim().length > 0
    && delivery.notice === undefined);
  return direct.length === 1 ? targetId : undefined;
}

/** 目标本轮的发言必须公开、明确只回玩家本人，且玩家副本带正文；否则整段不进入 finalize。 */
function playerVisibleTargetCopies(
  ctx: StepCtx,
  npcId: ActorId,
  utterance: Utterance,
  spoken: readonly InternalDelivery[],
): InternalDelivery[] | undefined {
  const playerId = ctx.playerId;
  if (!playerId) return undefined;
  if (utterance.speaker !== npcId || utterance.target !== playerId) return undefined;
  if (typeof utterance.content !== "string" || utterance.content.trim().length === 0) return undefined;
  const mode = ctx.deps.modes.get(utterance.mode);
  if (!mode || mode.visibility !== "public" || mode.requiresTarget !== true) return undefined;
  const copies = spoken.filter((delivery) =>
    delivery.speaker === npcId
    && delivery.to === playerId
    && delivery.target === playerId
    && delivery.channels.includes("content")
    && typeof delivery.content === "string"
    && delivery.content.trim().length > 0
    && delivery.notice === undefined);
  return copies.length === 1 ? copies : undefined;
}

function storyRequiresDisclosure(plan: AutoStoryPlan): boolean {
  return plan.story?.permitCandidate !== undefined;
}

function validAutoStoryPlan(value: unknown): value is AutoStoryPlan {
  if (typeof value !== "object" || value === null) return false;
  const plan = value as { targetId?: unknown; story?: unknown };
  return typeof plan.targetId === "string" && plan.targetId.length > 0
    && (plan.story === undefined || (typeof plan.story === "object" && plan.story !== null));
}

/** 玩家审核通过后、NPC 生成前调用一次；异常/未配置等同无计划，不阻断普通对话。 */
async function prepareAutoStory(
  ctx: StepCtx,
  utterance: Utterance | undefined,
  deliveries: readonly ConversationEvent[],
  planned: readonly PlannedCall[],
): Promise<void> {
  const port = ctx.deps.autoStory;
  ctx.autoStoryReservation = undefined;
  if (!port || !utterance || !ctx.playerId) return;
  const deliveriesList = deliveriesOf(deliveries);
  const targetId = directPublicTarget(ctx, utterance, deliveriesList);
  if (!targetId) return;
  // prepare 只能服务于本轮真正进入可发言列表的目标；资格规划与 decide 共用同一份结果。
  if (!planned.some((call) => call.npcId === targetId && call.allowSpeak)) return;
  try {
    const result: AutoStoryPrepareResult = await port.prepare({
      roomId: ctx.s.roomId, state: ctx.state, session: ctx.s, clientTurnId: ctx.input.clientTurnId,
      seq: ctx.seq, utterance, deliveries: deliveriesList,
    });
    if (result.kind === "plan" && validAutoStoryPlan(result.plan)
      && result.plan.targetId === targetId
      && ctx.actors.some((actor) => actor.id === result.plan.targetId)) {
      const reservation = result.plan.reservation;
      if (reservation !== undefined) {
        // 只接受“刚才这次 prepare 的精确序号 +1 + 同一份落盘后快照”的预留证明。
        const preSeq = ctx.seq;
        if (reservation.advance !== 1 || reservation.expectedSeq !== preSeq ||
            typeof reservation.state !== "object" || reservation.state === null ||
            reservation.state.room?.id !== ctx.s.roomId) {
          ctx.autoStory = undefined;
          return;
        }
        ctx.seq += 1;
        ctx.state = reservation.state;
        ctx.autoStoryReservation = {
          preSeq, postSeq: ctx.seq, state: ctx.state, stateFingerprint: JSON.stringify(ctx.state),
          roomId: ctx.s.roomId,
          plan: result.plan, reservation, targetId,
        };
      }
      ctx.autoStory = result.plan;
    }
  } catch {
    // 自动剧情的准备失败只表示本轮不推进；普通聊天仍可继续。
    ctx.autoStory = undefined;
  }
}

function dropTargetStage(ctx: StepCtx, stage: AutoTargetStage, reason: string): void {
  ctx.outcomes.splice(stage.outcomeIndex, 0, { ...stage.outcome, kind: "silent", reason });
}

function publishTargetStage(ctx: StepCtx, stage: AutoTargetStage): void {
  const events: ConversationEvent[] = stage.deliveries.map((delivery) => ({ type: "conversation.utterance", delivery }));
  ctx.autoStoryTarget = stage.targetId;
  ctx.out.splice(stage.outIndex, 0, ...events);
  ctx.fresh.splice(stage.freshIndex, 0, ...stage.deliveries);
  ctx.proposals.splice(stage.proposalIndex, 0, ...stage.proposals);
  ctx.outcomes.splice(stage.outcomeIndex, 0, stage.outcome);
}

/**
 * reservation proof 在 prepare 时冻结一次；端口之后改写 plan.reservation、
 * 替换 state 或移动序号都不能让 atomic 重新获得授权。
 */
function atomicReservationStillValid(
  ctx: StepCtx,
  plan: AutoStoryPlan,
  targetId: ActorId,
): AutoStoryReservationProof | undefined {
  const proof = ctx.autoStoryReservation;
  if (!proof || proof.plan !== plan || proof.targetId !== targetId ||
      proof.preSeq + 1 !== proof.postSeq || ctx.seq !== proof.postSeq ||
      ctx.state !== proof.state || ctx.s.roomId !== proof.roomId ||
      JSON.stringify(ctx.state) !== proof.stateFingerprint ||
      proof.state.room?.id !== proof.roomId ||
      plan.reservation !== proof.reservation ||
      plan.reservation.advance !== 1 ||
      plan.reservation.expectedSeq !== proof.preSeq ||
      plan.reservation.state !== proof.state) {
    return undefined;
  }
  return proof;
}

/** atomic 只能推进，不能借空提案绕过 disclosure；回执必须是玩家本人的 attr.set。 */
function validExpectedReceipt(receipt: Proposal, playerId: ActorId): boolean {
  return receipt.op === "attr.set"
    && receipt.args.entityId === playerId
    && typeof receipt.args.key === "string"
    && receipt.args.key.length > 0;
}

/** 回执前（含业务段）任何写同一玩家同一键的操作都不能夹带；不限于同一条回执签名。 */
function writesReceiptKey(proposal: Proposal, receipt: Proposal): boolean {
  return proposal.args.entityId === receipt.args.entityId
    && typeof proposal.args.key === "string"
    && proposal.args.key === receipt.args.key;
}

/** 终批顺序固定为：普通提案（含目标记忆）+ 业务段 + 最后一枚回执。 */
function atomicFinalBatch(
  ctx: StepCtx,
  stage: AutoTargetStage,
  business: readonly Proposal[],
  receipt: Proposal,
): Proposal[] | undefined {
  if (stage.proposalIndex < 0 || stage.proposalIndex > ctx.proposals.length) return undefined;
  return snapshotProposals([
    ...ctx.proposals.slice(0, stage.proposalIndex),
    ...stage.proposals,
    ...ctx.proposals.slice(stage.proposalIndex),
    ...business,
    receipt,
  ]);
}

/**
 * 目标候选已过审核；只有 finalize 明确批准才发布。
 * finalize 抛错、返回 veto 或坏形状一律 fail closed：目标与剧情都不落。
 * atomic 结果只暂存台词与业务提案，等 settle 的唯一终回执再发布/提交。
 */
async function finalizeAutoStory(
  ctx: StepCtx,
  stage: AutoTargetStage,
  utterance: Utterance | undefined,
): Promise<AutoStoryFinalizeOutcome> {
  const port = ctx.deps.autoStory;
  const plan = ctx.autoStory;
  if (!port || !plan || !utterance) {
    dropTargetStage(ctx, stage, "auto_story_error");
    return { kind: "dropped" };
  }
  // 请求指纹在调用 port 前锁定；若 port 在 finalize 中改动 utterance，settle 重算会不匹配而否决。
  const requestFingerprint = ctx.playerId
    ? autoStoryRequestFingerprint(ctx.s.roomId, ctx.input.clientTurnId, utterance, ctx.playerId, stage.targetId)
    : undefined;
  let result: AutoStoryFinalizeResult | undefined;
  try {
    result = await port.finalize({
      roomId: ctx.s.roomId, state: ctx.state, session: ctx.s, clientTurnId: ctx.input.clientTurnId,
      seq: ctx.seq, playerId: ctx.playerId, utterance, plan, deliveries: stage.visible,
    });
  } catch {
    dropTargetStage(ctx, stage, "auto_story_error");
    return { kind: "dropped" };
  }
  if (!result || result.kind === "veto") {
    dropTargetStage(ctx, stage, "auto_story_veto");
    return { kind: "dropped" };
  }
  if (result.kind === "atomic") {
    if (Object.keys(result).some((key) => key !== "kind" && key !== "proposals" && key !== "expectedReceipt")) {
      dropTargetStage(ctx, stage, "auto_story_error");
      return { kind: "dropped", atomicAttempted: true };
    }
    const business = snapshotProposals(result.proposals);
    const expectedReceipt = snapshotProposal(result.expectedReceipt);
    const reservation = atomicReservationStillValid(ctx, plan, stage.targetId);
    if (!business || !ctx.playerId || !requestFingerprint || stage.targetId !== plan.targetId ||
        ctx.autoStory !== plan || !reservation || !expectedReceipt) {
      dropTargetStage(ctx, stage, business ? "auto_story_veto" : "auto_story_error");
      return { kind: "dropped", atomicAttempted: true };
    }
    const receiptSignature = proposalSignature(expectedReceipt);
    if (business.length === 0 || !validExpectedReceipt(expectedReceipt, ctx.playerId) ||
        receiptSignature === undefined ||
        business.some((proposal) => writesReceiptKey(proposal, expectedReceipt))) {
      dropTargetStage(ctx, stage, "auto_story_veto");
      return { kind: "dropped", atomicAttempted: true };
    }
    return {
      kind: "atomic",
      atomic: {
        stage, business, expectedReceipt, portToken: Object.freeze({}), targetId: stage.targetId,
        clientTurnId: ctx.input.clientTurnId, requestFingerprint, reservation,
      },
    };
  }
  const disclosure = storyRequiresDisclosure(plan);
  if (result.kind === "none") {
    if (disclosure) {
      // 正式许可计划只允许「批准并带剧情 Proposal」；none 不能把授权台词先发出去。
      dropTargetStage(ctx, stage, "auto_story_veto");
      return { kind: "dropped" };
    }
    publishTargetStage(ctx, stage);
    return { kind: "published" };
  }
  if (result.kind === "commit" && Array.isArray(result.proposals)) {
    if (disclosure && result.proposals.length === 0) {
      dropTargetStage(ctx, stage, "auto_story_veto");
      return { kind: "dropped" };
    }
    publishTargetStage(ctx, stage);
    ctx.proposals.push(...result.proposals);
    return { kind: "published" };
  }
  dropTargetStage(ctx, stage, "auto_story_error");
  return { kind: "dropped" };
}

/** atomic 模式：只有唯一、匹配本轮能力的终回执才发布目标台词与业务，并与回执同批提交。 */
async function settleAtomicAutoStory(
  ctx: StepCtx,
  atomic: AtomicAutoStoryState,
  utterance: Utterance | undefined,
): Promise<boolean> {
  const port = ctx.deps.autoStory;
  const plan = ctx.autoStory;
  if (!port?.settle || !plan || !utterance || !ctx.playerId) {
    dropTargetStage(ctx, atomic.stage, "auto_story_veto");
    return false;
  }
  const reservation = atomicReservationStillValid(ctx, plan, atomic.targetId);
  const requestFingerprint = autoStoryRequestFingerprint(
    ctx.s.roomId, ctx.input.clientTurnId, utterance, ctx.playerId, atomic.targetId,
  );
  const plannedBatch = atomicFinalBatch(ctx, atomic.stage, atomic.business, atomic.expectedReceipt);
  if (!reservation || reservation !== atomic.reservation ||
      requestFingerprint !== atomic.requestFingerprint || !plannedBatch) {
    dropTargetStage(ctx, atomic.stage, "auto_story_veto");
    return false;
  }
  const receiptSignature = proposalSignature(atomic.expectedReceipt);
  const last = plannedBatch[plannedBatch.length - 1];
  if (receiptSignature === undefined || !last || proposalSignature(last) !== receiptSignature) {
    dropTargetStage(ctx, atomic.stage, "auto_story_veto");
    return false;
  }
  if (plannedBatch.some((proposal, index) =>
    index !== plannedBatch.length - 1 && writesReceiptKey(proposal, atomic.expectedReceipt))) {
    dropTargetStage(ctx, atomic.stage, "auto_story_veto");
    return false;
  }
  let result: AutoStorySettleResult | undefined;
  try {
    result = await port.settle({
      roomId: ctx.s.roomId, state: ctx.state, session: ctx.s, clientTurnId: ctx.input.clientTurnId,
      seq: ctx.seq, playerId: ctx.playerId, utterance, plan, targetPublished: false,
      atomic: { token: atomic.portToken },
    });
  } catch {
    dropTargetStage(ctx, atomic.stage, "auto_story_veto");
    return false;
  }
  if (!result || typeof result !== "object" || result.kind !== "atomic_receipt" ||
      Object.keys(result).some((key) => key !== "kind" && key !== "token" && key !== "receipt") ||
      result.token !== atomic.portToken) {
    dropTargetStage(ctx, atomic.stage, "auto_story_veto");
    return false;
  }
  const receipt = snapshotProposal(result.receipt);
  if (!receipt || proposalSignature(receipt) !== receiptSignature ||
      atomic.business.some((proposal) => proposalSignature(proposal) === receiptSignature)) {
    dropTargetStage(ctx, atomic.stage, "auto_story_veto");
    return false;
  }
  // settle 是 await；签发前再核一次 reservation 与真实请求字段，防异步期间被端口改写。
  const afterReservation = atomicReservationStillValid(ctx, plan, atomic.targetId);
  const afterFingerprint = autoStoryRequestFingerprint(
    ctx.s.roomId, ctx.input.clientTurnId, utterance, ctx.playerId, atomic.targetId,
  );
  if (ctx.autoStory !== plan || plan.targetId !== atomic.targetId ||
      !afterReservation || afterReservation !== atomic.reservation ||
      afterFingerprint !== atomic.requestFingerprint) {
    dropTargetStage(ctx, atomic.stage, "auto_story_veto");
    return false;
  }
  const businessStart = plannedBatch.length - 1 - atomic.business.length;
  const businessEnd = plannedBatch.length - 2;
  const grant = atomicWrites.seal({
    roomId: ctx.s.roomId, causeId: `evt_conv_${ctx.input.clientTurnId}`, actorId: utterance.speaker,
    expectedSeq: ctx.seq, plan, playerId: ctx.playerId, targetId: atomic.targetId,
    clientTurnId: ctx.input.clientTurnId, requestFingerprint,
    batch: plannedBatch, businessStart, businessEnd,
  });
  if (!grant) {
    dropTargetStage(ctx, atomic.stage, "auto_story_error");
    return false;
  }
  ctx.restrictedWrites = grant;
  publishTargetStage(ctx, atomic.stage);
  ctx.proposals.push(...atomic.business, receipt);
  return true;
}

/**
 * 可选的服务端结算钩子：只把私有消费回执并入本轮 Proposal，不改变投递/许可。
 * 失败不阻断普通聊天；未 prepare 成功时不会调用。
 */
async function settleAutoStory(
  ctx: StepCtx,
  utterance: Utterance | undefined,
  targetPublished: boolean,
): Promise<void> {
  const port = ctx.deps.autoStory;
  const plan = ctx.autoStory;
  if (!port?.settle || !plan || !utterance || !ctx.playerId) return;
  try {
    const result = await port.settle({
      roomId: ctx.s.roomId,
      state: ctx.state,
      session: ctx.s,
      clientTurnId: ctx.input.clientTurnId,
      seq: ctx.seq,
      playerId: ctx.playerId,
      utterance,
      plan,
      targetPublished,
    });
    if (result.kind === "proposals" && Array.isArray(result.proposals)) {
      // 放在最后：最终批次以消费回执收口，供下一轮屏障核对。
      ctx.proposals.push(...result.proposals);
    }
  } catch {
    // 消费回执是可选的；失败保留 pending，普通聊天仍按原批次提交。
  }
}

/** ⑤ 每个在场 NPC 各自一次 LLM；玩家不在场时受 autonomousWhenPlayerAbsent 控制 */
async function decideStep(
  ctx: StepCtx,
  utterance: Utterance | undefined,
  planned: readonly PlannedCall[],
): Promise<NpcResult[]> {
  const { deps, s, state, nameOf } = ctx;
  const hardCap = !!ctx.playerId && !utterance && !ctx.input.auto && deps.policy.npcHardCap > 0 && s.npcSpeechStreak >= deps.policy.npcHardCap;
  const listening = s.phase === "listening";
  const loc = deps.scene.location(s.id) ?? { locId: state.room.scene.locId };
  return Promise.all(planned.map(async ({ npcId, allowSpeak }) => {
    const hits = utterance ? deliver(utterance, { recipients: [npcId], modes: deps.modes, noticeFor: nameOf, nameOf, labelFor: labeler(ctx) }) : [];
    const recalled = await deps.memory.recall({
      roomId: s.roomId,
      ownerId: npcId,
      budgetTokens: 500,
      nowTurn: turnNow(state),
      ...(loc.locName ? { tags: [loc.locName] } : {}),
      about: [ctx.playerId, utterance?.speaker].filter((x): x is ActorId => typeof x === "string" && x !== ""),
    });
    const history = historyFor(ctx, npcId);
    // 历史里已经有的那次发言不再在记忆段重复：只认记录 id。
    // 旧副本/旧记忆没有可核对的 id 时一律保留——宁可多给一句，也不吞掉别的轮次或别的来源。
    const inHistory = new Set(history.flatMap((line) => (line.memoryId ? [line.memoryId] : [])));
    const own = ownSpeechEntries(recentOf(s), npcId)
      .filter((entry) => !entry.id || !inHistory.has(entry.id));
    const recalledEntries = memoryEntriesFor(recalled, loc.locName)
      .filter((entry) => !inHistory.has(entry.id!));
    const memoryEntries = mergeMemoryEntries(own, recalledEntries);
    const memoryText = memoryEntries.map((entry) => entry.line).join("\n");
    // 临时许可只覆盖目标本人，且只有本轮确实能回复时才给；其他 NPC 不改变投影/投递。
    const storyOverride = ctx.autoStory?.targetId === npcId
      && allowSpeak && !hardCap && !listening && !!ctx.playerId
      ? ctx.autoStory.story : undefined;
    const r = await deps.npc.decide({
      npcId,
      npcName: nameOf(npcId),
      turnKey: s.turn,
      state,
      deliveries: hits,
      history,
      sceneText: deps.scene.render(s.id),
      memoryText,
      memoryEntries,
      streak: s.npcSpeechStreak,
      playerPresent: !!ctx.playerId,
      hardCapReached: hardCap || !allowSpeak || listening,
      listening,
      present: ctx.actors,
      loc,
      ...(storyOverride ? { storyOverride } : {}),
    });
    return { npcId, ...r };
  }));
}

/**
 * ⑥ 扩面审核：不合规只丢这一位；心理活动含 plan。
 * AutoStory 的目标候选先暂存，不能在这里 recordSent / 发布；finalize 才决定。
 */
async function auditStep(
  ctx: StepCtx,
  decisions: NpcResult[],
  utterance?: Utterance,
): Promise<AutoTargetStage | undefined> {
  const { deps, s, out, present, nameOf } = ctx;
  const autoTarget = ctx.autoStory?.targetId;
  let stage: AutoTargetStage | undefined;
  for (const d of decisions) {
    const fields = d.decision.kind === "speak" ? utteranceFields(d.decision.utterance)
      : d.decision.kind === "think" ? mentalFields(d.decision.mental) : [];
    if (fields.length === 0) {
      ctx.outcomes.push(outcomeOf(d, "silent"));
      continue;
    }
    const review = await deps.audit.review({ roomId: s.roomId, actorId: d.npcId, playerInput: utterance?.content ?? "", fields });
    if (review.kind !== "ok") {
      // 审核拒绝/不可用要说清楚原因，不能和模型主动沉默混在一起（#132 可观测）
      ctx.outcomes.push({ ...outcomeOf(d, "silent"), reason: review.kind === "blocked" ? "audit_blocked" : "audit_unavailable" });
      continue;
    }
    // 目标 is think：本轮不发布心理；也不给剧情推进。
    if (d.npcId === autoTarget && d.decision.kind === "think") {
      ctx.outcomes.push({ ...outcomeOf(d, "silent"), reason: "auto_story_no_reply" });
      continue;
    }
    if (d.npcId === autoTarget && d.decision.kind === "speak") {
      const u = d.decision.utterance;
      const spoken = deliver(u, { recipients: present, modes: deps.modes, noticeFor: nameOf, nameOf, labelFor: labeler(ctx) });
      if (spoken.length === 0) {
        ctx.outcomes.push({ ...outcomeOf(d, "silent"), reason: "empty" });
        continue;
      }
      const visible = playerVisibleTargetCopies(ctx, d.npcId, u, spoken);
      if (!visible) {
        // 私信/换人/广播/action-only/旁听：整段丢弃，既不 finalize 也不发布。
        ctx.outcomes.push({ ...outcomeOf(d, "silent"), reason: "auto_story_veto" });
        continue;
      }
      // 只暂存：不 recordSent、不进 out/fresh/memory/outcomes；finalize 批准后才按原位置发布。
      stage = {
        targetId: d.npcId,
        deliveries: spoken,
        visible,
        proposals: memoryProposals(u, s.roomId, deps.modes, deps.scene.location(s.id)?.locName),
        outcome: outcomeOf(d, "speak"),
        outIndex: ctx.out.length,
        freshIndex: ctx.fresh.length,
        proposalIndex: ctx.proposals.length,
        outcomeIndex: ctx.outcomes.length,
      };
      continue;
    }
    if (d.decision.kind === "speak") {
      const u = d.decision.utterance;
      const spoken = deliver(u, { recipients: present, modes: deps.modes, noticeFor: nameOf, nameOf, labelFor: labeler(ctx) });
      // 空 speak（所有通道都没内容）不投、也不占冷却（#133）
      if (spoken.length === 0) {
        ctx.outcomes.push({ ...outcomeOf(d, "silent"), reason: "empty" });
        continue;
      }
      deps.budget?.recordSent(s.roomId, d.npcId, CHANNEL);
      for (const delivery of spoken) out.push({ type: "conversation.utterance", delivery });
      ctx.fresh.push(...spoken);
      ctx.proposals.push(...memoryProposals(u, s.roomId, deps.modes, deps.scene.location(s.id)?.locName));
      ctx.outcomes.push(outcomeOf(d, "speak"));
    } else if (d.decision.kind === "think") {
      out.push({ type: "conversation.mental", actorId: d.npcId, mental: d.decision.mental });
      ctx.proposals.push(mentalProposal(d.npcId, d.decision.mental));
      ctx.outcomes.push(outcomeOf(d, "think"));
    }
  }
  return stage;
}

/** reason 只取受控枚举：模型自由文本可能含私密台词（审阅 P2） */
const OUTCOME_REASONS = new Set([
  "llm_unavailable", "truncated", "format", "empty", "bad_utterance", "bad_mental",
  "phase_or_cap", "no_speech", "E_LLM_FORMAT", "E_LLM_TRUNCATED", "audit_blocked", "audit_unavailable",
  "call-cap", "min-interval", "hour-cap", "listening",
  // G2 简化协议：意图不合法时沉默的原因（可观测，不含台词）
  "forged_speaker", "unknown_mode", "bad_target", "self_target", "unknown_target", "ambiguous_target", "missing_target",
  // G2 复审 A：非公开输入的回复封顶与对象离场
  "private_boundary", "ambiguous_private", "target_absent",
  // G4-A 自动剧情：目标未回复/最终否决/钩子异常（不含剧本语义）
  "auto_story_no_reply", "auto_story_veto", "auto_story_error",
]);
export function sanitizeReason(reason?: string): string | undefined {
  if (!reason) return undefined;
  return OUTCOME_REASONS.has(reason) ? reason : "other";
}

function outcomeOf(d: NpcResult, kind: NpcOutcome["kind"]): NpcOutcome {
  return {
    npcId: d.npcId,
    kind,
    ...(d.reason ? { reason: sanitizeReason(d.reason) } : {}),
    ...(d.finishReason ? { finishReason: d.finishReason } : {}),
    ...(d.latencyMs !== undefined ? { latencyMs: d.latencyMs } : {}),
    ...(d.usage ? { promptTokens: d.usage.promptTokens, completionTokens: d.usage.completionTokens } : {}),
  };
}

/** ⑦ 玩家发言后若 phase=listening，恢复 speaking */
function restorePhase(ctx: StepCtx, utterance?: Utterance, listening = false): void {
  const { s, out } = ctx;
  if (!listening || !utterance) return;
  s.phase = "speaking";
  s.listenSince = undefined;
  out.push({ type: "conversation.phase", sessionId: s.id, phase: "speaking" });
}

/** ⑧ 唯一写入口：整批 Proposal 一次裁决；无提案也发 committed 让对端收口 */
async function commitStep(ctx: StepCtx, utterance?: Utterance): Promise<{ ok: boolean; events: Envelope[] }> {
  const { deps, s, input, out, now, seq } = ctx;
  const { store, arbiter, memory, policy } = deps;
  const cause = {
    v: 1 as const, id: `evt_conv_${input.clientTurnId}`, roomId: s.roomId, seq: seq + 1,
    ts: now, actorId: utterance?.speaker ?? "sys", type: "dialogue.speak" as const, payload: {},
  };
  // lastLocId 只在提交成功后前移，失败时下轮仍能检测换地点（三审 P3-⑥）
  const finish = async (applied: ArbiterApplyResult): Promise<void> => {
    out.push(await ctx.commit(s, applied, ctx.outcomes));
    s.lastLocId = ctx.state.room.scene.locId;
  };
  if (!ctx.proposals.length) {
    await finish({ ok: true, mode: "atomic", seq: seq + 1, stateAfter: ctx.state, applied: [], rejected: [], events: [] });
    return { ok: true, events: [] };
  }
  // #138：提案基于本步开头的 ctx.state 快照算出；交裁决前复核被改动的属性，
  // 若期间被别的提交改过（后台 tick / 另一请求）→ 整批 E_PRECONDITION，不叠加旧值 delta。
  const applied = await arbiter.apply(s.roomId, ctx.proposals, cause, {
    expectedSeq: seq, captureState: true, expectAttrs: expectAttrsFor(ctx.state, ctx.proposals),
    ...(ctx.restrictedWrites ? { restrictedWrites: ctx.restrictedWrites } : {}),
  });
  if (!applied.ok) {
    // ③ 写盘失败是暂时故障：必须走 retryable 分支，绝不能进 seen 缓存
    if (applied.error?.code === "E_STORE_FAULT") {
      throw new StoreFlushError(s.roomId, applied, deps.policy.messages.storeFlushFailed, {
        ops: ctx.proposals, cause, expectedSeq: seq, expectAttrs: expectAttrsFor(ctx.state, ctx.proposals),
        ...(ctx.restrictedWrites ? { restrictedWrites: ctx.restrictedWrites } : {}),
      }, ctx.fresh, ctx.outcomes, ctx.autoStoryTarget);
    }
    out.push({
      type: "conversation.error", sessionId: s.id,
      code: applied.error?.code ?? applied.rejected[0]?.code ?? "E_MODULE_FAULT",
      message: applied.error?.message ?? policy.messages.memoryRejected,
    });
    return { ok: false, events: [] };
  }
  for (const ev of applied.events) memory.ingest(ev); // PR#4 P0-1：写了必须能读到
  try {
    await store.flush(s.roomId);
  } catch (error) {
    if (isRoomSyncFault(error)) throw error;
    throw new StoreFlushError(s.roomId, applied, deps.policy.messages.storeFlushFailed, undefined, ctx.fresh, ctx.outcomes, ctx.autoStoryTarget);
  }
  await finish(applied);
  return { ok: true, events: applied.events };
}

export async function runStep(
  deps: ConversationDeps,
  s: ConversationSessionV2,
  input: ConversationTurnInput,
  out: ConversationEvent[],
  now: number,
  commit: CommitFn,
): Promise<void> {
  const state = await deps.store.snapshot(s.roomId);
  const present = state.room.scene.presentIds ?? [];
  const actors: PresentActor[] = present.map((id) => {
    const e = state.entities[id];
    return {
      id,
      // #131：玩家显示「玩家」，不能露出实体名「你」
      name: e?.kind === "plr" ? "玩家" : (e?.name ?? id),
      kind: e?.kind ?? "unknown",
    };
  });
  const ctx: StepCtx = {
    deps, s, input, out, now, state, present, actors,
    // 审阅 #144：玩家实体名是「你」，投递行/点名通知一律显示「玩家」
    nameOf: (id) => {
      const e = state.entities[id];
      if (!e) return id;
      return e.kind === "plr" ? "玩家" : e.name;
    },
    kindOf: (id) => state.entities[id]?.kind,
    playerId: present.find((id) => state.entities[id]?.kind === "plr"),
    seq: await deps.store.load(s.roomId),
    commit,
    proposals: [],
    fresh: [],
    outcomes: [],
    views: new Map(),
  };
  if (interject(ctx)) return;
  const player = await playerStep(ctx);
  if (player.aborted) return;
  const sceneEvents = await wakeStep(ctx, player.utterance, player.deliveries);
  const first = sceneEvents[0];
  out.push(...(first?.type === "conversation.scene" && first.beat.order === "before"
    ? [...sceneEvents, ...player.deliveries] : [...player.deliveries, ...sceneEvents]));
  playerMemory(ctx, player.utterance);
  ctx.fresh.push(...player.deliveries.flatMap((e) => (e.type === "conversation.utterance" ? [e.delivery] : [])));
  // 本轮资格只规划一次；prepare 与 decide 必须消费同一份 call/speak 结果，
  // 避免目标被预算挡住却先写占位、调判定，或两次规划导致计量漂移。
  const planned = planCalls(ctx, player.utterance);
  // prepare 必须在 restorePhase 前：directPublicTarget 要看到本轮入口的 listening，
  // 插话后首轮直问只恢复 phase、不进入自动判定；审核已在 playerStep 内完成。
  await prepareAutoStory(ctx, player.utterance, player.deliveries, planned);
  const listening = s.phase === "listening";
  // #136：插话后玩家终于开口——必须先切回 speaking，否则 decideStep 把 hardCapReached
  // 置真，NPC 只能 think/silent，末句当轮没人回应（P1-b）
  restorePhase(ctx, player.utterance, listening);
  const decisions = await decideStep(ctx, player.utterance, planned);
  const stage = await auditStep(ctx, decisions, player.utterance);
  const finalized: AutoStoryFinalizeOutcome = stage
    ? await finalizeAutoStory(ctx, stage, player.utterance)
    : { kind: "dropped" };
  let targetPublished = false;
  if (finalized.kind === "atomic") {
    targetPublished = await settleAtomicAutoStory(ctx, finalized.atomic, player.utterance);
  } else {
    targetPublished = finalized.kind === "published";
    // 旧 B2 在目标沉默/未产生 stage、或 finalize 明确 veto 时仍要结算消费；
    // 但 atomic 自身验收失败（无 reservation/空业务/坏 expectedReceipt）不得再让旧 settle 追回执。
    const skipLegacySettle = finalized.kind === "dropped" && finalized.atomicAttempted === true;
    if (targetPublished || !skipLegacySettle) await settleAutoStory(ctx, player.utterance, targetPublished);
  }
  const done = await commitStep(ctx, player.utterance);
  if (!done.ok) {
    // 批次没落库就没有任何对外发言；只保留 commitStep 写入的 conversation.error。
    for (let i = out.length - 1; i >= 0; i -= 1) {
      if (out[i]!.type !== "conversation.error") out.splice(i, 1);
    }
  }
  if (done.ok && targetPublished && stage) ctx.deps.budget?.recordSent(s.roomId, stage.targetId, CHANNEL);
  if (done.ok) rememberRecent(s, s.turn, linkMemoryIds(ctx.fresh, done.events, s.roomId));
}

export type { Id };
