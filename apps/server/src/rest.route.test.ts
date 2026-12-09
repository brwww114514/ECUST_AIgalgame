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
  const deps = await createApp(testConfig(tempDir("galgame-rest-route-")));
  const app = Fastify();
  registerRoutes(app, deps);
  const created = await app.inject({ method: "POST", url: "/api/v1/rooms", headers: ORIGIN, payload: { mode: "solo" } });
  expect(created.statusCode).toBe(200);
  const { roomId, actorId } = created.json() as { roomId: string; actorId: string };
  const sleep = () =>
    app.inject({
      method: "POST",
      url: `/api/v1/rooms/${roomId}/rest/sleep`,
      headers: { ...ORIGIN, "x-user-id": actorId },
      payload: {},
    });
  return { deps, sleep };
}

describe("睡觉端点（3.13.0）", () => {
  it("服务层成功 → 200 {ok,facts,applied,day,phase}", async () => {
    const { deps, sleep } = await setup();
    deps.rest!.sleep = async () => ({ ok: true, facts: ["你睡了一觉"], applied: 3, day: 2, phase: "morning" });
    const res = await sleep();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, facts: ["你睡了一觉"], applied: 3, day: 2, phase: "morning" });
  });

  it("E_SEQ_GAP → 503 且 retryable（与 social 对齐）", async () => {
    const { deps, sleep } = await setup();
    deps.rest!.sleep = async () => ({ ok: false, facts: [], applied: 0, code: "E_SEQ_GAP", message: "seq gap" });
    const res = await sleep();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ ok: false, code: "E_SEQ_GAP", retryable: true });
  });

  it("不在宿舍/时段不对 → 409 E_PRECONDITION（真实 RestService 校验）", async () => {
    const { sleep } = await setup();
    const res = await sleep();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ ok: false, code: "E_PRECONDITION" });
  });
});