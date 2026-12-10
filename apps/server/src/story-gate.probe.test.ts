/**
 * Phase 4b 真实链路探针：真实 FileStore + 真实 DefaultArbiter + 真实 story 模块。
 *
 * 只在夹具里把房间推到 b4（玩家/地点/NPC 认识度），Jev 用 fake；
 * 断言 apply 真的经 Arbiter 写入、下一次 tick 真的把 b4 推成 b5。
 */
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { tempDir } from "@galgame/testkit";
import type { EventLog } from "../../../packages/engine/src/store.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { createApp } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { registerRoutes } from "./routes.ts";
import { buildStoryGateContext, type StoryGateStore } from "./story-gate.context.ts";
import { StoryGateService } from "./story-gate.ts";
import { answerSet, fakeJev } from "./story-gate.testkit.ts";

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

async function setup() {
  const deps = await createApp(testConfig(tempDir("galgame-story-probe-")));
  const app = Fastify();
  registerRoutes(app, deps);
  const created = await app.inject({ method: "POST", url: "/api/v1/rooms", headers: ORIGIN, payload: { mode: "solo" } });
  expect(created.statusCode).toBe(200);
  const { roomId, actorId } = created.json() as { roomId: string; actorId: string };
  return { app, deps, roomId, actorId };
}

function ev(roomId: string, seq: number, type: string, payload: unknown, actorId = "system"): Envelope {
  return { v: 1, id: `evt_probe_${roomId}_${seq}`, roomId, seq, ts: seq, actorId, type, payload };
}

function attrEvents(roomId: string, actorId: string, start: number): Envelope[] {
  const changed = (seq: number, entityId: string, key: string, to: unknown) =>
    ev(roomId, seq, "attr.changed", { entityId, key, from: null, to, clamped: false });
  return [
    changed(start, "npc_bai", "knows_name", true),
    changed(start + 1, "npc_ma", "knows_name", true),
    changed(start + 2, "npc_bai", "trust", 100),
    changed(start + 3, "npc_ma", "trust", 100),
    changed(start + 4, actorId, "story_arc", "arc_blank_page"),
    changed(start + 5, actorId, "story_step", "b4_rumor"),
  ];
}

async function seedB4(deps: Awaited<ReturnType<typeof createApp>>, roomId: string, actorId: string, locId = "loc_library") {
  const log = deps.store as unknown as EventLog;
  const start = log.seq(roomId) + 1;
  const events = attrEvents(roomId, actorId, start);
  events.push(ev(roomId, start + 6, "scene.changed", { locId, presentIds: [actorId, "npc_bai", "npc_ma"] }));
  await log.append(roomId, events);
}

async function restoreScene(deps: Awaited<ReturnType<typeof createApp>>, roomId: string, actorId: string, locId = "loc_library") {
  const log = deps.store as unknown as EventLog;
  await log.append(roomId, [
    ev(roomId, log.seq(roomId) + 1, "scene.changed", { locId, presentIds: [actorId, "npc_bai", "npc_ma"] }),
  ]);
}

function gateService(deps: Awaited<ReturnType<typeof createApp>>, jev = fakeJev(answerSet())) {
  if (!deps.arbiter) throw new Error("探针需要真实 Arbiter");
  return {
    jev,
    service: new StoryGateService({
      store: deps.store as unknown as StoryGateStore,
      memory: deps.memory,
      contentDir: "content",
      arbiter: deps.arbiter,
      jev,
      config: { applyCooldownMs: 0 },
    }),
  };
}

async function stepOf(deps: Awaited<ReturnType<typeof createApp>>, roomId: string, actorId: string) {
  const state = await deps.store.snapshot(roomId);
  return state.entities[actorId]?.attrs.story_step;
}

describe("Phase 4b 真实链路：b4 gate → b5", () => {
  it("未 apply 不推进；apply 真实写入后再 tick 推进到 b5", async () => {
    const { app, deps, roomId, actorId } = await setup();
    await seedB4(deps, roomId, actorId);
    const tick = () =>
      app.inject({ method: "POST", url: `/api/v1/rooms/${roomId}/map/tick`, headers: ORIGIN, payload: { advance: true } });

    // apply 前：即便 trust 拉满，b4 must 也不再认；tick 不推进
    expect((await tick()).statusCode).toBe(200);
    expect(await stepOf(deps, roomId, actorId)).toBe("b4_rumor");

    // tick 可能触发 NPC 自由活动，重新固定在场后再看硬门槛/apply
    await restoreScene(deps, roomId, actorId);
    // must 从 any 改成 all 后 targetsOf 回退到固定 Bai/Ma，硬门槛仍拿到两位目标
    const bundle = await buildStoryGateContext(
      { store: deps.store as unknown as StoryGateStore, memory: deps.memory, contentDir: "content" },
      roomId,
    );
    expect(bundle.b4Where).toBe("loc_library");
    expect(bundle.targetIds).toEqual(["npc_bai", "npc_ma"]);
    expect(bundle.presentTargets).toEqual(["npc_bai", "npc_ma"]);

    const { service, jev } = gateService(deps);
    const applied = await service.apply(roomId);
    expect(applied).toMatchObject({ ok: true, applied: true, eligible: true, decision: "advance" });
    expect(jev.calls).toBe(1);
    const state = await deps.store.snapshot(roomId);
    expect(state.entities[actorId]?.attrs.story_gate_b4).toBe(true);
    const wrote = (await deps.store.events(roomId, 0)).filter(
      (env) => env.type === "attr.changed" && (env.payload as { key?: string }).key === "story_gate_b4",
    );
    expect(wrote).toHaveLength(1);
    expect((wrote[0]!.payload as { to?: unknown }).to).toBe(true);

    // 下一次 tick：b4 must 成立 → step 推进到 b5
    expect((await tick()).statusCode).toBe(200);
    expect(await stepOf(deps, roomId, actorId)).toBe("b5_ledger");
  });

  it("地点不对：apply 不写，tick 也不推进", async () => {
    const { app, deps, roomId, actorId } = await setup();
    await seedB4(deps, roomId, actorId, "loc_canteen");
    const tick = () =>
      app.inject({ method: "POST", url: `/api/v1/rooms/${roomId}/map/tick`, headers: ORIGIN, payload: { advance: true } });

    const { service, jev } = gateService(deps);
    const applied = await service.apply(roomId);
    expect(applied).toMatchObject({ ok: true, applied: false, eligible: false, decision: "hold", reason: "location" });
    expect(jev.calls).toBe(0);
    const state = await deps.store.snapshot(roomId);
    expect(state.entities[actorId]?.attrs.story_gate_b4).toBeUndefined();

    expect((await tick()).statusCode).toBe(200);
    expect(await stepOf(deps, roomId, actorId)).toBe("b4_rumor");
  });
});
