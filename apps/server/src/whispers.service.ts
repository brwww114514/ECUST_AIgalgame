/**
 * NPC 主动消息（P1）：时段推进后由服务端经 GossipHost 投递一条私信到玩家"微信"。
 *
 * 为什么不在模块里做：模块提案走 MapService.tick 的 dryRun，`msg.send` 只允许
 * engine/tick/dialogue/plot/gossip 来源（dryRun 信封不满足），提案会被整批打回。
 * 因此放在服务端 tick 之后、用 GossipHost.send（服务端可信来源）投递。
 */
import type { ActorId, Phase, Store } from "../../../packages/shared/src/contract/types.ts";
import whispersData from "../../../content/whispers.json" with { type: "json" };

type Line = Partial<Record<Phase, string>>;
const NPCS = (whispersData as { npcs: Record<string, Line> }).npcs;
const ACTIVE_PHASES: readonly Phase[] = ["morning", "afternoon", "evening"];

/** 只依赖用到的两个方法，避免把 GossipHost 整个类型带进服务 */
export interface GossipLike {
  send(roomId: string, from: ActorId, to: ActorId, content: string, opts?: { kind?: string; viewer?: ActorId }): Promise<unknown>;
}

export interface WhispersDeps {
  store: Store;
  gossip: GossipLike;
}

export class WhispersService {
  /** 进程内去重：同一房间同一"天:时段"只投一次（重启后靠 inbox 内容去重兜底） */
  private readonly sent = new Map<string, string>();

  constructor(private readonly deps: WhispersDeps) {}

  /** 返回本次投递条数（0 表示没有可发/已发过）；失败不阻断主流程 */
  async deliver(roomId: string, player: ActorId): Promise<number> {
    try {
      const state = await this.deps.store.snapshot(roomId);
      const phase = state.clock.phase;
      if (!ACTIVE_PHASES.includes(phase)) return 0;
      const key = `d${state.clock.day}:${phase}`;
      if (this.sent.get(roomId) === key) return 0;

      const npcs = Object.keys(NPCS).filter((id) => Boolean(state.entities[id]));
      if (npcs.length === 0) return 0;
      const npcId = npcs[state.clock.day % npcs.length]!;
      const line = NPCS[npcId]?.[phase];
      if (!line) return 0;

      this.sent.set(roomId, key);
      await this.deps.gossip.send(roomId, npcId, player, line, { kind: "gossip", viewer: player });
      return 1;
    } catch (e) {
      console.error("[whispers] 主动消息投递失败", e);
      return 0;
    }
  }
}
