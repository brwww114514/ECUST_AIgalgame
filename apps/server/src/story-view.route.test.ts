/**
 * 剧情面板端点（GET /rooms/:roomId/story）：真实 createApp + registerRoutes，不 mock 服务层。
 * 断言点：只读（GET 不产事件）、说明来自 content/story/arc.json、开关原样透出。
 */
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { tempDir } from "@galgame/testkit";
import { createApp } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { registerRoutes } from "./routes.ts";

const ORIGIN = { origin: "https://galgame.test" };

function testConfig(dataDir: string, gate: { enabled: boolean; applyEnabled: boolean } | null = null): ServerConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    dataDir,
    contentDir: "content",
    adminToken: "dev-admin",
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
    ...(gate
      ? { storyGate: { enabled: gate.enabled, applyEnabled: gate.applyEnabled, model: "fake/jev", timeoutMs: 2000, applyCooldownMs: 0 } }
      : {}),
  };
}

async function setup(gate: { enabled: boolean; applyEnabled: boolean } | null = null) {
  const deps = await createApp(testConfig(tempDir("galgame-story-view-"), gate));
  const app = Fastify();
  registerRoutes(app, deps);
  const created = await app.inject({ method: "POST", url: "/api/v1/rooms", headers: ORIGIN, payload: { mode: "solo" } });
  expect(created.statusCode).toBe(200);
  const { roomId, actorId } = created.json() as { roomId: string; actorId: string };
  const headers = { ...ORIGIN, "x-user-id": actorId };
  const view = () => app.inject({ method: "GET", url: `/api/v1/rooms/${roomId}/story`, headers });
  const tick = () => app.inject({ method: "POST", url: `/api/v1/rooms/${roomId}/map/tick`, headers, payload: {} });
  return { app, deps, roomId, actorId, headers, view, tick };
}

describe("GET /rooms/:roomId/story（剧情面板只读视图）", () => {
  it("新房间：主线未开局，仍返回剧本与推进门信息；GET 不写状态", async () => {
    const { view, deps, roomId } = await setup();
    const before = (await deps.store.events(roomId, 0)).length;
    const res = await view();
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ok: boolean;
      step: string;
      beat: unknown;
      gate: { id: string; where?: string };
      flags: { gate: boolean; apply: boolean };
    };
    expect(body.ok).toBe(true);
    expect(body.step).toBe("");
    expect(body.beat).toBeNull();
    expect(body.gate).toMatchObject({ id: "b4_rumor", where: "loc_library" });
    expect(body.flags).toEqual({ gate: false, apply: false });
    // 只读端点：请求前后事件条数一致
    expect((await deps.store.events(roomId, 0)).length).toBe(before);
  });

  it("真实 map.tick 开局后：当前节点说明来自 arc.json（不是前端/服务端硬编码）", async () => {
    const { view, tick } = await setup();
    const ticked = await tick();
    expect(ticked.statusCode).toBe(200);
    const body = (await view()).json() as {
      step: string;
      beat: { id: string; act: number; where?: string; brief?: string; next?: string } | null;
    };
    expect(body.step).toBe("b1_periodicals");
    expect(body.beat).toMatchObject({
      id: "b1_periodicals",
      act: 1,
      where: "loc_library",
      brief: "书架最上层那排《校刊》合订本，第十二页被整齐撕走。",
      next: "b2_seal",
    });
  });

  it("feature flag 开启后 flags 透出：gate/apply 可用性与后端注入一致", async () => {
    const shadow = await setup({ enabled: true, applyEnabled: false });
    const shadowBody = (await shadow.view()).json() as { flags: { gate: boolean; apply: boolean } };
    expect(shadowBody.flags).toEqual({ gate: true, apply: false });

    const apply = await setup({ enabled: true, applyEnabled: true });
    const applyBody = (await apply.view()).json() as { flags: { gate: boolean; apply: boolean } };
    expect(applyBody.flags).toEqual({ gate: true, apply: true });
  });

  it("无归属/非法房间沿用既有房间入口拒绝（404）", async () => {
    const { app, headers } = await setup();
    const res = await app.inject({ method: "GET", url: "/api/v1/rooms/room_missing/story", headers });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ ok: false });
  });
});
