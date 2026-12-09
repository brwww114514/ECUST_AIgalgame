/**
 * 社交动作端点（3.12.0）：送礼 / 聊天。
 *
 * 与 deduction 端点同构：不进回合、不占额度，直接调模块工具并把 Proposal 交给 Arbiter。
 * 只服务「物品栏 / NPC 互动面板」这类**按钮动作**；自然语言路径仍可由模块 intent 在回合内完成。
 */
import { hex8 } from "./map.data.ts";
import type {
  Arbiter,
  Envelope,
  LlmPort,
  ModuleContext,
  Modules,
  Registry,
  RoomId,
  Store,
  WorldState,
} from "../../../packages/shared/src/contract/types.ts";

export const SOCIAL_ACTIONS = ["gift", "talk"] as const;
export type SocialAction = (typeof SOCIAL_ACTIONS)[number];

export function isSocialAction(v: string): v is SocialAction {
  return (SOCIAL_ACTIONS as readonly string[]).includes(v);
}

export interface SocialResult {
  ok: boolean;
  facts: string[];
  applied: number;
  code?: string;
  message?: string;
  retryable?: boolean;
}

export interface SocialDeps {
  store: Store;
  arbiter: Arbiter;
  registry: Registry;
  modules: Modules;
  llm: LlmPort;
}

/** 每个房间内的社交动作按 room 串行，避免同房间并发写把好感/物品批次交错 */
export class SocialService {
  private readonly roomChains = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: SocialDeps) {}

  private async serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.roomChains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => gate);
    this.roomChains.set(key, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.roomChains.get(key) === chain) this.roomChains.delete(key);
    }
  }

  async run(roomId: string, actorId: string, action: SocialAction, args: unknown): Promise<SocialResult> {
    return this.serialize(roomId, () => this.runInner(roomId, actorId, action, args, 0));
  }

  private async runInner(
    roomId: string,
    actorId: string,
    action: SocialAction,
    args: unknown,
    attempt: number,
  ): Promise<SocialResult> {
    // #166 P2：先取序号再读快照，避免并发写入落在两者之间导致重复结算（每日好感被领两次）
    const seq = await this.seqOf(roomId);
    const state = await this.deps.store.snapshot(roomId);
    const ctx = this.context(roomId, actorId, state);
    let out;
    try {
      out = await this.deps.modules.callTool(`social.${action}`, args ?? {}, ctx);
    } catch (e) {
      return { ok: false, facts: [], applied: 0, code: "E_MODULE_FAULT", message: String(e) };
    }
    if (!out.ok) {
      return {
        ok: false,
        facts: [],
        applied: 0,
        code: out.error?.code ?? "E_PRECONDITION",
        message: out.error?.message ?? `social.${action} 被拒绝`,
      };
    }
    if (out.proposals.length === 0) return { ok: true, facts: out.facts ?? [], applied: 0 };

    for (let retry = 0; ; retry += 1) {
      const res = await this.deps.arbiter.apply(
        roomId,
        out.proposals,
        this.cause(roomId),
        seq === undefined ? {} : { expectedSeq: seq },
      );
      if (res.ok) return { ok: true, facts: out.facts ?? [], applied: out.proposals.length };
      const code = res.error?.code ?? "E_PRECONDITION";
      if (code === "E_SEQ_GAP" && retry < 1 && attempt < 1) {
        // #166 P2：冲突后基于新快照重新生成提案（旧提案可能依赖过期状态），且整体只重试一次
        return this.runInner(roomId, actorId, action, args, attempt + 1);
      }
      const retryable = code === "E_SEQ_GAP" || code === "E_STORE_FAULT";
      return {
        ok: false,
        facts: [],
        applied: 0,
        code,
        message: res.error?.message ?? "社交提案被裁决器拒绝",
        ...(retryable ? { retryable: true } : {}),
      };
    }
  }

  private async seqOf(roomId: string): Promise<number | undefined> {
    const load = (this.deps.store as { load?: (roomId: RoomId) => Promise<number> }).load;
    if (typeof load !== "function") return undefined;
    try {
      return await load.call(this.deps.store, roomId);
    } catch {
      return undefined;
    }
  }

  private cause(roomId: string): Envelope {
    return {
      v: 1,
      id: `evt_social_${hex8()}`,
      roomId,
      seq: 0,
      ts: Date.now(),
      actorId: "system",
      // 按钮动作不是地图 tick：用端点自身的 cause 类型，避免污染事件来源语义
      type: "social",
      payload: {},
    };
  }

  private context(roomId: string, actorId: string, state: WorldState): ModuleContext {
    return {
      roomId,
      actorId,
      input: "",
      state,
      registry: this.deps.registry,
      clock: state.clock,
      query: {
        entity: (id) => state.entities[id],
        attr: (entityId, key) => state.entities[entityId]?.attrs[key],
        present: () => [...state.room.scene.presentIds],
        links: (kind, from) =>
          state.links.filter((l) => (kind === undefined || l.kind === kind) && (from === undefined || l.from === from)),
      },
      llm: this.deps.llm,
      log: () => undefined,
    };
  }
}
