/**
 * b4 影子门路由：feature flag 关闭 → 404；开启后硬门槛不满足 → eligible:false，不碰状态。
 * 真 createApp + 真 registerRoutes，不 mock 服务层。
 */
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { tempDir } from "@galgame/testkit";
import { createApp } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { registerRoutes } from "./routes.ts";

const ORIGIN = { origin: "https://galgame.test" };

function testConfig(dataDir: string, enabled: boolean, applyEnabled = false): ServerConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    dataDir,
    contentDir: "content",
    adminToken: "dev-admin",
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
    ...(enabled
      ? { storyGate: { enabled: true, applyEnabled, model: "fake/jev", timeoutMs: 2000, applyCooldownMs: 0 } }
      : {}),
  };
}

async function setup(enabled: boolean, applyEnabled = false) {
  const deps = await createApp(testConfig(tempDir("galgame-story-gate-route-"), enabled, applyEnabled));
  const app = Fastify();
  registerRoutes(app, deps);
  const created = await app.inject({ method: "POST", url: "/api/v1/rooms", headers: ORIGIN, payload: { mode: "solo" } });
  expect(created.statusCode).toBe(200);
  const { roomId, actorId } = created.json() as { roomId: string; actorId: string };
  const gate = () =>
    app.inject({ method: "POST", url: `/api/v1/rooms/${roomId}/story/gate`, headers: { ...ORIGIN, "x-user-id": actorId } });
  const apply = () =>
    app.inject({ method: "POST", url: `/api/v1/rooms/${roomId}/story/gate/apply`, headers: { ...ORIGIN, "x-user-id": actorId } });
  return { app, deps, roomId, actorId, gate, apply };
}

describe("story gate 路由", () => {
  it("feature flag 关闭：404 + 既有错误码，不新增 op/错误码", async () => {
    const { gate } = await setup(false);
    const res = await gate();
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ ok: false, code: "E_FORBIDDEN" });
  });

  it("开启但硬门槛不满足：200 eligible:false，且只读", async () => {
    const { gate, deps, roomId } = await setup(true);
    const before = (await deps.store.events(roomId, 0)).length;
    const res = await gate();
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; eligible: boolean; decision: string; reason?: string; contextHash?: string };
    expect(body).toMatchObject({ ok: true, eligible: false, decision: "hold", reason: "story_step" });
    expect(body.contextHash).toMatch(/^[0-9a-f]{64}$/);
    // shadow：请求不写事件，不把 story_gate_b4 写进状态
    expect((await deps.store.events(roomId, 0)).length).toBe(before);
    const state = await deps.store.snapshot(roomId);
    expect(Object.values(state.entities).every((entity) => entity.attrs.story_gate_b4 === undefined)).toBe(true);
  });

  it("apply flag 关闭：404 + 既有错误码，不写", async () => {
    const { apply, deps, roomId } = await setup(true, false);
    const before = (await deps.store.events(roomId, 0)).length;
    const res = await apply();
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ ok: false, code: "E_FORBIDDEN" });
    expect((await deps.store.events(roomId, 0)).length).toBe(before);
  });

  it("apply flag 开启但硬门槛不满足：applied:false，且只读", async () => {
    const { apply, gate, deps, roomId } = await setup(true, true);
    const before = (await deps.store.events(roomId, 0)).length;
    const res = await apply();
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; applied: boolean; eligible: boolean; decision: string; reason?: string };
    expect(body).toMatchObject({ ok: true, applied: false, eligible: false, decision: "hold", reason: "story_step" });
    // 同房间 shadow 路由行为不变，且两条路径都不写事件
    const shadow = await gate();
    expect(shadow.statusCode).toBe(200);
    expect(shadow.json()).toMatchObject({ ok: true, eligible: false, decision: "hold" });
    expect((shadow.json() as { applied?: boolean }).applied).toBeUndefined();
    expect((await deps.store.events(roomId, 0)).length).toBe(before);
    const state = await deps.store.snapshot(roomId);
    expect(Object.values(state.entities).every((entity) => entity.attrs.story_gate_b4 === undefined)).toBe(true);
  });
});
