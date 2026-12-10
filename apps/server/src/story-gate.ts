/**
 * b4 影子门（shadow gate）：编排层。
 *
 * evaluate：只读判断（组装脱敏上下文 → 硬门槛 → Jev），不写状态。
 * apply：在用户确认的 Phase 4 路径上，decision=advance 且重新校验通过后，
 *   只经 Arbiter 写一条 `story_gate_b4 = true`；不写别的状态。
 *
 * 默认关闭，GALGAME_STORY_GATE=1 才在 bootstrap 注入。
 */
import path from "node:path";
import type {
  ApplyOptions,
  ApplyResult,
  Envelope,
  Proposal,
} from "../../../packages/shared/src/contract/types.ts";
import type { ErrorCode } from "../../../packages/shared/src/contract/errors.ts";
import {
  buildStoryGateContext,
  type GateContextBundle,
  type MemorySource,
  type StoryGateStore,
} from "./story-gate.context.ts";
import { contextHashOf, hardGateOf } from "./story-gate.policy.ts";
import {
  DEFAULT_JEV_MODEL,
  GATE_QUESTIONS,
  OpenRouterDecisionsClient,
  evaluateGatePolicy,
  failureReasonOf,
  parseGateAnswers,
  type GateDecision,
  type JevClient,
  type JevUsage,
} from "./story-gate.jev.ts";

const DEFAULT_CONTENT_DIR = "content";
const DEFAULT_RECENT_EVENT_LIMIT = 60;

export interface StoryGateConfig {
  model?: string;
  timeoutMs?: number;
  keyFile?: string;
  recentEventLimit?: number;
  /** apply 的内存冷却（毫秒，按 room）；0 = 不冷却。 */
  applyCooldownMs?: number;
}

export interface StoryGateResult {
  ok: boolean;
  eligible: boolean;
  decision: GateDecision;
  reason?: string;
  confidence?: number;
  contextHash?: string;
  usage?: JevUsage;
  latencyMs: number;
  blockers?: string[];
  model?: string;
}

export interface StoryGateApplyResult extends StoryGateResult {
  applied: boolean;
  code?: ErrorCode;
  eventSeq?: number;
}

/** apply 只依赖 Arbiter 的这一段接口；测试可注入 fake。 */
export interface GateArbiter {
  apply(roomId: string, ops: Proposal[], cause: Envelope, opts?: ApplyOptions): Promise<ApplyResult>;
}

export interface StoryGate {
  evaluate(roomId: string): Promise<StoryGateResult>;
  apply(roomId: string): Promise<StoryGateApplyResult>;
}

export interface StoryGateDeps {
  store: StoryGateStore;
  memory: MemorySource;
  /** apply 缺失时 evaluate 仍可用，apply 返回 arbiter_unavailable。 */
  arbiter?: GateArbiter;
  contentDir?: string;
  config?: StoryGateConfig;
  jev?: JevClient;
  now?: () => number;
}

export class StoryGateService implements StoryGate {
  private readonly store: StoryGateStore;
  private readonly memory: MemorySource;
  private readonly arbiter?: GateArbiter;
  private readonly contentDir: string;
  private readonly recentEventLimit: number;
  private readonly applyCooldownMs: number;
  private readonly jev: JevClient;
  private readonly now: () => number;
  private readonly model: string;
  /** 内存冷却：roomId → 上次 apply 调用的时间；不持久化。 */
  private readonly applyCalls = new Map<string, number>();

  constructor(deps: StoryGateDeps) {
    this.store = deps.store;
    this.memory = deps.memory;
    this.arbiter = deps.arbiter;
    this.contentDir = deps.contentDir ?? path.join(process.cwd(), DEFAULT_CONTENT_DIR);
    this.recentEventLimit = deps.config?.recentEventLimit ?? DEFAULT_RECENT_EVENT_LIMIT;
    this.applyCooldownMs = deps.config?.applyCooldownMs ?? 0;
    this.model = deps.config?.model ?? DEFAULT_JEV_MODEL;
    this.jev =
      deps.jev ??
      new OpenRouterDecisionsClient({
        model: this.model,
        timeoutMs: deps.config?.timeoutMs,
        keyFile: deps.config?.keyFile,
      });
    this.now = deps.now ?? Date.now;
  }

  async evaluate(roomId: string): Promise<StoryGateResult> {
    return (await this.analyze(roomId, this.now())).result;
  }

  async apply(roomId: string): Promise<StoryGateApplyResult> {
    const started = this.now();
    const latency = () => this.now() - started;
    const arbiter = this.arbiter;
    if (!arbiter) return this.denied("arbiter_unavailable", latency);
    const now = this.now();
    const last = this.applyCalls.get(roomId);
    if (last !== undefined && now - last < this.applyCooldownMs) return this.denied("cooldown", latency);
    this.applyCalls.set(roomId, now);

    const analysis = await this.analyze(roomId, started);
    const base = analysis.result;
    if (!analysis.bundle) return { ...base, applied: false };
    if (!base.ok || !base.eligible || base.decision !== "advance") {
      return { ...base, applied: false, ...(base.ok ? { reason: base.reason ?? "hold" } : {}) };
    }
    return this.commitGate(roomId, analysis.bundle, base, latency, arbiter);
  }

