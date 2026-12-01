/**
 * 主线「空白页」的真实链路探针（不是 fixture）。
 *
 * 走真实 createApp：真实 ModuleHost 扫描 content/modules/story、真实 FileStore、真实 Arbiter；
 * 只把 LLM 端口留空（本模块不调模型）。断言的是**事件日志里真的出现了** story_* 的写入。
 */
import { readFile } from "node:fs/promises";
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
  const deps = await createApp(testConfig(tempDir("galgame-story-")));
  const app = Fastify();
  registerRoutes(app, deps);
  const created = await app.inject({ method: "POST", url: "/api/v1/rooms", headers: ORIGIN, payload: { mode: "solo" } });
  expect(created.statusCode).toBe(200);
  const { roomId, actorId } = created.json() as { roomId: string; actorId: string };
  const tick = (advance = true) =>
    app.inject({ method: "POST", url: `/api/v1/rooms/${roomId}/map/tick`, headers: ORIGIN, payload: { advance } });
  const state = () => app.inject({ method: "GET", url: `/api/v1/rooms/${roomId}/state`, headers: ORIGIN });
  return { app, deps, roomId, actorId, tick, state };
}

type AttrEvent = { key?: string; to?: unknown; entityId?: string };

function storyAttrs(events: Array<{ type: string; payload: unknown }>): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const e of events) {
    if (e.type !== "attr.changed") continue;
    const p = e.payload as AttrEvent;
    if (typeof p.key === "string" && p.key.startsWith("story_")) out.set(p.key, p.to);
  }
  return out;
}

describe("主线模块：真实链路", () => {
  it("第一次 tick 就开出主线：story_arc + story_step 真的写进事件日志", async () => {
    const { deps, roomId, tick } = await setup();
    const res = await tick();
    expect(res.statusCode).toBe(200);
    const events = await deps.store.events(roomId, 0);
    const attrs = storyAttrs(events as never);
    expect(attrs.get("story_arc")).toBe("arc_blank_page");
    expect(attrs.get("story_step")).toBe("b1_periodicals");
  });

  it("站在图书馆 tick：推进到下一拍，命痕 m1 记进 story_marks，第一幕 F 仍为 0（早锁豁免）", async () => {
    const { deps, roomId, tick } = await setup();
    await tick(); // 开局
    const before = (await deps.store.events(roomId, 0)).length;
    await tick(); // 开局后的下一拍：在图书馆，b1 成立
    const fresh = (await deps.store.events(roomId, 0)).slice(before);
    const attrs = storyAttrs(fresh as never);
    expect(String(attrs.get("story_marks") ?? "")).toContain("m1_register");
    expect(attrs.get("story_step")).toBe("b2_seal");
    // 早锁：m1 带 actExempt:1，第一幕不计入 F
    expect(Number(attrs.get("story_fate"))).toBe(0);
  });

  it("不满足 must 时只累积压力场，不推进节点", async () => {
    const { deps, roomId, tick } = await setup();
    await tick();
    await tick(); // 完成 b1 → b2_seal（要求人在实验楼）
    const before = (await deps.store.events(roomId, 0)).length;
    await tick(); // 还在图书馆 → b2 不成立
    const fresh = (await deps.store.events(roomId, 0)).slice(before);
    const attrs = storyAttrs(fresh as never);
    expect(attrs.has("story_step")).toBe(false);
    expect(Number(attrs.get("story_momentum"))).toBeGreaterThan(0);
  });

  it("story_* 在 registry 里声明为 secret（进提示词前会被过滤）", async () => {
    // 说明：/state 目前不做 secret 过滤（README「已知临时债」issue #74），
    // 但提示词渲染只取 public（packages/engine/src/turn.prompt.ts:48），
    // 所以这里断言的是 registry 声明——它决定了模型看不看得到。
    const raw = await readFile(new URL("../../../content/registry/attrs.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { attrs: Array<{ key: string; visibility: string }> };
    const story = parsed.attrs.filter((a) => a.key.startsWith("story_"));
    expect(story.length).toBeGreaterThanOrEqual(7);
    for (const a of story) expect(a.visibility).toBe("secret");
  });
});
