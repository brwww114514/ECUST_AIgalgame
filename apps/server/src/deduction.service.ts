import { hasClosedStacks } from "../../../content/modules/story/closed-stacks.ts";
import { episodeAction, hasEpisode } from "../../../content/modules/story/episode.ts";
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
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { playerIdOf } from "../../../content/lib/players.ts";
import { DeductionStateStore, type DeductionProjection } from "./deduction.state.ts";
import { appendDeductionCommit } from "./deduction.audit.ts";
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
  /** 非致命告警（如投影落盘失败）：判定已生效但状态可能丢失，需要玩家/运维知道 */
  /** 可重试（E_SEQ_GAP / E_STORE_FAULT）：客户端可自动重试一次（board/link 幂等） */
  retryable?: boolean;
  warning?: string;
  code?: string;
  message?: string;
}

export interface DeductionServiceDeps {
  store: Store;
  arbiter: Pick<DefaultArbiter, "apply">;
  registry: Registry;
  modules: Modules;
  llm: LlmPort;
  /** 频控状态落盘目录（重启后不丢；缺省则只在内存里生效） */
  dataDir?: string;
}

/** 每房间的指控频控状态；落盘到 <dataDir>/deduction-limits.json，重启/多进程重启后仍有效 */
export interface RoomLimit {
  /** 上次成功指控时间戳（冷却用） */
  last: number;
  /** 当前小时窗口起点 */
  windowStart: number;
  /** 当前窗口内已成功次数 */
  count: number;
}

const LIMIT_FILE = "deduction-limits.json";
const LIMIT_STALE_MS = 2 * 3_600_000;

/**
 * 指控频控（#164 I1）：
 * - `check()` **只读**：失败/中断的请求不消耗次数；
 * - `commit()` 只在动作真的执行后记账（冷却 + 小时计数）；
 * - 落盘用 tmp + fsync + rename 原子写，避免进程被杀时留下半截 JSON。
 */
export class AccuseLimiter {
  private readonly state = new Map<string, RoomLimit>();
  private loaded = false;

  constructor(private readonly file: string | undefined) {}

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.file) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, RoomLimit>;
      for (const [roomId, v] of Object.entries(raw)) {
        if (v && typeof v.last === "number" && typeof v.windowStart === "number" && typeof v.count === "number") {
          this.state.set(roomId, v);
        }
      }
    } catch {
      // 坏文件/首次运行：从空状态开始
    }
  }

  private save(): void {
    if (!this.file) return;
    const now = Date.now();
    for (const [roomId, v] of this.state) if (now - v.last > LIMIT_STALE_MS) this.state.delete(roomId);
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const fd = openSync(tmp, "w");
      try {
        writeSync(fd, JSON.stringify(Object.fromEntries(this.state)));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.file);
    } catch {
      // 落盘失败只影响跨重启有效性，不阻断本次判定
    }
  }

  /** 只读检查：返回 null = 放行；不改变任何计数（失败路径不会白扣次数）。 */
  check(roomId: string, now: number): { code: string; message: string } | null {
    this.load();
    const last = this.state.get(roomId)?.last ?? 0;
    const waitMs = ACCUSE_COOLDOWN_MS - (now - last);
    if (waitMs > 0) {
      return { code: "E_RATE_LIMITED", message: `推理板刚处理过，${Math.ceil(waitMs / 1000)} 秒后再试` };
    }
    const cur = this.state.get(roomId);
    if (cur && now - cur.windowStart <= 3_600_000 && cur.count >= ACCUSE_PER_HOUR) {
      return { code: "E_RATE_LIMITED", message: "这一小时内的指控次数用完了，过一会儿再来" };
    }
    return null;
  }

  /** 动作真的执行后记账：冷却起点 + 当前窗口计数（跨窗口自动重置）。 */
  commit(roomId: string, now: number): void {
    this.load();
    const cur = this.state.get(roomId);
    if (!cur || now - cur.windowStart > 3_600_000) {
      this.state.set(roomId, { last: now, windowStart: now, count: 1 });
    } else {
      this.state.set(roomId, { last: now, windowStart: cur.windowStart, count: cur.count + 1 });
    }
    this.save();
  }
}
export class DeductionService {
  private readonly limiter: AccuseLimiter;
  /** 运行时投影（A5）：答案/结论不进 attrs；无 dataDir 时退化为仅 attrs 旧路径 */
  private readonly projection: DeductionStateStore | null;

