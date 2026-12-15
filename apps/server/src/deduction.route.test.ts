/**
 * 推理板端点（3.9.0 / §5.2.13）真实路由测试。
 * 真 createApp + 真 registerRoutes：不 mock 服务层。
 */
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { tempDir } from "@galgame/testkit";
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

async function setup() {
  const deps = await createApp(testConfig(tempDir("galgame-deduction-route-")));
  const app = Fastify();
  registerRoutes(app, deps);
  const created = await app.inject({ method: "POST", url: "/api/v1/rooms", headers: ORIGIN, payload: { mode: "solo" } });
  expect(created.statusCode).toBe(200);
  const { roomId, actorId } = created.json() as { roomId: string; actorId: string };
  const headers = { ...ORIGIN, "x-user-id": actorId };
  const post = (action: string, payload: Record<string, unknown> = {}) =>
    app.inject({ method: "POST", url: `/api/v1/rooms/${roomId}/deduction/${action}`, headers, payload });
  return { app, deps, roomId, actorId, headers, post };
}

describe("推理板端点（3.9.0）", () => {
  it("board：首次调用铺下作者线并返回快照", async () => {
    const { post } = await setup();
    const res = await post("board");
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; facts: string[]; applied: number; board: string | null };
    expect(body.ok).toBe(true);
    expect(body.applied).toBeGreaterThan(0);
    expect(body.board).toBeTruthy();
    const snap = JSON.parse(body.board!) as { title: string; evidence: unknown[] };
    expect(snap.title).toBe("设备移交测试案");
    expect(Array.isArray(snap.evidence)).toBe(true);
  });

  it("同一动作重复调用：第二次不再铺线（幂等）", async () => {
    const { post, deps, roomId } = await setup();
    await post("board");
    const again = await post("board");
    expect(again.statusCode).toBe(200);
    const body = again.json() as { applied: number };
    // 快照内容没变时，模块不产出任何提案
    expect(body.applied).toBe(0);
    const events = await deps.store.events(roomId, 0);
    const seeded = events.filter((e) => e.type === "plot.upserted").length;
    expect(seeded).toBe(4);
  });

  it("accuse：没有线索时返回 200，但不会结案", async () => {
    const { post } = await setup();
    await post("board");
    const res = await post("accuse", { question: "q_who", answer: "operator_a" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; applied: number; facts: string[] };
    expect(body.applied).toBe(0);
    expect(body.facts.join("")).toContain("证据还不够");
  });

  it("link：线索不够时不产出提案", async () => {
    const { post } = await setup();
    await post("board");
    const res = await post("link");
    expect(res.statusCode).toBe(200);
    const body = res.json() as { applied: number; facts: string[] };
    expect(body.applied).toBe(0);
    expect(body.facts.join("")).toContain("凑不出");
  });

  it("未知 action → 400 E_SCHEMA_INVALID", async () => {
    const { post } = await setup();
    const res = await post("hack");
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code: string }).code).toBe("E_SCHEMA_INVALID");
  });

  it("accuse 缺字段 → 400 E_SCHEMA_INVALID", async () => {
    const { post } = await setup();
    const res = await post("accuse", { question: "q_who" });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code: string }).code).toBe("E_SCHEMA_INVALID");
  });

  it("房间不存在 → 404", async () => {
    const { app, headers } = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/rooms/room_missing/deduction/board",
      headers,
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("推理板端点：指控频控", () => {
  it("连续两次指控 → 第二次 429 E_RATE_LIMITED（不会每次都烧 3 次模型调用）", async () => {
    const { post } = await setup();
    await post("board");
    const first = await post("accuse", { question: "q_who", answer: "operator_a" });
    expect(first.statusCode).toBe(200);
    const second = await post("accuse", { question: "q_who", answer: "operator_a" });
    expect(second.statusCode).toBe(429);
    expect((second.json() as { code: string }).code).toBe("E_RATE_LIMITED");
  });

  it("board / link 不受指控频控影响", async () => {
    const { post } = await setup();
    await post("board");
    await post("accuse", { question: "q_who", answer: "operator_a" });
    const board = await post("board");
    const link = await post("link");
    expect(board.statusCode).toBe(200);
    expect(link.statusCode).toBe(200);
  });
});
describe("路由异常收口（#165 P2）", () => {
  it("服务层抛异常 → 503 E_STORE_FAULT 契约错误体（不冒 500）", async () => {
    const { deps, post } = await setup();
    const original = deps.deduction!.run.bind(deps.deduction);
    deps.deduction!.run = async () => {
      throw new Error("boom");
    };
    try {
      const res = await post("board");
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ ok: false, code: "E_STORE_FAULT" });
    } finally {
      deps.deduction!.run = original;
    }
  });
});

describe("#165 P2-1：错误码 → HTTP 状态映射", () => {
  it("E_SEQ_GAP → 503 + retryable（不再 404）", async () => {
    const { deps, post } = await setup();
    deps.deduction!.run = async () => ({ ok: false, facts: [], applied: 0, board: null, code: "E_SEQ_GAP", message: "写入冲突", retryable: true });
    const res = await post("board");
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ ok: false, code: "E_SEQ_GAP", retryable: true });
  });

  it("E_STORE_FAULT → 503；E_MODULE_FAULT → 500", async () => {
    const { deps, post } = await setup();
    deps.deduction!.run = async () => ({ ok: false, facts: [], applied: 0, board: null, code: "E_STORE_FAULT", message: "存储故障", retryable: true });
    expect((await post("link")).statusCode).toBe(503);
    deps.deduction!.run = async () => ({ ok: false, facts: [], applied: 0, board: null, code: "E_MODULE_FAULT", message: "模块炸了" });
    expect((await post("link")).statusCode).toBe(500);
  });
});