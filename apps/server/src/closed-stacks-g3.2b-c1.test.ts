/**
 * G3.2b-C1：t3 私有进度、v2 回执与原子批次基础。
 *
 * 真实 createApp/registerRoutes/FileStore/Arbiter；t1/t2 走真实 HTTP，t3 用
 * 真实 candidate transition + C1 构造器 + Arbiter.apply（不是新版 HTTP 上线）。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterAll, describe, expect, it, vi } from "vitest";
import { closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { transitionCandidate, type CandidateAnswers } from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import { createApp, type App } from "./bootstrap.ts";
import { registerRoutes } from "./routes.ts";
import type { ServerConfig } from "./config.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { T3_POINTS_ATTR, readT3Points, writeT3PointsProposal } from "./story-t3-points.ts";
import { buildT3Batch, type T3Batch } from "./story-t3-batch.ts";
import {
  decodeVerifyReceiptV2, T3_TARGET_ID, verifyReceiptV2Proposal,
} from "./story-verify-receipt-v2.ts";
import {
  inspectVerifyReceiptDetailed, VERIFY_RECEIPT_ATTR, verifyCauseId, verifyKeyOf,
  type VerifyExpectation,
} from "./story-verify-receipt.ts";

const headers = { origin: "https://galgame.test", "x-user-id": "u_g32b_c1" };
const T3_TASK = closedTasks.find((task) => task.id === "t3")!;

function config(dataDir: string): ServerConfig {
  return {
    port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "test",
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  };
}

interface Fx {
  app: FastifyInstance;
  deps: App;
  roomId: string;
  actorId: string;
  path: string;
  llmCalls: string[];
  close: () => Promise<void>;
}

const prevScan = process.env.GALGAME_GOSSIP_SCAN_MS;
afterAll(() => {
  if (prevScan === undefined) delete process.env.GALGAME_GOSSIP_SCAN_MS;
  else process.env.GALGAME_GOSSIP_SCAN_MS = prevScan;
  vi.restoreAllMocks();
});

async function boot(dataDir: string, reused?: { roomId: string; actorId: string }): Promise<Fx> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(config(dataDir));
  const llmCalls: string[] = [];
  const sw = (deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  const spy = vi.spyOn(sw, "chat").mockImplementation(async (req): Promise<unknown> => {
    const prompt = (req as { messages: Array<{ role: string; content: string }> }).messages
      .map((message) => `${message.role}:\n${message.content}`).join("\n\n");
    llmCalls.push(prompt);
    const raw = JSON.stringify({ kind: "speak", utterance: { mode: "addressed", speaker: deps.storyJudge ? "npc_closed_ma" : "npc_closed_ma", target: "林晓", content: "收到。" } });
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
    decide: async () => ({ answers: { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 1 } } }),
  };
  return fx;
}

async function post(f: Fx, url: string, payload: unknown) {
  return f.app.inject({ method: "POST", url, headers, payload: payload as Record<string, unknown> });
}
async function get(f: Fx, url: string) {
  return f.app.inject({ method: "GET", url, headers });
}
async function move(f: Fx, locId: string): Promise<void> {
  const res = await post(f, `${f.path}/map/travel`, { actorId: f.actorId, locId });
  expect(res.statusCode, res.body).toBe(200);
}
async function inspect(f: Fx, step: string, propId: string): Promise<void> {
  const res = await post(f, `${f.path}/story/inspect`, { step, propId });
  expect(res.statusCode, res.body).toBe(200);
}
async function verify(f: Fx, payload: Record<string, unknown>) {
  const res = await post(f, `${f.path}/story/verify`, payload);
  return { statusCode: res.statusCode, body: res.body, json: () => res.json() as Record<string, unknown> };
}
async function setupT3(f: Fx): Promise<void> {
  await move(f, "loc_library");
  await inspect(f, "t1", "lib_stretcher");
  const t1 = await verify(f, {
    step: "t1", target: "npc_closed_lin",
    text: "工作证上写着周文英，她今晚是在这里值班吗？", clientTurnId: "t1",
  });
  expect(t1.statusCode, t1.body).toBe(200);
  expect(t1.json().accepted).toBe(true);
  await inspect(f, "t2", "lib_keyboard");
  const t2 = await verify(f, {
    step: "t2", target: "npc_closed_lin",
    text: "钥匙板上少了一个闭架库备用钥匙的钩子，另一件在古籍部；案发时段有没有人用过？", clientTurnId: "t2",
  });
  expect(t2.statusCode, t2.body).toBe(200);
  expect(t2.json().accepted).toBe(true);
  await move(f, "loc_canteen");
}

const hit = { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } };
const miss = { choice: "miss", probabilities: { hit: 0.1, miss: 0.9 } };
const undecided = { choice: "hit", probabilities: { hit: 0.55, miss: 0.45 } };
const none = { choice: "none", probabilities: { none: 0.9, reverse: 0.05, deny: 0.05 } };
const reverse = { choice: "reverse", probabilities: { none: 0.05, reverse: 0.9, deny: 0.05 } };
const supportHit = { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } };
const supportMiss = { choice: "miss", probabilities: { hit: 0.1, miss: 0.9 } };

function answers(a: unknown, b: unknown, x: unknown, support: unknown): CandidateAnswers {
  return { A: a, B: b, X: x, support } as CandidateAnswers;
}

async function snapshot(f: Fx) {
  return f.deps.store.snapshot(f.roomId);
}

function expectation(f: Fx, clientTurnId: string, overrides: Partial<VerifyExpectation> = {}): VerifyExpectation {
  return {
    roomId: f.roomId, actorId: f.actorId, playerId: f.actorId, entry: "verify",
    clientTurnId, step: "t3", target: T3_TARGET_ID,
    text: "17:25 刷我卡的是陈默，我想问他是不是借卡从侧门进去、进去做什么。",
    ...overrides,
  };
}

interface Prepared {
  batch: T3Batch;
  expectation: VerifyExpectation;
  cause: Envelope;
  expectedSeq: number;
}

async function prepare(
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

async function apply(f: Fx, prepared: Prepared, expectedSeq = prepared.expectedSeq) {
  const result = await f.deps.arbiter.apply(f.roomId, prepared.batch.proposals, prepared.cause, { expectedSeq });
  for (const event of result.events) f.deps.memory.ingest?.(event);
  return result;
}

function receiptRawOf(events: readonly Envelope[]): string | undefined {
  const event = events.filter((entry) => {
    const payload = entry.payload as Record<string, unknown>;
    return entry.type === "attr.changed" && payload.key === VERIFY_RECEIPT_ATTR;
  }).at(-1);
  return event ? String((event.payload as Record<string, unknown>).to) : undefined;
}

async function events(f: Fx): Promise<Envelope[]> {
  return f.deps.store.events(f.roomId, 0);
}

async function closeAndRemove(f: Fx, dataDir: string): Promise<void> {
  await f.close();
  await rm(dataDir, { recursive: true, force: true });
}

describe("G3.2b-C1 t3 私有进度与 v2 批次", () => {
  it("partial A：真实批次落点+回执；同 ID 改走 typed 重放且零判定；出站与模型请求不泄露", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c1-a-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      const memoryBefore = f.deps.memory.all(f.roomId).length;
      const transition = transitionCandidate("", answers(hit, miss, none, supportHit));
      expect(transition.result).toBe("partial");
      expect(transition.added).toEqual(["A"]);
      const prepared = await prepare(f, "", transition, "c1-a");
      const applied = await apply(f, prepared);
      expect(applied.ok, JSON.stringify(applied)).toBe(true);
      expect(applied.applied).toHaveLength(2);

      const state = await snapshot(f);
      expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
      expect(state.entities[f.actorId]!.attrs.story_step).toBe("t3");
      expect(f.deps.memory.all(f.roomId)).toHaveLength(memoryBefore);
      const all = await events(f);
      const raw = receiptRawOf(all)!;
      const decoded = decodeVerifyReceiptV2(raw);
      expect(decoded.ok).toBe(true);
      if (decoded.ok) expect(decoded.receipt).toMatchObject({ v: 2, r: "partial", fb: "partial_a", step: "t3" });

      const detailed = inspectVerifyReceiptDetailed(all, raw, prepared.expectation);
      expect(detailed).toMatchObject({ kind: "v2", accepted: false, result: "partial", feedback: "partial_a" });

      const before = all.length;
      const decide = vi.spyOn(f.deps.storyJudge!, "decide");
      const old = await verify(f, {
        step: "t3", target: T3_TARGET_ID, text: prepared.expectation.text, clientTurnId: "c1-a",
      });
      expect(old.statusCode, old.body).toBe(200);
      expect(old.json()).toMatchObject({ replay: true, result: "partial", accepted: false });
      expect(decide).not.toHaveBeenCalled();
      const changed = await verify(f, {
        step: "t3", target: T3_TARGET_ID, text: `${prepared.expectation.text}改`, clientTurnId: "c1-a",
      });
      expect(changed.statusCode, changed.body).toBe(409);
      expect(decide).not.toHaveBeenCalled();
      decide.mockRestore();
      expect((await events(f)).length).toBe(before);

      const stateRes = await get(f, `${f.path}/state`);
      expect(stateRes.statusCode, stateRes.body).toBe(200);
      expect(stateRes.body).not.toContain(T3_POINTS_ATTR);
      expect(stateRes.body).not.toContain(VERIFY_RECEIPT_ATTR);

      const eventRes = await get(f, `${f.path}/events?fromSeq=0`);
      expect(eventRes.statusCode, eventRes.body).toBe(200);
      expect(eventRes.body).not.toContain(T3_POINTS_ATTR);
      expect(eventRes.body).not.toContain(VERIFY_RECEIPT_ATTR);
      for (const entry of eventRes.json<{ events: Envelope[] }>().events) {
        if (entry.type === "attr.changed") {
          expect((entry.payload as { key?: string }).key).not.toBe(T3_POINTS_ATTR);
          expect((entry.payload as { key?: string }).key).not.toBe(VERIFY_RECEIPT_ATTR);
        }
      }

      const conversation = await post(f, `${f.path}/conversation/turns`, {
        actorId: f.actorId, input: "陈默，你下午在食堂做什么？", clientTurnId: "c1-conv", targetNpcId: T3_TARGET_ID,
      });
      expect(conversation.statusCode, conversation.body).toBe(200);
      expect(f.llmCalls.length).toBeGreaterThan(0);
      const prompt = f.llmCalls.at(-1)!;
      expect(prompt).not.toContain(T3_POINTS_ATTR);
      expect(prompt).not.toContain(VERIFY_RECEIPT_ATTR);
      expect(prompt).not.toContain(raw);

      const travel = await post(f, `${f.path}/map/travel`, { actorId: f.actorId, locId: "loc_library" });
      expect(travel.statusCode, travel.body).toBe(200);
      const travelEvents = travel.json<{ events: Envelope[] }>().events;
      expect(travelEvents.some((entry) => entry.type === "turn.patch")).toBe(true);
      expect(travel.body).not.toContain(T3_POINTS_ATTR);
      expect(travel.body).not.toContain(VERIFY_RECEIPT_ATTR);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("A→B complete：清点一次、step/证据/证词/两条记忆、末条回执，typed 重放 complete", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c1-ab-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      const first = await prepare(f, "", transitionCandidate("", answers(hit, miss, none, supportHit)), "c1-ab-1");
      expect((await apply(f, first)).ok).toBe(true);
      const second = await prepare(f, "A", transitionCandidate("A", answers(hit, hit, none, supportHit)), "c1-ab-2");
      expect(second.batch.result).toBe("complete");
      expect(second.batch.added).toEqual(["B"]);
      const memoryBefore = f.deps.memory.all(f.roomId).length;
      const applied = await apply(f, second);
      expect(applied.ok, JSON.stringify(applied)).toBe(true);
      const state = await snapshot(f);
      expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("");
      expect(state.entities[f.actorId]!.attrs.story_step).toBe("t4");
      expect(String(state.entities[f.actorId]!.attrs.story_evidence)).toContain("ev_chen_statement");
      expect(String(state.entities[T3_TARGET_ID]!.attrs.story_known_evidence)).toContain("ev_card_record");
      expect(String(state.entities[T3_TARGET_ID]!.attrs.story_testimony)).toContain("ts_ma_card");
      expect(f.deps.memory.all(f.roomId)).toHaveLength(memoryBefore + 2);
      const all = await events(f);
      const pointsEvents = all.filter((entry) => {
        const payload = entry.payload as Record<string, unknown>;
        return entry.type === "attr.changed" && payload.key === T3_POINTS_ATTR;
      });
      expect(pointsEvents).toHaveLength(2);
      expect((pointsEvents.at(-1)!.payload as { from: string; to: string })).toMatchObject({ from: "A", to: "" });
      const last = all.at(-1)!;
      expect((last.payload as { key?: string }).key).toBe(VERIFY_RECEIPT_ATTR);
      const detailed = inspectVerifyReceiptDetailed(all, receiptRawOf(all), second.expectation);
      expect(detailed).toMatchObject({ kind: "v2", accepted: true, result: "complete", feedback: "complete" });
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("B→A 与同轮 AB：合齐路径都正确；同轮 AB 不写点", async () => {
    const dirs = [await mkdtemp(join(tmpdir(), "galgame-g32b-c1-ba-")), await mkdtemp(join(tmpdir(), "galgame-g32b-c1-ab2-"))];
    try {
      const ba = await boot(dirs[0]!);
      try {
        await setupT3(ba);
        const first = await prepare(ba, "", transitionCandidate("", answers(miss, hit, none, supportHit)), "c1-ba-1");
        expect(first.batch.result).toBe("partial");
        expect((await apply(ba, first)).ok).toBe(true);
        const second = await prepare(ba, "B", transitionCandidate("B", answers(hit, hit, none, supportHit)), "c1-ba-2");
        expect((await apply(ba, second)).ok).toBe(true);
        expect((await snapshot(ba)).entities[ba.actorId]!.attrs.story_step).toBe("t4");
        expect((await events(ba)).filter((entry) => {
          const payload = entry.payload as Record<string, unknown>;
          return entry.type === "attr.changed" && payload.key === T3_POINTS_ATTR;
        }).map((entry) => (entry.payload as { to: string }).to)).toEqual(["B", ""]);
      } finally {
        await closeAndRemove(ba, dirs[0]!);
      }

      const ab = await boot(dirs[1]!);
      try {
        await setupT3(ab);
        const trans = transitionCandidate("", answers(hit, hit, none, supportHit));
        expect(trans.result).toBe("complete");
        expect(trans.added).toEqual(["A", "B"]);
        const only = await prepare(ab, "", trans, "c1-ab2-1");
        expect((await apply(ab, only)).ok).toBe(true);
        const all = await events(ab);
        expect(all.filter((entry) => {
          const payload = entry.payload as Record<string, unknown>;
          return entry.type === "attr.changed" && payload.key === T3_POINTS_ATTR;
        })).toHaveLength(0);
        expect((await snapshot(ab)).entities[ab.actorId]!.attrs.story_step).toBe("t4");
      } finally {
        await closeAndRemove(ab, dirs[1]!);
      }
    } catch (error) {
      for (const dir of dirs) await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }, 90_000);

  it("unchanged/clarify/conflict 只写回执并保留原点；历史重放不拿今天状态否定旧 partial", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c1-keep-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      const memoryBefore = f.deps.memory.all(f.roomId).length;
      const partial = await prepare(f, "", transitionCandidate("", answers(hit, miss, none, supportHit)), "c1-keep-1");
      expect((await apply(f, partial)).ok).toBe(true);
      const unchanged = await prepare(f, "A", transitionCandidate("A", answers(hit, miss, none, supportHit)), "c1-keep-2");
      expect(unchanged.batch.result).toBe("unchanged");
      expect((await apply(f, unchanged)).ok).toBe(true);
      const clarify = await prepare(f, "A", transitionCandidate("A", answers(undecided, miss, none, supportHit)), "c1-keep-3");
      expect(clarify.batch.result).toBe("clarify");
      expect((await apply(f, clarify)).ok).toBe(true);
      const conflict = await prepare(f, "A", transitionCandidate("A", answers(hit, miss, reverse, supportHit)), "c1-keep-4");
      expect(conflict.batch.result).toBe("conflict");
      expect((await apply(f, conflict)).ok).toBe(true);

      const state = await snapshot(f);
      expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
      expect(f.deps.memory.all(f.roomId)).toHaveLength(memoryBefore);
      const all = await events(f);
      expect(receiptRawOf(all)).toBeTruthy();
      const old = await verify(f, {
        step: "t3", target: T3_TARGET_ID, text: partial.expectation.text, clientTurnId: "c1-keep-1",
      });
      expect(old.statusCode, old.body).toBe(200);
      expect(old.json()).toMatchObject({ replay: true, result: "partial", accepted: false });
      const detailOld = inspectVerifyReceiptDetailed(all, receiptRawOf(all), partial.expectation);
      expect(detailOld).toMatchObject({ kind: "v2", result: "partial", feedback: "partial_a" });
      const detailConflict = inspectVerifyReceiptDetailed(all, receiptRawOf(all), conflict.expectation);
      expect(detailConflict).toMatchObject({ kind: "v2", result: "conflict" });
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("重启/覆盖后历史 partial 仍按当时 from 重放；complete 可继续", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c1-restart-"));
    let f = await boot(dataDir);
    try {
      await setupT3(f);
      const memoryBefore = f.deps.memory.all(f.roomId).length;
      const partial = await prepare(f, "", transitionCandidate("", answers(hit, miss, none, supportHit)), "c1-restart-1");
      expect((await apply(f, partial)).ok).toBe(true);
      const roomId = f.roomId;
      const actorId = f.actorId;
      await f.close();
      f = await boot(dataDir, { roomId, actorId });
      expect((await snapshot(f)).entities[actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
      const allAfterRestart = await events(f);
      expect(inspectVerifyReceiptDetailed(allAfterRestart, receiptRawOf(allAfterRestart), partial.expectation))
        .toMatchObject({ kind: "v2", result: "partial", feedback: "partial_a" });

      const complete = await prepare(f, "A", transitionCandidate("A", answers(hit, hit, none, supportHit)), "c1-restart-2");
      expect((await apply(f, complete)).ok).toBe(true);
      await f.close();
      f = await boot(dataDir, { roomId, actorId });
      const after = await events(f);
      expect((await snapshot(f)).entities[actorId]!.attrs.story_step).toBe("t4");
      expect(inspectVerifyReceiptDetailed(after, receiptRawOf(after), partial.expectation))
        .toMatchObject({ kind: "v2", result: "partial", feedback: "partial_a" });
      expect(inspectVerifyReceiptDetailed(after, receiptRawOf(after), complete.expectation))
        .toMatchObject({ kind: "v2", result: "complete", feedback: "complete" });
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 90_000);

  it("complete 漏清前序单点：真实 apply 也由批次前序识别并拒绝重放", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c1-missing-clear-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      const partial = await prepare(f, "", transitionCandidate("", answers(hit, miss, none, supportHit)), "c1-clear-1");
      expect((await apply(f, partial)).ok).toBe(true);
      const complete = await prepare(f, "A", transitionCandidate("A", answers(hit, hit, none, supportHit)), "c1-clear-2");
      const forged: Prepared = {
        ...complete,
        batch: {
          ...complete.batch,
          proposals: complete.batch.proposals.filter((proposal) => {
            const args = proposal.args as { key?: string };
            return !(proposal.op === "attr.set" && args.key === T3_POINTS_ATTR);
          }),
        },
      };
      expect((await apply(f, forged)).ok).toBe(true);
      expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t4");
      const all = await events(f);
      expect(inspectVerifyReceiptDetailed(all, receiptRawOf(all), complete.expectation).kind).toBe("conflict");
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("改原文/目标/步骤拒绝；损坏点 E_PRECONDITION；异常批次不冒充结果", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c1-reject-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      const partial = await prepare(f, "", transitionCandidate("", answers(hit, miss, none, supportHit)), "c1-reject-1");
      expect((await apply(f, partial)).ok).toBe(true);
      const all = await events(f);
      const raw = receiptRawOf(all)!;
      for (const changed of [
        { ...partial.expectation, text: `${partial.expectation.text}改` },
        { ...partial.expectation, target: "npc_closed_lin" },
        { ...partial.expectation, step: "t4" },
      ]) {
        expect(inspectVerifyReceiptDetailed(all, raw, changed).kind).toBe("conflict");
      }

      const corruptCause: Envelope = {
        v: 1, id: verifyCauseId(f.roomId, all.length, 1_800_000_001_000), roomId: f.roomId,
        seq: all.length, ts: 1_800_000_001_000, actorId: f.actorId, type: "story.verify",
        payload: { step: "t3", target: T3_TARGET_ID },
      };
      const corrupt = [writeT3PointsProposal(f.actorId, "AB" as never, "损坏")];
      const corruptApplied = await f.deps.arbiter.apply(f.roomId, corrupt, corruptCause, { expectedSeq: all.length });
      expect(corruptApplied.ok, JSON.stringify(corruptApplied)).toBe(true);
      const state = await snapshot(f);
      expect(readT3Points(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR])).toMatchObject({ ok: false, code: "E_PRECONDITION" });
      await expect(prepare(f, "A", transitionCandidate("A", answers(hit, miss, none, supportHit)), "c1-reject-2"))
        .rejects.toThrow(/损坏|E_PRECONDITION/);

      const forgedReceipt = verifyReceiptV2Proposal(partial.expectation, "partial", ["A"]);
      const forgedCause: Envelope = {
        ...corruptCause, id: verifyCauseId(f.roomId, all.length + 1, 1_800_000_002_000), seq: all.length + 1,
      };
      const forged = [
        writeT3PointsProposal(f.actorId, "B", "伪造单点"),
        forgedReceipt.proposal,
      ];
      const forgedApplied = await f.deps.arbiter.apply(f.roomId, forged, forgedCause, { expectedSeq: all.length + 1 });
      expect(forgedApplied.ok, JSON.stringify(forgedApplied)).toBe(true);
      const afterForged = await events(f);
      expect(inspectVerifyReceiptDetailed(afterForged, receiptRawOf(afterForged), partial.expectation).kind).toBe("conflict");
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("失败回滚与普通路径非法写：无 points/回执、无记忆", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c1-rollback-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      const memoryBefore = f.deps.memory.all(f.roomId).length;
      const prepared = await prepare(f, "", transitionCandidate("", answers(hit, miss, none, supportHit)), "c1-rollback-1");
      const before = await snapshot(f);
      const eventCountBefore = (await events(f)).length;
      const failed = await apply(f, prepared, prepared.expectedSeq + 1);
      expect(failed.ok).toBe(false);
      expect(failed.error?.code).toBe("E_SEQ_GAP");
      const after = await snapshot(f);
      expect(after.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBeUndefined();
      expect((await events(f)).length).toBe(eventCountBefore);
      expect(f.deps.memory.all(f.roomId)).toHaveLength(memoryBefore);

      const illegalCause: Envelope = {
        v: 1, id: "dialogue:c1", roomId: f.roomId, seq: 0, ts: 1_800_000_003_000,
        actorId: f.actorId, type: "dialogue.speak", payload: {},
      };
      const illegal = await f.deps.arbiter.apply(f.roomId, [
        { op: "attr.set", args: { entityId: f.actorId, key: T3_POINTS_ATTR, value: "A" }, by: "dialogue", reason: "非法" },
      ], illegalCause);
      expect(illegal.ok).toBe(false);
      expect(JSON.stringify(illegal.rejected)).toContain("E_FORBIDDEN");
      expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBeUndefined();
      expect(readT3Points(before.entities[f.actorId]!.attrs[T3_POINTS_ATTR])).toEqual({ ok: true, points: "" });
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("v1/v2 同房隔离：旧 t1 回执正常重放，t3 v2 只走 typed 接口", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c1-mix-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      const t1 = await verify(f, {
        step: "t1", target: "npc_closed_lin",
        text: "工作证上写着周文英，她今晚是在这里值班吗？", clientTurnId: "t1",
      });
      // t1 已在 setupT3 中落过；这里用同 ID 同请求验证 v1 正常重放。
      expect(t1.statusCode, t1.body).toBe(200);
      expect(t1.json().replay).toBe(true);

      const partial = await prepare(f, "", transitionCandidate("", answers(hit, miss, none, supportHit)), "mix-t3");
      expect((await apply(f, partial)).ok).toBe(true);
      const all = await events(f);
      const v1Event = all.find((entry) => {
        const payload = entry.payload as Record<string, unknown>;
        if (entry.type !== "attr.changed" || payload.key !== VERIFY_RECEIPT_ATTR) return false;
        return String(payload.to).includes('"v":1');
      });
      expect(v1Event).toBeTruthy();
      const v2 = inspectVerifyReceiptDetailed(all, receiptRawOf(all), partial.expectation);
      expect(v2).toMatchObject({ kind: "v2", result: "partial" });
      const t1Replay = await verify(f, {
        step: "t1", target: "npc_closed_lin",
        text: "工作证上写着周文英，她今晚是在这里值班吗？", clientTurnId: "t1",
      });
      expect(t1Replay.statusCode, t1Replay.body).toBe(200);
      expect(t1Replay.json().accepted).toBe(true);
      const t3Old = await verify(f, {
        step: "t3", target: T3_TARGET_ID, text: partial.expectation.text, clientTurnId: "mix-t3",
      });
      expect(t3Old.statusCode, t3Old.body).toBe(200);
      expect(t3Old.json()).toMatchObject({ replay: true, result: "partial", accepted: false });
      expect(verifyKeyOf(partial.expectation).digest).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);
});
