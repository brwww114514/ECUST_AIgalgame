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
  const deps = await createApp(testConfig(tempDir("galgame-social-route-")));
  const app = Fastify();
  registerRoutes(app, deps);
  const created = await app.inject({ method: "POST", url: "/api/v1/rooms", headers: ORIGIN, payload: { mode: "solo" } });
  expect(created.statusCode).toBe(200);
  const { roomId, actorId } = created.json() as { roomId: string; actorId: string };
  const post = (action: string, payload: Record<string, unknown> = {}) =>
    app.inject({
      method: "POST",
      url: `/api/v1/rooms/${roomId}/social/${action}`,
      headers: { ...ORIGIN, "x-user-id": actorId },
      payload,
    });
  return { deps, roomId, actorId, post };
}

describe("社交动作端点（3.12.0）", () => {
  it("talk：服务层成功 → 200 {ok,facts,applied}", async () => {
    const { deps, post } = await setup();
    deps.social!.run = async () => ({ ok: true, facts: ["聊了几句"], applied: 2 });
    const res = await post("talk");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, facts: ["聊了几句"], applied: 2 });
  });

  it("成功 facts 走姓名遮罩，不提前暴露 NPC 真名（第二轮复审）", async () => {
    const { deps, post } = await setup();
    deps.social!.run = async () => ({ ok: true, facts: ["你和林静聊了几句今天的课和天气。"], applied: 1 });
    const res = await post("talk", { npcId: "npc_lin" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { facts: string[] };
    expect(body.facts[0]).not.toContain("林静");
    expect(body.facts[0]).not.toBe("你和林静聊了几句今天的课和天气。");
  });

  it("未知 action → 400 E_SCHEMA_INVALID", async () => {
    const { post } = await setup();
    const res = await post("hack");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ ok: false, code: "E_SCHEMA_INVALID" });
  });

  it("模块拒绝（NPC 不在场/物品不在手）→ 404 E_REF_NOT_FOUND", async () => {
    const { deps, post } = await setup();
    deps.social!.run = async () => ({ ok: false, facts: [], applied: 0, code: "E_REF_NOT_FOUND", message: "不在场" });
    const res = await post("gift", { npcId: "npc_lin" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ ok: false, code: "E_REF_NOT_FOUND" });
  });
});