  constructor(private readonly deps: DeductionServiceDeps) {
    this.limiter = new AccuseLimiter(deps.dataDir ? join(deps.dataDir, LIMIT_FILE) : undefined);
    this.projection = deps.dataDir ? new DeductionStateStore(deps.dataDir) : null;
  }

  /** 指控频控：同一房间 4 秒冷却 + 每小时 12 次（≈36 次模型调用）。返回 null 表示放行。 */
  private throttle(roomId: string): { code: string; message: string } | null {
    return this.limiter.check(roomId, Date.now());
  }

  /** 房间级串行：accuse 的 check + commit 必须对并发请求原子（#165 P2-8） */
  private readonly roomChains = new Map<string, Promise<void>>();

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

  async run(
    roomId: string,
    action: DeductionAction,
    args: unknown,
    viewer?: string,
  ): Promise<DeductionResult> {
    // 三种 action 一律房间串行（#165 P1-1）：board/link 与 accuse 并发会读同一份旧投影互相覆盖
    return this.serialize(roomId, () => this.runInner(roomId, action, args, viewer));
  }

  private async runInner(
    roomId: string,
    action: DeductionAction,
    args: unknown,
    viewer?: string,
    attempt = 0,
  ): Promise<DeductionResult> {
    if (action === "accuse" && attempt === 0) {
      const blocked = this.throttle(roomId);
      if (blocked) return { ok: false, facts: [], applied: 0, board: null, ...blocked };
    }

    // seq 必须先于 snapshot（#164 B6，与 map.tick 同规）：
    // 若先 snapshot 再取 seq，两者之间的并发写入会让 expectedSeq 变新 → 基于旧快照的提案照样通过
    let expectedSeq = await this.seqOf(roomId);
    const state = await this.deps.store.snapshot(roomId);
    const playerId = viewer ?? playerIdOf(state);
    const ctx = this.context(roomId, playerId, state);
    const player = state.entities[playerId];
    if (hasClosedStacks(player)) {
      return { ok: false, facts: [], applied: 0, board: null, code: "E_PRECONDITION", message: "《闭架》请通过调查行动推进。" };
    }
    const shortEpisode = player !== undefined && hasEpisode(player);
    // A5：已结案/已推结论从运行时投影读，通过工具参数交给模块（模块不直接读文件）
    const projection = this.projection && !shortEpisode ? await this.projection.load(roomId, playerId) : undefined;
    const callArgs = {
      ...(args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {}),
      viaEndpoint: true,
      // 端点**始终**传投影（新游戏是空投影）：模块据此永不写 attrs，答案不会回流 /state
      caseState: { solved: projection?.solved ?? {}, facts: projection?.facts ?? [] },
      // 首调用允许只读迁移旧档 attrs（迁移不写回 attrs；无删除 op 无法清理历史值）
      migrateLegacy: true,
    };

    const out = shortEpisode
      ? episodeAction(state, player, action, args)
      : await this.deps.modules.callTool(`deduction.${action}`, callArgs, ctx);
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
      const res = await this.deps.arbiter.apply(
        roomId,
        out.proposals,
        this.cause(roomId),
        expectedSeq === undefined ? {} : { expectedSeq },
      );
      if (res.ok) {
        applied = out.proposals.length;
      } else {
        const code = res.error?.code ?? "E_PRECONDITION";
        // #166 review P2：冲突后不能用旧快照生成的提案重试——重读快照、重算投影与提案后再来一次。
        // 只重试一次，避免判定模型被无限调用。
        if (code === "E_SEQ_GAP" && attempt < 1) {
          return this.runInner(roomId, action, args, viewer, attempt + 1);
        }
        // 判定已执行但写入最终失败：计入频控，防止反复用并发冲突绕过模型调用配额
        if (action === "accuse") this.limiter.commit(roomId, Date.now());
        const retryable = code === "E_SEQ_GAP" || code === "E_STORE_FAULT";
        return {
          ok: false,
          facts: [],
          applied: 0,
          board: null,
          code,
          message: res.error?.message ?? "推理提案被裁决器拒绝",
          ...(retryable ? { retryable: true } : {}),
        };
      }
    }

