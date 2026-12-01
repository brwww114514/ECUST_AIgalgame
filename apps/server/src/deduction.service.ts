/**
 * 推理板服务端动作（3.9.0）：board / link / accuse。
 *
 * 为什么不走对话回合：推理板上的操作是「点一下就出结果」的 UI 动作，
 * 走回合会白烧一次 LLM 叙述，还要等打字动画。这里直接调用 deduction 模块的
 * tool，产出仍然只经 `Arbiter.apply`（原子），`cause.type="tick"`，
 * 与地图 tick 的既有范式一致；不新增 op / 事件 / 错误码。
 */
import type {
  Envelope,
  ModuleContext,
  ModuleId,
  Modules,
  Proposal,
  Registry,
  Store,
  WorldState,
} from "../../../packages/shared/src/contract/types.ts";
import type { LlmPort } from "../../../packages/shared/src/contract/types.ts";
import type { DefaultArbiter } from "../../../packages/engine/src/index.ts";
import { hex8 } from "./map.data.ts";

export const DEDUCTION_ACTIONS = ["board", "link", "accuse"] as const;
export type DeductionAction = (typeof DEDUCTION_ACTIONS)[number];

/** 指控频控：冷却 + 每小时上限（每次指控最多触发 3 次判定模型调用） */
const ACCUSE_COOLDOWN_MS = 4_000;
const ACCUSE_PER_HOUR = 12;

export interface DeductionResult {
  ok: boolean;
  facts: string[];
  applied: number;
  board: string | null;
  code?: string;
  message?: string;
}

export interface DeductionServiceDeps {
  store: Store;
  arbiter: Pick<DefaultArbiter, "apply">;
  registry: Registry;
  modules: Modules;
  llm: LlmPort;
}

function playerOf(state: WorldState): string {
  return state.room.members.find((m) => m.role === "player")?.actorId ?? "plr_self";
}

export class DeductionService {
  private readonly lastAccuseAt = new Map<string, number>();
  private readonly accuseWindow = new Map<string, { start: number; n: number }>();

  constructor(private readonly deps: DeductionServiceDeps) {}

  /** 指控频控：同一房间 4 秒冷却 + 每小时 12 次（≈36 次模型调用）。返回 null 表示放行。 */
  private throttle(roomId: string): { code: string; message: string } | null {
    const now = Date.now();
    const last = this.lastAccuseAt.get(roomId) ?? 0;
    const waitMs = ACCUSE_COOLDOWN_MS - (now - last);
    if (waitMs > 0) {
      return { code: "E_RATE_LIMITED", message: `推理板刚处理过，${Math.ceil(waitMs / 1000)} 秒后再试` };
    }
    const w = this.accuseWindow.get(roomId);
    if (!w || now - w.start > 3_600_000) {
      this.accuseWindow.set(roomId, { start: now, n: 1 });
    } else {
      if (w.n >= ACCUSE_PER_HOUR) {
        return { code: "E_RATE_LIMITED", message: "这一小时内的指控次数用完了，过一会儿再来" };
      }
      w.n += 1;
    }
    this.lastAccuseAt.set(roomId, now);
    return null;
  }

  async run(
    roomId: string,
    action: DeductionAction,
    args: unknown,
    viewer?: string,
  ): Promise<DeductionResult> {
    if (action === "accuse") {
      const blocked = this.throttle(roomId);
      if (blocked) return { ok: false, facts: [], applied: 0, board: null, ...blocked };
    }

    const state = await this.deps.store.snapshot(roomId);
    const playerId = viewer ?? playerOf(state);
    const ctx = this.context(roomId, playerId, state);

    const out = await this.deps.modules.callTool(`deduction.${action}`, args, ctx);
    if (!out.ok) {
      return {
        ok: false,
        facts: [],
        applied: 0,
        board: null,
        code: out.error?.code ?? "E_TOOL_UNKNOWN",
        message: out.error?.message ?? `deduction.${action} 拒绝`,
      };
    }

    let applied = 0;
    if (out.proposals.length > 0) {
      const res = await this.deps.arbiter.apply(roomId, out.proposals, this.cause(roomId));
      if (!res.ok) {
        return {
          ok: false,
          facts: [],
          applied: 0,
          board: null,
          code: res.error?.code ?? "E_PRECONDITION",
          message: res.error?.message ?? "推理提案被裁决器拒绝",
        };
      }
      applied = out.proposals.length;
    }

    const after = await this.deps.store.snapshot(roomId);
    const board = after.entities[playerId]?.attrs["deduction_board"];
    return {
      ok: true,
      facts: out.facts ?? [],
      applied,
      board: typeof board === "string" ? board : null,
    };
  }

  /** 模块上下文：与 MapService 同一套（只读 state，llm 只透传，不额外调用） */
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

  private cause(roomId: string): Envelope {
    return {
      v: 1,
      id: `evt_deduction_${hex8()}`,
      roomId,
      seq: 0,
      ts: Date.now(),
      actorId: "system",
      type: "tick",
      payload: {},
    };
  }
}

/** 便于 routes 里做 action 白名单判断 */
export function isDeductionAction(v: string): v is DeductionAction {
  return (DEDUCTION_ACTIONS as readonly string[]).includes(v);
}

/** 模块 id 常量：将来换实现时只改这里 */
export const DEDUCTION_MODULE: ModuleId = "deduction";
