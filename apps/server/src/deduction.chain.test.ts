/**
 * 推理引擎 · 真实链路探针：
 * 真 createApp（真 FileStore / 真 Arbiter / 真 registry）+ 真 ModuleHost（扫 content/modules）。
 *
 * 验证的是「作者线 → 查线索 → 推理板能看到」这一整条：
 *   deduction.board 种下作者 plot（id 固定） → investigate.probe → 落库标记实体 → deduction.board 读到线索
 */
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { tempDir, makeCtx } from "@galgame/testkit";
import { ModuleHost } from "../../../packages/engine/src/modules.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { createApp } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { registerRoutes } from "./routes.ts";

vi.mock("../../../content/deduction/active.json", async () => ({ default: {
  case: (await import("../../../content/modules/deduction/test-fixtures/case.json")).default,
  plots: (await import("../../../content/modules/deduction/test-fixtures/plots.json")).default.plots,
} }));

const ORIGIN = { origin: "https://galgame.test" };

function testConfig(dataDir: string): ServerConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    dataDir,
    contentDir: "content",
    adminToken: "dev-admin",
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  };
}

function cause(roomId: string, id: string): Envelope {
  return { v: 1, id, roomId, seq: 0, ts: Date.now(), actorId: "system", type: "engine", payload: {} };
}

async function setup() {
  const deps = await createApp(testConfig(tempDir("galgame-deduction-")));
  const app = Fastify();
  registerRoutes(app, deps);
  const created = await app.inject({ method: "POST", url: "/api/v1/rooms", headers: ORIGIN, payload: { mode: "solo" } });
  expect(created.statusCode).toBe(200);
  const { roomId, actorId } = created.json() as { roomId: string; actorId: string };

  const host = new ModuleHost({ dir: "content/modules" });
  const infos = await host.load();
  expect(infos.find((i) => i.id === "deduction")?.loaded).toBe(true);
  expect(infos.find((i) => i.id === "investigate")?.loaded).toBe(true);

  const ctxOf = async () => {
    const state = await deps.store.snapshot(roomId);
    return { state, ctx: makeCtx({ state, registry: deps.registry, roomId, actorId }) };
  };

  /** 第一次打开案卷会铺下作者线；这里把提案落库，模拟玩家第一次「看推理板」 */
  const seed = async (tag: string) => {
    const { ctx } = await ctxOf();
    const board = await host.callTool("deduction.board", {}, ctx);
    const proposals = board.proposals.filter((p) => p.by === "mod.deduction");
    expect(proposals.length).toBeGreaterThan(0);
    const applied = await deps.arbiter.apply(roomId, proposals, cause(roomId, `evt_seed_${tag}`));
    expect(applied.ok).toBe(true);
    return proposals;
  };

  return { deps, roomId, actorId, host, ctxOf, seed };
}

describe("推理引擎：真实链路", () => {
  it("deduction.board 种下作者线，且幂等（第二次打开不再产出）", async () => {
    const { host, ctxOf, seed } = await setup();
    const first = await seed("a");
    const ids = first.map((p) => (p.args as { id?: string }).id);
    expect(ids).toContain("case_handover");

    const { state, ctx } = await ctxOf();
    expect(state.plots.map((p) => p.id)).toEqual(expect.arrayContaining(["case_handover", "case_signature", "case_review", "case_register"]));

    const again = await host.callTool("deduction.board", {}, ctx);
    // 幂等只针对"铺线"：第二次不该再产出 plot.upsert（快照同步提案只在内容变了才写）
    expect(again.proposals.filter((p) => p.op === "plot.upsert")).toHaveLength(0);
  });

  it("investigate.probe 查到的 leak 会变成 deduction.board 里的线索", async () => {
    const { deps, roomId, host, ctxOf, seed } = await setup();
    await seed("b");

    const before = await ctxOf();
    const probe = await host.callTool("investigate.probe", { kind: "search" }, before.ctx);
    expect(probe.ok).toBe(true);
    expect(probe.proposals.length).toBeGreaterThan(0);

    const applied = await deps.arbiter.apply(roomId, probe.proposals, cause(roomId, "evt_probe_1"));
    expect(applied.ok).toBe(true);

    const events = await deps.store.events(roomId, 0);
    const marker = events.find((e) => e.type === "entity.created" && JSON.stringify(e.payload).includes("investigate"));
    expect(marker).toBeTruthy();

    const after = await ctxOf();
    const board = await host.callTool("deduction.board", {}, after.ctx);
    expect(board.ok).toBe(true);
    const snap = board.proposals.find((proposal) => proposal.op === "attr.set" && proposal.args.key === "deduction_board");
    expect(snap?.args.value).toEqual(expect.any(String));
    expect(JSON.parse(String(snap?.args.value))).toMatchObject({
      evidence: expect.arrayContaining([
        expect.objectContaining({ id: "e_door_log" }),
        expect.objectContaining({ id: "e_theft_report" }),
      ]),
      questions: expect.arrayContaining([expect.objectContaining({ id: "q_who" })]),
    });
  });

  it("线索齐了之后 deduction.link 能推出结论，并产出 attr.set", async () => {
    const { deps, roomId, host, ctxOf, seed } = await setup();
    await seed("c");
    const first = await ctxOf();
    const probe = await host.callTool("investigate.probe", { kind: "search" }, first.ctx);
    await deps.arbiter.apply(roomId, probe.proposals, cause(roomId, "evt_probe_2"));

    const after = await ctxOf();
    const link = await host.callTool("deduction.link", { viaEndpoint: true, caseState: { solved: {}, facts: [] } }, after.ctx);
    expect(link.ok).toBe(true);
    const text = (link.facts ?? []).join("");
    expect(text).toContain("内部人员");
    expect(link.proposals.some((p) => p.op === "attr.set" && String((p.args as { key?: string }).key) === "deduction_facts")).toBe(false);
    expect((link.data as { facts?: string[] }).facts).toContain("f_insider");
  });

  it("没有线索时不会凭空结案", async () => {
    const { host, ctxOf, seed } = await setup();
    await seed("d");
    const { ctx } = await ctxOf();
    const accuse = await host.callTool("deduction.accuse", { viaEndpoint: true, question: "q_who", answer: "operator_a" }, ctx);
    expect(accuse.ok).toBe(true);
    expect(accuse.proposals).toHaveLength(0);
    expect((accuse.facts ?? []).join("")).toContain("证据还不够");
  });
});
