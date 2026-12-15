/**
 * G3.2a 共享夹具：真实 createApp/FileStore/Arbiter + 可计数 StoryJudge + LlmSwitch 捕获。
 * 故障/投影测试按文件拆分，避免继续把 closed-stacks-g3.2a.test.ts 撑大。
 */
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { vi } from "vitest";
import type { Envelope, LlmRequest, LlmResult } from "../../../packages/shared/src/contract/types.ts";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { createApp, type App } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { LlmSwitch } from "./llm-switch.ts";
import { registerRoutes } from "./routes.ts";
import {
  VERIFY_RECEIPT_ATTR, decodeVerifyReceipt, type VerifyExpectation,
} from "./story-verify-receipt.ts";

export const headers = { origin: "https://galgame.test", "x-user-id": "u_g32a_fixture" };
export const NATURAL: Record<string, string> = {
  t1: "工作证上写着周文英，她今晚是在这里值班吗？",
  t2: "钥匙板上少了一个闭架库备用钥匙的钩子，另一件在古籍部；案发时段有没有人用过？",
};

export type JudgeMode = "accept" | "reject" | "incomplete";

export interface LlmCall {
  req: LlmRequest;
  prompt: string;
}

export interface Fx {
  app: FastifyInstance;
  deps: App;
  roomId: string;
  actorId: string;
  path: string;
  /** 本测试自己的 StoryJudge 调用次数。 */
  calls: number;
  llmCalls: LlmCall[];
  restore: () => void;
}

export function config(dataDir: string): ServerConfig {
  return {
    port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "test",
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  };
}

export async function boot(dataDir: string, reused?: { roomId: string; actorId: string }): Promise<Fx> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(config(dataDir));
  const llmCalls: LlmCall[] = [];
  const sw = (deps.settings as unknown as { sw: LlmSwitch }).sw;
  const llmSpy = vi.spyOn(sw, "chat").mockImplementation(async (req): Promise<LlmResult> => {
    const prompt = req.messages.map((message) => `${message.role}:\n${message.content}`).join("\n\n");
    llmCalls.push({ req, prompt });
    const raw = JSON.stringify({
      kind: "speak",
      utterance: { mode: "addressed", speaker: req.actorId, target: "林晓", content: "收到。" },
    });
    return {
      raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 },
      model: "mock", latencyMs: 0,
    };
  });
  const app = Fastify();
  registerRoutes(app, deps);
  let roomId = reused?.roomId;
  let actorId = reused?.actorId;
  if (!roomId) {
    const res = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    if (res.statusCode !== 200) throw new Error(`create room failed: ${res.body}`);
    ({ roomId, actorId } = res.json<{ roomId: string; actorId: string }>());
  }
  if (!roomId || !actorId) throw new Error("room missing");
  const fx: Fx = {
    app, deps, roomId, actorId, path: `/api/v1/rooms/${roomId}`, calls: 0, llmCalls,
    restore: () => llmSpy.mockRestore(),
  };
  setJudge(fx, "accept");
  return fx;
}

export function setJudge(f: Fx, mode: JudgeMode): void {
  f.calls = 0;
  f.deps.storyJudge = {
    decide: async () => {
      f.calls += 1;
      if (mode === "reject") {
        return { answers: { verdict: { type: "choice", choice: "reject", probabilities: { accept: 0, reject: 1 } }, complete: { type: "noul", noul: 0 } } };
      }
      if (mode === "incomplete") {
        return { answers: { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 0 } } };
      }
      return { answers: { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 1 } } };
    },
  };
}

export async function post(f: Fx, url: string, payload: unknown, h: Record<string, string> = headers) {
  return f.app.inject({ method: "POST", url, headers: h, payload: payload as Record<string, unknown> });
}

export async function get(f: Fx, url: string, h: Record<string, string> = headers) {
  return f.app.inject({ method: "GET", url, headers: h });
}

export async function move(f: Fx, locId: string, roomId = f.roomId, actorId = f.actorId, h = headers): Promise<void> {
  const res = await post(f, `/api/v1/rooms/${roomId}/map/travel`, { actorId, locId }, h);
  if (res.statusCode !== 200 || res.json().ok !== true) throw new Error(`move failed: ${res.body}`);
}

export async function inspect(f: Fx, step: string, propId: string, roomId = f.roomId, h = headers): Promise<void> {
  const res = await post(f, `/api/v1/rooms/${roomId}/story/inspect`, { step, propId }, h);
  if (res.statusCode !== 200 || res.json().ok !== true) throw new Error(`inspect failed: ${res.body}`);
}

export async function setupT1(f: Fx): Promise<void> {
  await move(f, "loc_library");
  await inspect(f, "t1", "lib_stretcher");
}

export async function verify(f: Fx, payload: Record<string, unknown>, roomId = f.roomId, h = headers) {
  const res = await post(f, `/api/v1/rooms/${roomId}/story/verify`, payload, h);
  return { statusCode: res.statusCode, body: res.body, json: () => res.json() as Record<string, unknown> };
}

export async function eventCount(f: Fx, roomId = f.roomId): Promise<number> {
  return (await f.deps.store.events(roomId, 0)).length;
}

export async function events(f: Fx, roomId = f.roomId): Promise<Envelope[]> {
  return f.deps.store.events(roomId, 0);
}

export async function receiptEvents(f: Fx, roomId = f.roomId): Promise<Envelope[]> {
  return (await events(f, roomId)).filter((entry) => {
    const payload = entry.payload as Record<string, unknown>;
    return entry.type === "attr.changed" && payload.key === VERIFY_RECEIPT_ATTR;
  });
}

export async function lastReceipt(f: Fx, roomId = f.roomId) {
  const raw = (await receiptEvents(f, roomId)).at(-1)?.payload as Record<string, unknown> | undefined;
  const decoded = decodeVerifyReceipt(raw?.to);
  return decoded.ok ? decoded.receipt : undefined;
}

export function expectationOf(
  f: Fx,
  payload: Record<string, unknown>,
  roomId = f.roomId,
  actorId = f.actorId,
): VerifyExpectation {
  return {
    roomId, actorId, playerId: actorId, entry: "verify",
    clientTurnId: String(payload.clientTurnId),
    step: String(payload.step),
    ...(typeof payload.target === "string" ? { target: payload.target } : {}),
    text: String(payload.text),
  };
}

export async function stepOf(f: Fx, roomId = f.roomId): Promise<string> {
  const state = await f.deps.store.snapshot(roomId);
  return String(state.entities[f.actorId]?.attrs.story_step ?? "");
}

export async function close(f: Fx): Promise<void> {
  f.restore();
  await f.app.close();
}
