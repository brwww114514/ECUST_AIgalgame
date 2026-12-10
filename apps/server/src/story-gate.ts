/**
 * b4 影子门（shadow gate）：编排层。
 *
 * 只读：组装脱敏上下文 → 过硬门槛 → 调 Jev 判一次 → 返回
 * decision / confidence / usage / latency / contextHash。
 *
 * **不调用 Arbiter、不写 story_gate_b4、不改任何状态**；默认关闭，
 * GALGAME_STORY_GATE=1 才在 bootstrap 注入。
 */
import path from "node:path";
import {
  buildStoryGateContext,
  contextHashOf,
  hardGateOf,
  type GateContextBundle,
  type MemorySource,
  type StoryGateStore,
} from "./story-gate.context.ts";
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

export interface StoryGate {
  evaluate(roomId: string): Promise<StoryGateResult>;
}

export interface StoryGateDeps {
  store: StoryGateStore;
  memory: MemorySource;
  contentDir?: string;
  config?: StoryGateConfig;
  jev?: JevClient;
  now?: () => number;
}

export class StoryGateService implements StoryGate {
  private readonly store: StoryGateStore;
  private readonly memory: MemorySource;
  private readonly contentDir: string;
  private readonly recentEventLimit: number;
  private readonly jev: JevClient;
  private readonly now: () => number;
  private readonly model: string;

  constructor(deps: StoryGateDeps) {
    this.store = deps.store;
    this.memory = deps.memory;
    this.contentDir = deps.contentDir ?? path.join(process.cwd(), DEFAULT_CONTENT_DIR);
    this.recentEventLimit = deps.config?.recentEventLimit ?? DEFAULT_RECENT_EVENT_LIMIT;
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
    const started = this.now();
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
      return { ok: false, eligible: false, decision: "hold", reason: "context", latencyMs: latency() };
    }

    const contextHash = contextHashOf(bundle.context);
    const hardGate = hardGateOf(bundle);
    if (hardGate) {
      return { ok: true, eligible: false, decision: "hold", reason: hardGate, contextHash, latencyMs: latency() };
    }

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
