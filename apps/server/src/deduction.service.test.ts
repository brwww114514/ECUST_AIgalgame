/**
 * A2 修复项的单测（复审 §7 P0-4）：
 * - 频控落盘：新实例（模拟重启）仍生效
 * - apply 带 expectedSeq（并发写入不覆盖）
 * - 服务端与模块共用 playerIdOf
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeRoom } from "@galgame/testkit";
import type { Envelope, Proposal } from "../../../packages/shared/src/contract/types.ts";
import { AccuseLimiter, DeductionService, type DeductionServiceDeps } from "./deduction.service.ts";
import { playerIdOf } from "../../../content/lib/players.ts";

const NOW = 1_800_000_000_000;

describe("AccuseLimiter：重启后仍生效", () => {
  it("check 只读、commit 才记账；落盘后新实例仍生效（#164 I1）", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "deduction-limiter-"));
    const file = path.join(dir, "deduction-limits.json");

    const first = new AccuseLimiter(file);
    // 只 check 不 commit：不消耗次数（失败/中断不能白扣）
    expect(first.check("room_a", NOW)).toBeNull();
    expect(first.check("room_a", NOW + 1_000)).toBeNull();

    first.commit("room_a", NOW);
    expect(existsSync(file)).toBe(true);
    expect(first.check("room_a", NOW + 1_000)?.code).toBe("E_RATE_LIMITED");

    // 模拟进程重启：新实例从文件恢复
    const restarted = new AccuseLimiter(file);
    expect(restarted.check("room_a", NOW + 2_000)?.code).toBe("E_RATE_LIMITED");
    expect(restarted.check("room_a", NOW + 5_000)).toBeNull();
  });

  it("成功 12 次后拒绝第 13 次；失败的请求不计入（#164 I1）", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "deduction-limiter-")), "limits.json");
    const limiter = new AccuseLimiter(file);
    for (let i = 0; i < 12; i++) {
      const at = NOW + i * 5_000;
      expect(limiter.check("room_b", at)).toBeNull();
      limiter.commit("room_b", at);
    }
    expect(limiter.check("room_b", NOW + 12 * 5_000)?.code).toBe("E_RATE_LIMITED");
    // 失败路径不 commit：换一个房间验证 check 本身不扣次数
    for (let i = 0; i < 20; i++) expect(limiter.check("room_c", NOW + i)).toBeNull();
    limiter.commit("room_c", NOW);
    expect(limiter.check("room_c", NOW + 1)?.code).toBe("E_RATE_LIMITED");
  });

  it("坏文件不影响功能（从空状态开始）", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "deduction-limiter-"));
    const file = path.join(dir, "limits.json");
    writeFileSync(file, "{bad json", "utf8");
    expect(new AccuseLimiter(file).check("room_c", NOW)).toBeNull();
  });

  it("落盘结构可读（roomId → {last, windowStart, count}）", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "deduction-limiter-")), "limits.json");
    const limiter = new AccuseLimiter(file);
    limiter.check("room_d", NOW);
    limiter.commit("room_d", NOW);
    const doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
    expect(Object.keys(doc)).toEqual(["room_d"]);
    expect(Object.keys(doc.room_d ?? {}).sort()).toEqual(["count", "last", "windowStart"]);
  });
});

describe("DeductionService：apply 带 expectedSeq", () => {
  it("有 store.load 时把当前 seq 作为前置条件传给 Arbiter", async () => {
    const state = makeRoom();
    const calls: { expectedSeq?: number }[] = [];
    const deps = {
      store: {
        snapshot: async () => state,
        events: async () => [],
        replay: async () => state,
        flush: async () => undefined,
        load: async () => 42,
      },
      arbiter: {
        apply: async (_roomId: string, _ops: Proposal[], _cause: Envelope, opts?: { expectedSeq?: number }) => {
          calls.push(opts ?? {});
          return { ok: true, events: [], rejected: [] };
        },
      },
      registry: { attrs: () => [], attr: () => undefined },
      modules: {
        callTool: async () => ({ ok: true, facts: ["ok"], proposals: [{ op: "attr.set", args: { entityId: "plr_self", key: "deduction_board", value: "{}" }, reason: "t" }] }),
      },
      llm: { chat: async () => ({ raw: "{}", usage: { promptTokens: 0, completionTokens: 0, calls: 0 }, model: "t", latencyMs: 0 }) },
    } as unknown as DeductionServiceDeps;

    const service = new DeductionService(deps);
    const result = await service.run("room_x", "board", {});
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.expectedSeq).toBe(42);
  });
});

describe("playerIdOf（服务端与模块唯一实现）", () => {
  it("优先取房间里的 player 成员", () => {
    const state = makeRoom();
    expect(playerIdOf(state, "plr_fallback")).toBe("plr_self");
  });

  it("没有 player 成员时回退到调用方给的 id", () => {
    const state = makeRoom();
    state.room.members = state.room.members.filter((m) => m.role !== "player");
    expect(playerIdOf(state, "plr_fallback")).toBe("plr_fallback");
  });
});

describe("DeductionService：A5 运行时投影", () => {
  function depsWith(dir: string, seen: { args?: Record<string, unknown> }, data?: unknown) {
    const state = makeRoom();
    return {
      dataDir: dir,
      store: {
        snapshot: async () => state,
        events: async () => [],
        replay: async () => state,
        flush: async () => undefined,
        load: async () => 1,
      },
      arbiter: { apply: async () => ({ ok: true, events: [], rejected: [] }) },
      registry: { attrs: () => [], attr: () => undefined },
      modules: {
        callTool: async (_name: string, args: Record<string, unknown>) => {
          seen.args = args;
          return { ok: true, facts: [], proposals: [], ...(data === undefined ? {} : { data }) };
        },
      },
      llm: { chat: async () => ({ raw: "{}", usage: { promptTokens: 0, completionTokens: 0, calls: 0 }, model: "t", latencyMs: 0 }) },
    } as unknown as DeductionServiceDeps;
  }

  it("把投影作为 caseState 传给模块，并把模块回传的 data 落盘", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "deduction-service-"));
    const seen: { args?: Record<string, unknown> } = {};
    const service = new DeductionService(depsWith(dir, seen, { solved: { q_who: "sol_who_operator_a" } }));
    const result = await service.run("room_p", "accuse", { question: "q_who", answer: "operator_a" });
    expect(result.ok).toBe(true);
    // 端点始终传投影（新游戏为空投影）+ migrateLegacy：模块永不写 attrs（#164 B5/B4）
    expect(seen.args?.caseState).toEqual({ solved: {}, facts: [] });
    expect(seen.args?.migrateLegacy).toBe(true);

    const saved = JSON.parse(readFileSync(path.join(dir, "deduction", "room_p", "plr_self.json"), "utf8")) as {
      solved: Record<string, string>;
    };
    expect(saved.solved).toEqual({ q_who: "sol_who_operator_a" });
  });

  it("已有投影会先读出来再传进去（跨请求保持）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "deduction-service-"));
    mkdirSync(path.join(dir, "deduction", "room_q"), { recursive: true });
    writeFileSync(
      path.join(dir, "deduction", "room_q", "plr_self.json"),
      JSON.stringify({ schemaVersion: 1, solved: { q_who: "sol_x" }, facts: ["f_insider"] }),
      "utf8",
    );
    const seen: { args?: Record<string, unknown> } = {};
    await new DeductionService(depsWith(dir, seen, undefined)).run("room_q", "board", {});
    expect(seen.args?.caseState).toEqual({ solved: { q_who: "sol_x" }, facts: ["f_insider"] });
  });
});
describe("F4（#164 B6）：seq 先取 / viaEndpoint / 落盘失败可见", () => {
  it("先取 seq 再 snapshot（并发窗口不再被旧快照骗过）", async () => {
    const state = makeRoom();
    const order: string[] = [];
    const deps = {
      store: {
        load: async () => {
          order.push("load");
          return 7;
        },
        snapshot: async () => {
          order.push("snapshot");
          return state;
        },
        events: async () => [],
        replay: async () => state,
        flush: async () => undefined,
      },
      arbiter: { apply: async () => ({ ok: true, events: [], rejected: [] }) },
      registry: { attrs: () => [], attr: () => undefined },
      modules: { callTool: async () => ({ ok: true, facts: [], proposals: [] }) },
      llm: { chat: async () => ({ raw: "{}", usage: { promptTokens: 0, completionTokens: 0, calls: 0 }, model: "t", latencyMs: 0 }) },
    } as unknown as DeductionServiceDeps;
    await new DeductionService(deps).run("room_order", "board", {});
    expect(order.slice(0, 2)).toEqual(["load", "snapshot"]);
  });

  it("工具参数带 viaEndpoint: true（模块据此区分端点/对话路径）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "deduction-service-"));
    const seen: { args?: Record<string, unknown> } = {};
    const state = makeRoom();
    const deps = {
      dataDir: dir,
      store: {
        load: async () => 1,
        snapshot: async () => state,
        events: async () => [],
        replay: async () => state,
        flush: async () => undefined,
      },
      arbiter: { apply: async () => ({ ok: true, events: [], rejected: [] }) },
      registry: { attrs: () => [], attr: () => undefined },
      modules: {
        callTool: async (_n: string, args: Record<string, unknown>) => {
          seen.args = args;
          return { ok: true, facts: [], proposals: [] };
        },
      },
      llm: { chat: async () => ({ raw: "{}", usage: { promptTokens: 0, completionTokens: 0, calls: 0 }, model: "t", latencyMs: 0 }) },
    } as unknown as DeductionServiceDeps;
    await new DeductionService(deps).run("room_via", "accuse", { question: "q_who", answer: "operator_a" });
    expect(seen.args?.viaEndpoint).toBe(true);
  });

  it("投影落盘失败 → 结果带 warning（不再静默吞掉）", async () => {
    // dataDir 指向一个普通文件：mkdir 必然失败 → save 抛错
    const dir = mkdtempSync(path.join(tmpdir(), "deduction-service-"));
    const notDir = path.join(dir, "not-a-dir");
    writeFileSync(notDir, "x", "utf8");
    const state = makeRoom();
    const deps = {
      dataDir: notDir,
      store: {
        load: async () => 1,
        snapshot: async () => state,
        events: async () => [],
        replay: async () => state,
        flush: async () => undefined,
      },
      arbiter: { apply: async () => ({ ok: true, events: [], rejected: [] }) },
      registry: { attrs: () => [], attr: () => undefined },
      modules: { callTool: async () => ({ ok: true, facts: [], proposals: [], data: { solved: { q_who: "sol_x" } } }) },
      llm: { chat: async () => ({ raw: "{}", usage: { promptTokens: 0, completionTokens: 0, calls: 0 }, model: "t", latencyMs: 0 }) },
    } as unknown as DeductionServiceDeps;
    const result = await new DeductionService(deps).run("room_warn", "accuse", { question: "q_who", answer: "operator_a" });
    expect(result.ok).toBe(true);
    expect(result.warning).toBeTruthy();
  });
});
describe("并发 accuse（#165 P2-8）", () => {
  it("两个并发请求串行：第一个成功，第二个被 4s 冷却拦下", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "deduction-service-"));
    const state = makeRoom();
    const deps = {
      dataDir: dir,
      store: {
        load: async () => 1,
        snapshot: async () => state,
        events: async () => [],
        replay: async () => state,
        flush: async () => undefined,
      },
      arbiter: { apply: async () => ({ ok: true, events: [], rejected: [] }) },
      registry: { attrs: () => [], attr: () => undefined },
      modules: { callTool: async () => ({ ok: true, facts: [], proposals: [] }) },
      llm: { chat: async () => ({ raw: "{}", usage: { promptTokens: 0, completionTokens: 0, calls: 0 }, model: "t", latencyMs: 0 }) },
    } as unknown as DeductionServiceDeps;
    const service = new DeductionService(deps);
    const results = await Promise.all([
      service.run("room_conc2", "accuse", { question: "q_who", answer: "operator_a" }),
      service.run("room_conc2", "accuse", { question: "q_who", answer: "operator_a" }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.code === "E_RATE_LIMITED")).toHaveLength(1);
  });
});

describe("#165 P2-2：E_SEQ_GAP 有界重试与失败计次", () => {
  function baseDeps(dir: string) {
    const st = makeRoom();
    return {
      dataDir: dir,
      store: {
        load: async () => 1,
        snapshot: async () => st,
        events: async () => [],
        replay: async () => st,
        flush: async () => undefined,
      },
      arbiter: { apply: async () => ({ ok: true, events: [], rejected: [] }) },
      registry: { attrs: () => [], attr: () => undefined },
      modules: { callTool: async () => ({ ok: true, facts: [], proposals: [] }) },
      llm: { chat: async () => ({ raw: "{}", usage: { promptTokens: 0, completionTokens: 0, calls: 0 }, model: "t", latencyMs: 0 }) },
    } as unknown as DeductionServiceDeps;
  }
  const boardProposal = [
    { op: "attr.set", args: { entityId: "plr_self", key: "deduction_board", value: "{}" }, reason: "t", by: "mod.deduction" },
  ];

  it("apply 首次 E_SEQ_GAP → 基于新快照重算提案后重试一次成功（#166 review P2）", async () => {
    const deps = baseDeps(mkdtempSync(path.join(tmpdir(), "deduction-service-")));
    let moduleCalls = 0;
    let applies = 0;
    deps.modules = {
      callTool: async () => {
        moduleCalls += 1;
        return { ok: true, facts: [], proposals: boardProposal };
      },
    } as unknown as DeductionServiceDeps["modules"];
    deps.arbiter = {
      apply: async () => {
        applies += 1;
        return applies === 1 ? { ok: false, error: { code: "E_SEQ_GAP", message: "seq 变了" } } : { ok: true, events: [], rejected: [] };
      },
    } as unknown as DeductionServiceDeps["arbiter"];
    const result = await new DeductionService(deps).run("room_retry", "accuse", { question: "q_who", answer: "operator_a" });
    expect(result.ok).toBe(true);
    expect(applies).toBe(2);
    expect(moduleCalls).toBe(2);
  });

  it("apply 最终失败 → 计次（防成本绕过）：紧接着的 accuse 被冷却拦下", async () => {
    const deps = baseDeps(mkdtempSync(path.join(tmpdir(), "deduction-service-")));
    deps.modules = { callTool: async () => ({ ok: true, facts: [], proposals: boardProposal }) } as unknown as DeductionServiceDeps["modules"];
    deps.arbiter = { apply: async () => ({ ok: false, error: { code: "E_SEQ_GAP", message: "seq 变了" } }) } as unknown as DeductionServiceDeps["arbiter"];
    const service = new DeductionService(deps);
    const first = await service.run("room_quota", "accuse", { question: "q_who", answer: "operator_a" });
    expect(first.ok).toBe(false);
    expect(first.retryable).toBe(true);
    expect((await service.run("room_quota", "accuse", { question: "q_who", answer: "operator_a" })).code).toBe("E_RATE_LIMITED");
  });
});