  /** 写前重新取快照：step / 目标 / 门状态任一变化都放弃，避免基于过期上下文写。 */
  private async commitGate(
    roomId: string,
    bundle: GateContextBundle,
    base: StoryGateResult,
    latency: () => number,
    arbiter: GateArbiter,
  ): Promise<StoryGateApplyResult> {
    const playerId = bundle.context.player.identity.id;
    const fresh = await this.store.snapshot(roomId);
    const entity = playerId ? fresh.entities[playerId] : undefined;
    if (playerId && entity?.attrs.story_gate_b4 === true) return { ...base, applied: false, reason: "already" };
    const step = typeof entity?.attrs.story_step === "string" ? entity.attrs.story_step : "";
    const locOk = !bundle.b4Where || fresh.room.scene.locId === bundle.b4Where;
    const targetOk = bundle.targetIds.some(
      (id) => fresh.room.scene.presentIds.includes(id) && fresh.entities[id]?.attrs.knows_name === true,
    );
    if (!playerId || !entity || step !== bundle.b4Id || !locOk || !targetOk) {
      return { ...base, ok: false, applied: false, reason: "stale", latencyMs: latency() };
    }
    const seq = this.store.load ? await this.store.load(roomId) : (this.store.seq?.(roomId) ?? 0);
    return this.writeGate(roomId, playerId, seq, base, latency, arbiter);
  }

  /** 唯一写入：attr.set(story_gate_b4=true)，cause=tick，by=story.gate；不重试。 */
  private async writeGate(
    roomId: string,
    playerId: string,
    seq: number,
    base: StoryGateResult,
    latency: () => number,
    arbiter: GateArbiter,
  ): Promise<StoryGateApplyResult> {
    const cause: Envelope = {
      v: 1,
      id: `evt_story_gate_${roomId}_${seq + 1}`,
      roomId,
      seq: seq + 1,
      ts: this.now(),
      actorId: playerId,
      type: "tick",
      payload: {},
    };
    const proposal: Proposal = {
      op: "attr.set",
      args: { entityId: playerId, key: "story_gate_b4", value: true },
      reason: "b4 影子门通过：玩家满足推进条件",
      by: "story.gate",
    };
    let result: ApplyResult;
    try {
      result = await arbiter.apply(roomId, [proposal], cause, { expectedSeq: seq });
    } catch {
      return { ...base, ok: false, applied: false, reason: "arbiter_failed", latencyMs: latency() };
    }
    if (!result.ok) {
      return {
        ...base,
        ok: false,
        applied: false,
        reason: result.error?.code === "E_SEQ_GAP" ? "stale" : "arbiter_rejected",
        code: result.error?.code,
        latencyMs: latency(),
      };
    }
    return { ...base, applied: true, latencyMs: latency(), eventSeq: result.seq };
  }

  private denied(reason: string, latency: () => number): StoryGateApplyResult {
    return { ok: false, applied: false, eligible: false, decision: "hold", reason, latencyMs: latency() };
  }

  /** 组装 + 硬门槛 + Jev；evaluate 与 apply 共用，保证两条路径同一套判断。 */
  private async analyze(
    roomId: string,
    started: number,
  ): Promise<{ bundle?: GateContextBundle; contextHash?: string; result: StoryGateResult }> {
    const latency = () => this.now() - started;
    let bundle: GateContextBundle;
    try {
      bundle = await buildStoryGateContext(
        {
          store: this.store,
          memory: this.memory,
          contentDir: this.contentDir,
          recentEventLimit: this.recentEventLimit,
        },
        roomId,
      );
    } catch {
      return { result: { ok: false, eligible: false, decision: "hold", reason: "context", latencyMs: latency() } };
    }

    const contextHash = contextHashOf(bundle.context);
    const hardGate = hardGateOf(bundle);
    if (hardGate) {
      return {
        bundle,
        contextHash,
        result: { ok: true, eligible: false, decision: "hold", reason: hardGate, contextHash, latencyMs: latency() },
      };
    }
    return { bundle, contextHash, result: await this.jevResult(bundle, contextHash, latency) };
  }

  private async jevResult(
    bundle: GateContextBundle,
    contextHash: string,
    latency: () => number,
  ): Promise<StoryGateResult> {
    try {
      const decision = await this.jev.decide(bundle.context, GATE_QUESTIONS);
      const answers = parseGateAnswers(decision.answers);
      const verdict = evaluateGatePolicy(answers, bundle.presentTargets);
      return {
        ok: true,
        eligible: true,
        decision: verdict.decision,
        confidence: answers.approach.confidence,
        contextHash,
        usage: decision.usage,
        latencyMs: latency(),
        blockers: verdict.blockers,
        model: decision.model ?? this.model,
      };
    } catch (error) {
      return {
        ok: false,
        eligible: true,
        decision: "hold",
        reason: failureReasonOf(error),
        contextHash,
        latencyMs: latency(),
        model: this.model,
      };
    }
  }
}
