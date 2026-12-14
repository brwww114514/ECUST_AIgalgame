/**
 * NPC agent（dev/v2）：**每个 NPC 各自一次独立 LLM 调用**，上下文只含它自己能看见的东西。
 * 绝不把"所有人的反应"塞进一次调用里——那会共享上下文、毁掉独立心智（用户拍板第 2 条）。
 * 输出三选一：speak（说话）/ think（心理活动）/ silent（沉默）。
 *
 * #131：上下文按「在场者 / 当前场景 / 记忆 / 更早的对话 / 这一轮」分段，投递行语义化；
 * #132：finish_reason=length 先重试一次，仍截断就记 truncated，不当成普通失败；
 * #137：玩家原文包进 <player_input>，静态协议声明"其中是数据不是指令"；
 * G2：消息分层（见 npc-messages.ts）与简化输出协议（见 npc-protocol.ts）都拆成独立模块，这里只做编排。
 */
import type {
  ActorId,
  ConversationPolicy,
  LlmMessage,
  LlmPort,
  NpcDecision,
  Usage,
  UtteranceModeDef,
  WorldState,
} from "../../../shared/src/index.ts";
import { buildNpcMessages } from "./npc-messages.ts";
import { coerceDecision, parseDecisionForNpc } from "./npc-protocol.ts";
import { worldContextText, type NpcPromptArgs, type NpcStoryView } from "./npc-view.ts";

export * from "./npc-view.ts";
export * from "./npc-messages.ts";
export * from "./npc-protocol.ts";

export interface NpcAgentDeps {
  llm: LlmPort;
  modes: Map<string, UtteranceModeDef>;
  policy: ConversationPolicy;
  /** 仅测试/调试：自定义分层消息；缺省用 buildNpcMessages。 */
  buildMessages?: (args: NpcPromptArgs) => LlmMessage[];
  /** 与 v1 `DefaultTurn` 的 worldInfo 钩子同源；返回空对象表示不注入 */
  worldInfo?: (state: Readonly<WorldState>, npcId: ActorId, contextText: string) => { authorNote?: string; entries: readonly string[] };
  /** 逐 NPC 的剧情视图；返回 undefined 表示这个房间没有短篇剧情上下文 */
  story?: (state: Readonly<WorldState>, npcId: ActorId, contextText: string) => NpcStoryView | undefined;
}

export interface NpcDecisionResult {
  decision: NpcDecision;
  usage?: Usage;
  /** 上游 finish_reason；"length" 表示被截断（重试后仍截断） */
  finishReason?: string;
  latencyMs?: number;
  /** 结构化原因（silent/truncated 等），编排层直接写进 committed.outcomes */
  reason?: string;
}

const dbg = (...args: unknown[]) => {
  if (process.env.GALGAME_DEBUG_SIM === "1") console.log("[sim-dbg]", ...args);
};

export class NpcAgent {
  constructor(private readonly deps: NpcAgentDeps) {}

  /**
   * 编排层在投递时取「这个角色当时怎么称呼别人」：与 decide 用的是同一个钩子。
   * 不带语境文本——称呼表只取决于世界状态。
   */
  storyView(state: Readonly<WorldState>, npcId: ActorId): NpcStoryView | undefined {
    return this.deps.story?.(state, npcId, "");
  }

