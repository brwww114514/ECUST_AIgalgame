/**
 * 睡觉（3.13.0）：宿舍 + 傍晚/晚上 → 用 map.tick（cause=tick，合法）推进到次日早上，
 * 再用 rest 模块恢复体力/专注/饥饿。
 *
 * 跨天与恢复的原子性（#166 第二轮复审 P2）：
 * - 推进时钟前先落 `rest_pending` 标记；恢复与"清标记"放在**同一批** Proposal 里，
 *   恢复写失败时标记仍在 → 次日早晨重试只会补恢复、不会重复恢复；
 * - 房间内串行，避免并发/重试把恢复写两次。
 */
import type {
  Arbiter,
  Envelope,
  Modules,
  ModuleContext,
  Proposal,
  Registry,
  Store,
  WorldState,
} from "../../../packages/shared/src/contract/types.ts";
import type { MapService } from "./map.ts";

const BY = "mod.rest";
const KEY_PENDING = "rest_pending";

export interface RestResult {
  ok: boolean;
  facts: string[];
  applied: number;
  day?: number;
  phase?: string;
  code?: string;
  message?: string;
  retryable?: boolean;
}

export interface RestDeps {
  store: Store;
  arbiter: Arbiter;
  modules: Modules;
  registry: Registry;
  map: MapService;
}

export class RestService {
  private readonly roomChains = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: RestDeps) {}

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

  async sleep(roomId: string, viewer: string): Promise<RestResult> {
    return this.serialize(roomId, () => this.sleepInner(roomId, viewer));
  }

  private async sleepInner(roomId: string, viewer: string): Promise<RestResult> {
    const before = await this.deps.store.snapshot(roomId);
    const pending = pendingOf(before, viewer);
    const phase = before.clock.phase;
    // 早晨 + 有 pending = 上次恢复没写完：只补恢复，不再推进时间（#166 P1-2：不要求还在宿舍）
    const recoverOnly = phase === "morning" && pending.length > 0;
    if (!recoverOnly) {
      if (before.room.scene.locId !== "loc_dorm3") {
        return { ok: false, facts: [], applied: 0, code: "E_PRECONDITION", message: "只有回到宿舍才能睡觉" };
      }
      if (phase !== "evening" && phase !== "night") {
        return { ok: false, facts: [], applied: 0, code: "E_PRECONDITION", message: "还不到睡觉的时候" };
      }
    }

    if (!recoverOnly) {
      // 1) 先记 pending（目标日 = 次日），保证跨天之后仍知道"欠一次恢复"
      const markSeq = await this.seqOf(roomId);
      const marked = await this.deps.arbiter.apply(
        roomId,
        [{ op: "attr.set", args: { entityId: viewer, key: KEY_PENDING, value: String(before.clock.day + 1) }, reason: "记一次待恢复的睡眠", by: BY }],
        this.cause(roomId),
        markSeq === undefined ? {} : { expectedSeq: markSeq },
      );
      if (!marked.ok) {
        return {
          ok: false, facts: [], applied: 0,
          code: marked.error?.code ?? "E_STORE_FAULT",
          message: marked.error?.message ?? "睡眠状态未能落盘",
          retryable: true,
        };
      }
      // 2) tick 到次日早晨（map.tick 自带房间串行与 expectedSeq 保护）
      for (let i = 0; i < 24; i += 1) {
        const ticked = await this.deps.map.tick(roomId, { advance: true, viewer });
        if (!ticked.ok) {
          return { ok: false, facts: [], applied: 0, code: "E_PRECONDITION", message: "时间没能继续推进（早晨可重试补恢复）", retryable: true };
        }
        const cur = await this.deps.store.snapshot(roomId);
        if (cur.clock.phase === "morning" && cur.clock.day > before.clock.day) break;
      }
    }

    // 3) 恢复 + 清 pending 同一批原子写；冲突重试一次（重新读快照）
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const seq = await this.seqOf(roomId);
      const state = await this.deps.store.snapshot(roomId);
      if (pendingOf(state, viewer).length === 0 && recoverOnly) {
        // 并发/重试时对方已经恢复完：按成功处理，避免重复写
        return this.done(state, 0, []);
      }
      const out = await this.deps.modules.callTool("rest.sleep", {}, this.context(roomId, viewer, state));
      if (!out.ok) {
        return {
          ok: false, facts: [], applied: 0,
          code: out.error?.code ?? "E_PRECONDITION",
          message: out.error?.message ?? "恢复状态失败",
          retryable: true,
        };
      }
      const proposals: Proposal[] = [
        ...out.proposals,
        { op: "attr.set", args: { entityId: viewer, key: KEY_PENDING, value: "" }, reason: "恢复完成，清待恢复标记", by: BY },
      ];
      const res = await this.deps.arbiter.apply(roomId, proposals, this.cause(roomId), seq === undefined ? {} : { expectedSeq: seq });
      if (res.ok) {
        const after = await this.deps.store.snapshot(roomId);
        return this.done(after, proposals.length, out.facts ?? []);
      }
      const code = res.error?.code ?? "E_STORE_FAULT";
      if (code === "E_SEQ_GAP" && attempt === 0) continue;
      return {
        ok: false, facts: [], applied: 0,
        code,
        message: "睡眠已完成，但状态恢复失败；回宿舍再睡一次可补恢复",
        retryable: true,
      };
    }
    return { ok: false, facts: [], applied: 0, code: "E_SEQ_GAP", message: "睡眠状态冲突，请重试", retryable: true };
  }

  private done(state: WorldState, applied: number, facts: string[]): RestResult {
    return { ok: true, facts, applied, day: state.clock.day, phase: state.clock.phase };
  }

  private async seqOf(roomId: string): Promise<number | undefined> {
    const load = (this.deps.store as unknown as { load?: (id: string) => Promise<number> }).load;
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
      id: `evt_rest_${Date.now().toString(36)}`,
      roomId,
      seq: 0,
      ts: Date.now(),
      actorId: "system",
      type: "tick",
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
      llm: {
        chat: async () => {
          throw new Error("rest 不调 LLM");
        },
      },
      log: () => undefined,
    };
  }
}

function pendingOf(state: WorldState, actorId: string): string {
  const raw = state.entities[actorId]?.attrs[KEY_PENDING];
  return typeof raw === "string" ? raw : "";
}
