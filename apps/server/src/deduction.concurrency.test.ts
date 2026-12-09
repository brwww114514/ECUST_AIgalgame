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
      service.run("room_conc2", "accuse", { question: "q_who", answer: "shen_chi" }),
      service.run("room_conc2", "accuse", { question: "q_who", answer: "shen_chi" }),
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
    const result = await new DeductionService(deps).run("room_retry", "accuse", { question: "q_who", answer: "shen_chi" });
    expect(result.ok).toBe(true);
    expect(applies).toBe(2);
    expect(moduleCalls).toBe(2);
  });

  it("apply 最终失败 → 计次（防成本绕过）：紧接着的 accuse 被冷却拦下", async () => {
    const deps = baseDeps(mkdtempSync(path.join(tmpdir(), "deduction-service-")));
    deps.modules = { callTool: async () => ({ ok: true, facts: [], proposals: boardProposal }) } as unknown as DeductionServiceDeps["modules"];
    deps.arbiter = { apply: async () => ({ ok: false, error: { code: "E_SEQ_GAP", message: "seq 变了" } }) } as unknown as DeductionServiceDeps["arbiter"];
    const service = new DeductionService(deps);
    const first = await service.run("room_quota", "accuse", { question: "q_who", answer: "shen_chi" });
    expect(first.ok).toBe(false);
    expect(first.retryable).toBe(true);
    expect((await service.run("room_quota", "accuse", { question: "q_who", answer: "shen_chi" })).code).toBe("E_RATE_LIMITED");
  });
});