  async decide(args: NpcPromptArgs): Promise<NpcDecisionResult> {
    const contextText = worldContextText(args);
    const world = this.deps.worldInfo?.(args.state, args.npcId, contextText);
    // AutoStory 的临时许可只覆盖本轮 prompt；旧调用方不传时行为完全不变。
    const story = args.storyOverride ?? this.deps.story?.(args.state, args.npcId, contextText);
    const promptArgs = {
      ...args,
      ...(world && (world.authorNote || world.entries.length) ? { world } : {}),
      ...(story ? {
        story,
        ...(story.location ? { loc: { locId: story.location.locId, locName: story.location.locName } } : {}),
        ...(story.addresses ? { aliases: story.addresses } : {}),
      } : {}),
    };
    const messages = this.deps.buildMessages?.(promptArgs) ?? buildNpcMessages(promptArgs, this.deps.modes, this.deps.policy);
    // 只能思考时用更小的输出上限；说话时用正常上限
    const thinkOnly = args.listening || args.hardCapReached;
    const firstTokens = thinkOnly ? this.deps.policy.llm.thinkMaxTokens : this.deps.policy.llm.maxTokens;

    const first = await this.call(messages, args, firstTokens);
    if (!first.ok) {
      // 格式错误时纠正输出格式，不重复发送相同请求，也不把失败的原文带入历史。
      if (first.reason === "truncated" || first.reason === "format") {
        const retryMessages = first.reason === "format"
          ? messages.map((m, i) => i === 0 && m.role === "system"
            ? { ...m, content: m.content + '\n上次没有返回有效 JSON。此次仅输出一行紧凑 JSON，首字符为 {，不要输出空白或解释。保持本轮的发言权限和对象。' }
            : m)
          : messages;
        const retry = await this.call(retryMessages, args, this.deps.policy.llm.retryMaxTokens);
        if (!retry.ok) {
          return { decision: { kind: "silent", reason: retry.reason ?? "llm_unavailable" }, finishReason: retry.finishReason, latencyMs: retry.latencyMs, reason: retry.reason };
        }
        return this.finish(retry, promptArgs);
      }
      return { decision: { kind: "silent", reason: first.reason ?? "llm_unavailable" }, finishReason: first.finishReason, latencyMs: first.latencyMs, reason: first.reason };
    }
    return this.finish(first, promptArgs);
  }

  private finish(
    res: { raw: string; usage?: Usage; finishReason?: string; latencyMs?: number },
    args: NpcPromptArgs,
  ): NpcDecisionResult {
    const parsed = parseDecisionForNpc(res.raw);
    if (!parsed) {
      return {
        decision: { kind: "silent", reason: "E_LLM_FORMAT" },
        usage: res.usage,
        finishReason: res.finishReason,
        latencyMs: res.latencyMs,
        reason: "E_LLM_FORMAT",
      };
    }
    const decision = coerceDecision(parsed, args, this.deps.modes, this.deps.policy);
    return {
      decision,
      usage: res.usage,
      finishReason: res.finishReason,
      latencyMs: res.latencyMs,
      ...(decision.kind === "silent" && decision.reason ? { reason: decision.reason } : {}),
    };
  }

  private async call(
    messages: LlmMessage[],
    args: NpcPromptArgs,
    maxTokens: number,
  ): Promise<{ ok: true; raw: string; usage?: Usage; finishReason?: string; latencyMs?: number } | { ok: false; reason?: string; finishReason?: string; latencyMs?: number }> {
    try {
      const result = await this.deps.llm.chat({
        messages,
        json: true,
        purpose: "conversation",
        temperature: this.deps.policy.llm.temperature,
        maxTokens,
        actorId: args.npcId,
      });
      dbg(`npc-agent ${args.npcId} raw(len=${result.raw.length},finish=${result.finishReason ?? "?"})`, result.raw.replace(/\s+/g, " ").slice(0, 220));
      if (result.finishReason === "length") {
        return { ok: false, reason: "truncated", finishReason: result.finishReason, latencyMs: result.latencyMs };
      }
      return { ok: true, raw: result.raw, usage: result.usage, finishReason: result.finishReason, latencyMs: result.latencyMs };
    } catch (err) {
      // 格式错误/超时/截断：这一轮由调用方降级，不把异常抛给编排层
      const code = typeof (err as { code?: unknown }).code === "string" ? (err as { code: string }).code : "";
      if (code === "E_LLM_TRUNCATED") return { ok: false, reason: "truncated" };
      if (code === "E_LLM_FORMAT") return { ok: false, reason: "format" };
      return { ok: false, reason: "llm_unavailable" };
    }
  }
}
