/**
 * G3.2b-C1 真实房测试夹具。
 *
 * 只给测试用：真实 createApp/registerRoutes/FileStore/Arbiter；t1/t2 走真实
 * HTTP，t3 用真实 candidate transition + C1 构造器 + Arbiter.apply。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { vi } from "vitest";
import { closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { transitionCandidate, type CandidateAnswers } from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import { createApp, type App } from "./bootstrap.ts";
import { registerRoutes } from "./routes.ts";
import type { ServerConfig } from "./config.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";
import { buildT3Batch, type T3Batch } from "./story-t3-batch.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import {
  VERIFY_RECEIPT_ATTR, verifyCauseId, type VerifyExpectation,
} from "./story-verify-receipt.ts";

export const headers = { origin: "https://galgame.test", "x-user-id": "u_g32b_c1" };
export const T3_TASK = closedTasks.find((task) => task.id === "t3")!;

export function config(dataDir: string, g4B2 = false, g4C2b = false): ServerConfig {
  return {
    port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "test",
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
    ...(g4B2 ? { g4B2: true } : {}),
    ...(g4C2b ? { g4C2b: true } : {}),
  };
}

export interface Fx {
  app: FastifyInstance;
  deps: App;
  roomId: string;
  actorId: string;
  path: string;
  llmCalls: string[];
  close: () => Promise<void>;
}

export async function boot(
  dataDir: string,
  reused?: { roomId: string; actorId: string },
  opts: { g4B2?: boolean; g4C2b?: boolean } = {},
): Promise<Fx> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(config(dataDir, opts.g4B2 === true, opts.g4C2b === true));
  const llmCalls: string[] = [];
  const sw = (deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  const spy = vi.spyOn(sw, "chat").mockImplementation(async (req): Promise<unknown> => {
    const prompt = (req as { messages: Array<{ role: string; content: string }> }).messages
      .map((message) => `${message.role}:\n${message.content}`).join("\n\n");
    llmCalls.push(prompt);
    const raw = JSON.stringify({ kind: "speak", utterance: { mode: "addressed", speaker: "npc_closed_ma", target: "林晓", content: "收到。" } });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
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
    app, deps, roomId, actorId, path: `/api/v1/rooms/${roomId}`, llmCalls,
    close: async () => { spy.mockRestore(); await app.close(); },
  };
  deps.storyJudge = {
    decide: async () => ({ answers: { verdict: { choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { noul: 1 } } }),
  };
  return fx;
}

export async function post(f: Fx, url: string, payload: unknown) {
  return f.app.inject({ method: "POST", url, headers, payload: payload as Record<string, unknown> });
}
export async function get(f: Fx, url: string) {
  return f.app.inject({ method: "GET", url, headers });
}
export async function move(f: Fx, locId: string): Promise<void> {
  const res = await post(f, `${f.path}/map/travel`, { actorId: f.actorId, locId });
  expectOk(res.statusCode, res.body);
}
export async function inspect(f: Fx, step: string, propId: string): Promise<void> {
  const res = await post(f, `${f.path}/story/inspect`, { step, propId });
  expectOk(res.statusCode, res.body);
}
export async function verify(f: Fx, payload: Record<string, unknown>) {
  const res = await post(f, `${f.path}/story/verify`, payload);
  return { statusCode: res.statusCode, body: res.body, json: () => res.json() as Record<string, unknown> };
}
export async function setupT3(f: Fx): Promise<void> {
  await move(f, "loc_library");
  await inspect(f, "t1", "lib_stretcher");
  const t1 = await verify(f, {
    step: "t1", target: "npc_closed_lin",
    text: "工作证上写着周文英，她今晚是在这里值班吗？", clientTurnId: "t1",
  });
  expectOk(t1.statusCode, t1.body);
  if (t1.json().accepted !== true) throw new Error(`t1 not accepted: ${t1.body}`);
  await inspect(f, "t2", "lib_keyboard");
  const t2 = await verify(f, {
    step: "t2", target: "npc_closed_lin",
    text: "钥匙板上少了一个闭架库备用钥匙的钩子，另一件在古籍部；案发时段有没有人用过？", clientTurnId: "t2",
  });
  expectOk(t2.statusCode, t2.body);
  if (t2.json().accepted !== true) throw new Error(`t2 not accepted: ${t2.body}`);
  await move(f, "loc_canteen");
}

function expectOk(status: number, body: string): void {
  if (status !== 200) throw new Error(`expected 200, got ${status}: ${body}`);
}

export const hit = { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } };
export const miss = { choice: "miss", probabilities: { hit: 0.1, miss: 0.9 } };
export const undecided = { choice: "hit", probabilities: { hit: 0.55, miss: 0.45 } };
export const none = { choice: "none", probabilities: { none: 0.9, reverse: 0.05, deny: 0.05 } };
export const reverse = { choice: "reverse", probabilities: { none: 0.05, reverse: 0.9, deny: 0.05 } };
export const supportHit = { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } };
export const supportMiss = { choice: "miss", probabilities: { hit: 0.1, miss: 0.9 } };

export function answers(a: unknown, b: unknown, x: unknown, support: unknown): CandidateAnswers {
  return { A: a, B: b, X: x, support } as CandidateAnswers;
}

export async function snapshot(f: Fx) {
  return f.deps.store.snapshot(f.roomId);
}

export function expectation(f: Fx, clientTurnId: string, overrides: Partial<VerifyExpectation> = {}): VerifyExpectation {
  return {
    roomId: f.roomId, actorId: f.actorId, playerId: f.actorId, entry: "verify",
    clientTurnId, step: "t3", target: T3_TARGET_ID,
    text: "17:25 刷我卡的是陈默，我想问他是不是借卡从侧门进去、进去做什么。",
    ...overrides,
  };
}

export interface Prepared {
  batch: T3Batch;
  expectation: VerifyExpectation;
  cause: Envelope;
  expectedSeq: number;
}

export async function prepare(
  f: Fx,
  prior: "" | "A" | "B",
  transition: ReturnType<typeof transitionCandidate>,
  clientTurnId: string,
  overrides: Partial<VerifyExpectation> = {},
): Promise<Prepared> {
  const state = await snapshot(f);
  const player = state.entities[f.actorId]!;
  const target = state.entities[T3_TARGET_ID]!;
  const exp = expectation(f, clientTurnId, overrides);
  const expectedSeq = await (f.deps.store as unknown as { load(roomId: string): Promise<number> }).load(f.roomId);
  const now = 1_800_000_000_000 + expectedSeq;
  const cause: Envelope = {
    v: 1, id: verifyCauseId(f.roomId, expectedSeq, now), roomId: f.roomId, seq: expectedSeq,
    ts: now, actorId: f.actorId, type: "story.verify", payload: { step: "t3", target: T3_TARGET_ID },
  };
  const batch = buildT3Batch({
    expectation: exp, player, state, task: T3_TASK, target, prior, transition, cause: cause.id,
  });
  return { batch, expectation: exp, cause, expectedSeq };
}

export async function apply(f: Fx, prepared: Prepared, expectedSeq = prepared.expectedSeq) {
  const result = await f.deps.arbiter.apply(f.roomId, prepared.batch.proposals, prepared.cause, { expectedSeq });
  for (const event of result.events) f.deps.memory.ingest?.(event);
  return result;
}

export function receiptRawOf(events: readonly Envelope[]): string | undefined {
  const event = events.filter((entry) => {
    const payload = entry.payload as Record<string, unknown>;
    return entry.type === "attr.changed" && payload.key === VERIFY_RECEIPT_ATTR;
  }).at(-1);
  return event ? String((event.payload as Record<string, unknown>).to) : undefined;
}

export async function events(f: Fx): Promise<Envelope[]> {
  return f.deps.store.events(f.roomId, 0);
}

export async function closeAndRemove(f: Fx, dataDir: string): Promise<void> {
  await f.close();
  await rm(dataDir, { recursive: true, force: true });
}

export { mkdtemp, join, tmpdir, T3_POINTS_ATTR };