    // A5：模块通过 data 回传的新投影落盘（solved 合并、facts 覆盖）；失败要可见（#164 B6）
    const warning = await this.persistProjection(roomId, playerId, projection, out.data);
    // #166 review P1：只有真正 apply 成功后才写"已提交"标记；恢复时只认这个标记，
    // 避免判定通过但写入失败的指控在下次打开看板时被错误恢复成已结案。
    if (action === "accuse" && !shortEpisode) await this.markCommitted(roomId, playerId, out.data);

    const after = await this.deps.store.snapshot(roomId);
    const board = after.entities[playerId]?.attrs["deduction_board"];
    // 只有真的执行完（模块 ok 且 apply 成功）才记账；失败/中断不消耗次数（#164 I1）
    if (action === "accuse") this.limiter.commit(roomId, Date.now());

    return {
      ok: true,
      facts: out.facts ?? [],
      applied,
      board: typeof board === "string" ? board : null,
      ...(warning ? { warning } : {}),
    };
  }

  /** 判定结果已真正落库后写"提交标记"；恢复逻辑只认它（#166 review P1） */
  private async markCommitted(roomId: string, actorId: string, data: unknown): Promise<void> {
    const dataDir = this.deps.dataDir;
    if (!dataDir) return;
    if (!data || typeof data !== "object") return;
    const solved = (data as { solved?: unknown }).solved;
    if (!solved || typeof solved !== "object" || Array.isArray(solved)) return;
    for (const [questionId, solutionId] of Object.entries(solved as Record<string, unknown>)) {
      if (typeof solutionId !== "string") continue;
      await appendDeductionCommit(dataDir, { roomId, actorId, questionId, solutionId });
    }
  }

  /** 把模块回传的投影合并落盘：solved 逐题合并，facts 以本次结果为准 */
  private async persistProjection(    roomId: string,
    actorId: string,
    previous: DeductionProjection | undefined,
    data: unknown,
  ): Promise<string | undefined> {
    if (!this.projection || !data || typeof data !== "object") return undefined;
    const next = data as { solved?: unknown; facts?: unknown };
    const solved =
      next.solved && typeof next.solved === "object" && !Array.isArray(next.solved)
        ? (next.solved as Record<string, string>)
        : {};
    const facts = Array.isArray(next.facts) ? next.facts.filter((x): x is string => typeof x === "string") : undefined;
    try {
      // 链内读-合并-写：不使用请求开头读到的 previous 直接覆盖（#165 P1-1）
      await this.projection.update(
        roomId,
        actorId,
        (current) => ({ solved: { ...current.solved, ...solved }, facts: facts ?? current.facts }),
        previous,
      );
      return undefined;
    } catch (e) {
      // 判定已生效但状态没落盘：必须让调用方知道（否则玩家以为已结案、重启后归零）
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[deduction] 运行时投影落盘失败，本次结果未持久化：${msg}`);
      return `推理进度未能落盘（${msg}）；重启后可能需要重新提交`;
    }
  }
  /**
   * 当前已落库的 seq（有 store.load 的实现才拿得到；内存实现返回 undefined 表示不传前置条件）。
   * 与 MapService.seqOf 同口径：载入后才是权威 seq，`seq()` 在载入前只是 0。
   */
  private async seqOf(roomId: string): Promise<number | undefined> {
    const store = this.deps.store as Store & { load?: (roomId: string) => Promise<number> };
    if (typeof store.load !== "function") return undefined;
    try {
      return await store.load(roomId);
    } catch {
      return undefined;
    }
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
