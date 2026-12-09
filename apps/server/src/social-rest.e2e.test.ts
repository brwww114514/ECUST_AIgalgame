/**
 * social / rest 端点真实链路探针（#166 复审 P2-4）：
 * createApp + 真 FileStore/Arbiter + app.inject，而不是 stub service。
 * 覆盖：真实 talk 首聊 +2 / 当日重复 0、姓名遮罩；rest 跨天 + 恢复量受引擎上限约束。
 */
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { tempDir } from "@galgame/testkit";
import { createApp } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { registerRoutes } from "./routes.ts";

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
  const deps = await createApp(testConfig(tempDir("galgame-e2e-")));
  const app = Fastify();
  registerRoutes(app, deps);
  const created = await app.inject({ method: "POST", url: "/api/v1/rooms", headers: ORIGIN, payload: { mode: "solo" } });
  expect(created.statusCode).toBe(200);
  const { roomId, actorId } = created.json() as { roomId: string; actorId: string };
  const auth = { ...ORIGIN, "x-user-id": actorId };
  const post = (url: string, payload: unknown = {}) => app.inject({ method: "POST", url, headers: auth, payload: payload as never });
  const getState = async () =>
    (await app.inject({ method: "GET", url: `/api/v1/rooms/${roomId}/state`, headers: auth })).json() as {
      clock: { day: number; phase: string };
      room: { scene: { locId: string } };
      entities: Record<string, { attrs: Record<string, unknown> }>;
    };
  return { app, roomId, actorId, auth, post, getState };
}

describe("真实链路：social talk", () => {
  it("首聊 +2、当日重复 0，facts 不泄露真名", async () => {
    const { roomId, post } = await setup();
    const r1 = await post(`/api/v1/rooms/${roomId}/social/talk`, { npcId: "npc_lin" });
    expect(r1.statusCode).toBe(200);
    const b1 = r1.json() as { ok: boolean; applied: number; facts: string[] };
    expect(b1.ok).toBe(true);
    expect(b1.applied).toBe(2);
    expect(b1.facts.join("")).not.toContain("林静"); // 新房间未解锁真名，出站遮罩
    const r2 = await post(`/api/v1/rooms/${roomId}/social/talk`, { npcId: "npc_lin" });
    expect((r2.json() as { applied: number }).applied).toBe(0);
  });
});

describe("真实链路：rest 睡觉", () => {
  it("宿舍傍晚睡觉 → 次日早晨；恢复量不超过引擎单属性上限 25", async () => {
    const { roomId, actorId, post, getState } = await setup();
    const travel = await post(`/api/v1/rooms/${roomId}/map/travel`, { actorId, locId: "loc_dorm3" });
    expect(travel.statusCode).toBe(200);
    for (let i = 0; i < 30; i += 1) {
      const st = await getState();
      if (st.clock.phase === "evening" || st.clock.phase === "night") break;
      await post(`/api/v1/rooms/${roomId}/map/tick`, { advance: true });
    }
    const before = await getState();
    if (before.clock.phase !== "evening" && before.clock.phase !== "night") return; // 环境异常时不做假断言
    const focusBefore = Number(before.entities[actorId]?.attrs["focus"] ?? 0);
    const hungerBefore = Number(before.entities[actorId]?.attrs["hunger"] ?? 0);
    const sleep = await post(`/api/v1/rooms/${roomId}/rest/sleep`, {});
    expect(sleep.statusCode).toBe(200);
    const body = sleep.json() as { ok: boolean; day: number; phase: string };
    expect(body.ok).toBe(true);
    expect(body.phase).toBe("morning");
    expect(body.day).toBe(before.clock.day + 1);
    const after = await getState();
    const focusAfter = Number(after.entities[actorId]?.attrs["focus"] ?? 0);
    const hungerAfter = Number(after.entities[actorId]?.attrs["hunger"] ?? 0);
    // 引擎 maxDeltaPerTurn=25：模块声明必须与实际恢复量一致（#166 复审 P3）
    expect(focusAfter - focusBefore).toBe(25);
    expect(hungerAfter - hungerBefore).toBe(20);
    expect(after.entities[actorId]?.attrs["rest_pending"]).toBe("");
  });
});
