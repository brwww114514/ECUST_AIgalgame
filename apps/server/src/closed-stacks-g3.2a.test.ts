/**
 * G3.2a：/story/verify 的持久回执与重放。
 *
 * 只用真实 createApp/registerRoutes + FileStore + Arbiter；上游 StoryJudge 是可计数替身。
 * 覆盖成功/两类语义拒绝、同 ID 重放、覆盖后历史重放、重启、改请求 409、并发忙锁、
 * 跨房/权限、前置/技术/存储/seq 失败、旧 cause、伪造回执与出站脱敏。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterAll, describe, expect, it, vi } from "vitest";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { VERIFY_FEEDBACK_FACTS } from "../../../content/story/closed-stacks/closed-stacks-verify.ts";
import { createApp, type App } from "./bootstrap.ts";
import { registerRoutes } from "./routes.ts";
import type { ServerConfig } from "./config.ts";
import {
  VERIFY_RECEIPT_ATTR, decodeVerifyReceipt, verifyKeyOf, verifyReceiptProposal,
  verifyCauseId, type VerifyExpectation,
} from "./story-verify-receipt.ts";

const BASE_HEADERS = { origin: "https://galgame.test", "x-user-id": "u_g32a" };
const headers = BASE_HEADERS;

const NATURAL: Record<string, string> = {
  t1: "工作证上写着周文英，她今晚是在这里值班吗？",
  t2: "钥匙板上少了一个闭架库备用钥匙的钩子，另一件在古籍部；案发时段有没有人用过？",
};

type JudgeMode = "accept" | "reject" | "incomplete";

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
  calls: number;
  restore: () => void;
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
  const app = Fastify();
  registerRoutes(app, deps);
  let roomId = reused?.roomId;
  let actorId = reused?.actorId;
  if (!roomId) {
    const res = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    expect(res.statusCode, res.body).toBe(200);
    ({ roomId, actorId } = res.json<{ roomId: string; actorId: string }>());
  }
  if (!roomId || !actorId) throw new Error("room missing");
  const fx: Fx = {
    app, deps, roomId, actorId, path: `/api/v1/rooms/${roomId}`, calls: 0,
    restore: () => undefined,
  };
  setJudge(fx, "accept");
  fx.restore = () => { deps.storyJudge = undefined; };
  return fx;
}

function setJudge(f: Fx, mode: JudgeMode): void {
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

async function post(f: Fx, url: string, payload: unknown, h: Record<string, string> = headers) {
  return f.app.inject({ method: "POST", url, headers: h, payload: payload as Record<string, unknown> });
}

async function get(f: Fx, url: string, h: Record<string, string> = headers) {
  return f.app.inject({ method: "GET", url, headers: h });
}

function pathOf(roomId: string): string {
  return `/api/v1/rooms/${roomId}`;
}

async function createRoom(f: Fx, h: Record<string, string> = headers) {
  const res = await f.app.inject({
    method: "POST", url: "/api/v1/rooms", headers: h,
    payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<{ roomId: string; actorId: string }>();
}

async function move(f: Fx, locId: string, roomId = f.roomId, actorId = f.actorId, h = headers): Promise<void> {
  const res = await post(f, `${pathOf(roomId)}/map/travel`, { actorId, locId }, h);
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().ok, res.body).toBe(true);
}

async function inspect(f: Fx, step: string, propId: string, roomId = f.roomId, h = headers): Promise<void> {
  const res = await post(f, `${pathOf(roomId)}/story/inspect`, { step, propId }, h);
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().ok, res.body).toBe(true);
}

async function setupT1(f: Fx, roomId = f.roomId, actorId = f.actorId, h = headers): Promise<void> {
  await move(f, "loc_library", roomId, actorId, h);
  await inspect(f, "t1", "lib_stretcher", roomId, h);
}

async function verify(f: Fx, payload: Record<string, unknown>, roomId = f.roomId, h = headers) {
  const res = await post(f, `${pathOf(roomId)}/story/verify`, payload, h);
  return { statusCode: res.statusCode, body: res.body, json: () => res.json() as Record<string, unknown> };
}

async function eventCount(f: Fx, roomId = f.roomId): Promise<number> {
  return (await f.deps.store.events(roomId, 0)).length;
}

async function receiptEvents(f: Fx, roomId = f.roomId): Promise<Array<{ payload: Record<string, unknown> }>> {
  return (await f.deps.store.events(roomId, 0)).filter((entry) => {
    const payload = entry.payload as Record<string, unknown>;
    return entry.type === "attr.changed" && payload.key === VERIFY_RECEIPT_ATTR;
  }) as never;
}

async function lastReceipt(f: Fx, roomId = f.roomId) {
  const events = await receiptEvents(f, roomId);
  const raw = events.at(-1)?.payload.to;
  const decoded = decodeVerifyReceipt(raw);
  expect(decoded.ok, String(raw)).toBe(true);
  return decoded.ok ? decoded.receipt : undefined;
}

function expectationOf(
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

function stepOf(f: Fx, roomId = f.roomId): Promise<string> {
  return f.deps.store.snapshot(roomId).then((state) => String(state.entities[f.actorId]?.attrs.story_step ?? ""));
}

describe("G3.2a 红测：三条旧缺陷", () => {
  it("任意 causedBy 命中不得当成成功回执", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-red1-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      const seq = await (f.deps.store as typeof f.deps.store & { load: (roomId: string) => Promise<number> }).load(f.roomId);
      const applied = await f.deps.arbiter!.apply(f.roomId, [{
        op: "attr.set", args: { entityId: f.actorId, key: "story_route", value: "" }, by: "test", reason: "伪造 cause",
      }], {
        v: 1, id: `verify_${f.roomId}_forged`, roomId: f.roomId, seq: seq + 1, ts: Date.now(),
        actorId: f.actorId, type: "tick", payload: {},
      });
      expect(applied.ok, JSON.stringify(applied)).toBe(true);
      const before = await eventCount(f);
      const res = await verify(f, {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "forged",
      });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().accepted).not.toBe(true);
      expect(f.calls).toBe(0);
      expect(await eventCount(f)).toBe(before);
    } finally {
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("语义拒绝必须落回执，同 ID 重放不再判定", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-red2-"));
    const f = await boot(dataDir);
    setJudge(f, "reject");
    try {
      await setupT1(f);
      const first = await verify(f, {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "reject-same",
      });
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().accepted).toBe(false);
      expect(f.calls).toBe(1);
      const second = await verify(f, {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "reject-same",
      });
      expect(second.statusCode, second.body).toBe(200);
      expect(second.json().accepted).toBe(false);
      expect(second.json().replay).toBe(true);
      expect(f.calls).toBe(1);
    } finally {
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("同 ID 改原文必须 409 且零调用、零写入", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-red3-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      const first = await verify(f, {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "same-id",
      });
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().accepted).toBe(true);
      expect(f.calls).toBe(1);
      const before = await eventCount(f);
      const changed = await verify(f, {
        step: "t1", target: "npc_closed_lin", text: `${NATURAL.t1}改`, clientTurnId: "same-id",
      });
      expect(changed.statusCode, changed.body).toBe(409);
      expect(f.calls).toBe(1);
      expect(await eventCount(f)).toBe(before);
    } finally {
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("G3.2a 成功回执与历史重放", () => {
  it("成功原子落步+记忆+回执；覆盖后/重启/缺席 judge 仍按事件历史重放", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-ok-"));
    let f = await boot(dataDir);
    try {
      await setupT1(f);
      const payload = { step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "ok-1" };
      const first = await verify(f, payload);
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().accepted).toBe(true);
      expect(f.calls).toBe(1);
      expect(await stepOf(f)).toBe("t2");
      expect(f.deps.memory.all(f.roomId)).toHaveLength(2);

      const events1 = await receiptEvents(f);
      expect(events1).toHaveLength(1);
      const raw1 = String(events1[0]!.payload.to);
      expect(raw1.length).toBeLessThanOrEqual(512);
      expect(raw1).not.toContain(NATURAL.t1);
      const receipt1 = await lastReceipt(f);
      expect(receipt1?.r).toBe("accepted");
      expect(receipt1?.step).toBe("t1");
      const expected1 = verifyKeyOf(expectationOf(f, payload));
      expect(receipt1?.k).toBe(expected1.digest);
      expect(receipt1?.fp).toBe(expected1.fingerprint);

      const countAfterFirst = await eventCount(f);
      const memoryAfterFirst = f.deps.memory.all(f.roomId).length;
      const replay = await verify(f, payload);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json().accepted).toBe(true);
      expect(replay.json().replay).toBe(true);
      expect(f.calls).toBe(1);
      expect(await eventCount(f)).toBe(countAfterFirst);
      expect(f.deps.memory.all(f.roomId)).toHaveLength(memoryAfterFirst);

      // 覆盖：推进到 t2，玩家属性只剩 t2 回执，t1 仍能从 EventLog 重放。
      await inspect(f, "t2", "lib_keyboard");
      const t2 = await verify(f, {
        step: "t2", target: "npc_closed_lin", text: NATURAL.t2, clientTurnId: "ok-2",
      });
      expect(t2.statusCode, t2.body).toBe(200);
      expect(t2.json().accepted).toBe(true);
      expect(f.calls).toBe(2);
      expect(await stepOf(f)).toBe("t3");
      expect((await lastReceipt(f))?.step).toBe("t2");

      const beforeOldReplay = await eventCount(f);
      const memoryBeforeOldReplay = f.deps.memory.all(f.roomId).length;
      const oldReplay = await verify(f, payload);
      expect(oldReplay.statusCode, oldReplay.body).toBe(200);
      expect(oldReplay.json().accepted).toBe(true);
      expect(oldReplay.json().replay).toBe(true);
      expect((oldReplay.json().investigation as { step?: string }).step).toBe("t3");
      expect(f.calls).toBe(2);
      expect(await eventCount(f)).toBe(beforeOldReplay);
      expect(f.deps.memory.all(f.roomId)).toHaveLength(memoryBeforeOldReplay);

      // 当前步骤已变且 judge 缺席：回执命中必须先于 Jev 可用性检查。
      f.deps.storyJudge = undefined;
      const withoutJudge = await verify(f, payload);
      expect(withoutJudge.statusCode, withoutJudge.body).toBe(200);
      expect(withoutJudge.json().replay).toBe(true);
      expect(f.calls).toBe(2);

      const countBeforeRestart = await eventCount(f);
      const memoryBeforeRestart = f.deps.memory.all(f.roomId).length;
      await f.app.close();
      f = await boot(dataDir, { roomId: f.roomId, actorId: f.actorId });
      f.deps.storyJudge = undefined;
      const restarted = await verify(f, payload);
      expect(restarted.statusCode, restarted.body).toBe(200);
      expect(restarted.json().accepted).toBe(true);
      expect(restarted.json().replay).toBe(true);
      expect(f.calls).toBe(0);
      expect(await eventCount(f)).toBe(countBeforeRestart);
      expect(f.deps.memory.all(f.roomId)).toHaveLength(memoryBeforeRestart);
    } finally {
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("G3.2a 两类语义拒绝", () => {
  it("拒绝/不完整都只写回执；同 ID 重放安全反馈，同文本新 ID 重新判定", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-rej-"));
    const f = await boot(dataDir);
    setJudge(f, "reject");
    try {
      await setupT1(f);
      const rejectPayload = {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "rej-1",
      };
      const reject = await verify(f, rejectPayload);
      expect(reject.statusCode, reject.body).toBe(200);
      expect(reject.json().accepted).toBe(false);
      expect(reject.json().facts).toEqual([VERIFY_FEEDBACK_FACTS.rejected]);
      expect(f.calls).toBe(1);
      expect(await stepOf(f)).toBe("t1");
      expect(f.deps.memory.all(f.roomId)).toHaveLength(0);
      expect(await receiptEvents(f)).toHaveLength(1);
      expect((await lastReceipt(f))?.r).toBe("rejected");
      expect((await lastReceipt(f))?.fb).toBe("rejected");

      const rejectReplay = await verify(f, rejectPayload);
      expect(rejectReplay.statusCode, rejectReplay.body).toBe(200);
      expect(rejectReplay.json().accepted).toBe(false);
      expect(rejectReplay.json().replay).toBe(true);
      expect(rejectReplay.json().facts).toEqual([VERIFY_FEEDBACK_FACTS.rejected]);
      expect(f.calls).toBe(1);

      setJudge(f, "incomplete");
      const incompletePayload = {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "inc-1",
      };
      const incomplete = await verify(f, incompletePayload);
      expect(incomplete.statusCode, incomplete.body).toBe(200);
      expect(incomplete.json().accepted).toBe(false);
      expect(incomplete.json().facts).toEqual([VERIFY_FEEDBACK_FACTS.incomplete]);
      expect(f.calls).toBe(1);
      expect(await receiptEvents(f)).toHaveLength(2);
      expect((await lastReceipt(f))?.fb).toBe("incomplete");

      const incompleteReplay = await verify(f, incompletePayload);
      expect(incompleteReplay.json().replay).toBe(true);
      expect(incompleteReplay.json().facts).toEqual([VERIFY_FEEDBACK_FACTS.incomplete]);
      expect(f.calls).toBe(1);

      // 同文本换新 ID 是新动作：仍可继续判定，不被“同文本”误当重放。
      setJudge(f, "reject");
      const newId = await verify(f, {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "rej-2",
      });
      expect(newId.statusCode, newId.body).toBe(200);
      expect(newId.json().accepted).toBe(false);
      expect(f.calls).toBe(1);
      expect(await receiptEvents(f)).toHaveLength(3);

      // 覆盖：换新 ID 通过 t1，步骤已变；旧拒绝回执仍按事件历史重放，且 judge 缺席也不重判。
      setJudge(f, "accept");
      const advanced = await verify(f, {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "after-reject",
      });
      expect(advanced.statusCode, advanced.body).toBe(200);
      expect(advanced.json().accepted).toBe(true);
      expect(await stepOf(f)).toBe("t2");
      expect(f.deps.memory.all(f.roomId)).toHaveLength(2);
      const beforeOldReject = await eventCount(f);
      f.deps.storyJudge = undefined;
      const oldReject = await verify(f, rejectPayload);
      expect(oldReject.statusCode, oldReject.body).toBe(200);
      expect(oldReject.json().accepted).toBe(false);
      expect(oldReject.json().replay).toBe(true);
      expect(oldReject.json().facts).toEqual([VERIFY_FEEDBACK_FACTS.rejected]);
      expect(f.calls).toBe(1);
      expect(await eventCount(f)).toBe(beforeOldReject);
      expect(f.deps.memory.all(f.roomId)).toHaveLength(2);
    } finally {
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("拒绝回执跨重启仍只重放安全反馈，不重新判定", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-rej-restart-"));
    let f = await boot(dataDir);
    try {
      await setupT1(f);
      setJudge(f, "reject");
      const payload = { step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "rej-restart" };
      const first = await verify(f, payload);
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().accepted).toBe(false);
      const count = await eventCount(f);
      await f.app.close();
      f = await boot(dataDir, { roomId: f.roomId, actorId: f.actorId });
      f.deps.storyJudge = undefined;
      const replay = await verify(f, payload);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json().accepted).toBe(false);
      expect(replay.json().replay).toBe(true);
      expect(replay.json().facts).toEqual([VERIFY_FEEDBACK_FACTS.rejected]);
      expect(f.calls).toBe(0);
      expect(await eventCount(f)).toBe(count);
      expect(f.deps.memory.all(f.roomId)).toHaveLength(0);
    } finally {
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("G3.2a 同 ID 改请求", () => {
  it("改原文/目标/步骤都 409，零调用零事件；完全一致才重放", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-changed-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      const payload = { step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "same" };
      const first = await verify(f, payload);
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().accepted).toBe(true);
      expect(f.calls).toBe(1);
      const before = await eventCount(f);

      for (const changed of [
        { ...payload, text: `${NATURAL.t1}改` },
        { ...payload, target: "npc_closed_ma" },
        { ...payload, step: "t2" },
        { ...payload, target: undefined },
      ]) {
        const res = await verify(f, changed);
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json().code).toBe("E_PRECONDITION");
        expect(f.calls).toBe(1);
        expect(await eventCount(f)).toBe(before);
      }

      const replay = await verify(f, payload);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json().replay).toBe(true);
      expect(f.calls).toBe(1);
    } finally {
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("G3.2a 隔离与并发", () => {
  it("跨房同 ID 不复用；非成员 403 且零调用", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-iso-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      const payload = { step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "iso" };
      const first = await verify(f, payload);
      expect(first.statusCode, first.body).toBe(200);
      expect(f.calls).toBe(1);

      const room2 = await createRoom(f);
      await setupT1(f, room2.roomId, room2.actorId);
      setJudge(f, "accept");
      const second = await verify(f, payload, room2.roomId);
      expect(second.statusCode, second.body).toBe(200);
      expect(second.json().accepted).toBe(true);
      expect(second.json().replay).toBeUndefined();
      expect(f.calls).toBe(1);
      expect(await receiptEvents(f, room2.roomId)).toHaveLength(1);

      const intruder = { ...BASE_HEADERS, "x-user-id": "u_intruder" };
      const denied = await verify(f, payload, f.roomId, intruder);
      expect(denied.statusCode, denied.body).toBe(403);
      expect(f.calls).toBe(1);

      const key1 = verifyKeyOf(expectationOf(f, payload, f.roomId));
      const key2 = verifyKeyOf(expectationOf(f, payload, room2.roomId, room2.actorId));
      const keyOtherActor = verifyKeyOf(expectationOf(f, payload, f.roomId, "plr_other"));
      expect(key1.digest).not.toBe(key2.digest);
      expect(key1.digest).not.toBe(keyOtherActor.digest);
    } finally {
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("同房并发：第二个请求忙锁 409；首个提交后重试命中回执", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-conc-"));
    const f = await boot(dataDir);
    let release!: () => void;
    try {
      await setupT1(f);
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let started!: () => void;
      const startedP = new Promise<void>((resolve) => { started = resolve; });
      let calls = 0;
      f.deps.storyJudge = {
        decide: async () => {
          calls += 1;
          started();
          await gate;
          return { answers: { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 1 } } };
        },
      };
      const payload = { step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "conc" };
      const first = verify(f, payload);
      await startedP;
      const second = await verify(f, payload);
      expect(second.statusCode, second.body).toBe(409);
      expect(second.json().code).toBe("E_TURN_BUSY");
      expect(calls).toBe(1);
      release();
      const firstRes = await first;
      expect(firstRes.statusCode, firstRes.body).toBe(200);
      expect(firstRes.json().accepted).toBe(true);
      const replay = await verify(f, payload);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json().replay).toBe(true);
      expect(calls).toBe(1);
    } finally {
      release?.();
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("G3.2a 失败与重试边界", () => {
  it("前置失败/技术失败/存储失败/seq 竞争都不写回执，修复后可重试", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-fail-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      setJudge(f, "accept");
      const before = await eventCount(f);

      const badTarget = await verify(f, {
        step: "t1", target: "npc_closed_ma", text: NATURAL.t1, clientTurnId: "precondition",
      });
      expect(badTarget.statusCode, badTarget.body).toBe(409);
      expect(f.calls).toBe(0);
      expect(await eventCount(f)).toBe(before);

      const badStep = await verify(f, {
        step: "t2", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "precondition-step",
      });
      expect(badStep.statusCode, badStep.body).toBe(409);
      expect(f.calls).toBe(0);
      expect(await eventCount(f)).toBe(before);

      f.deps.storyJudge = {
        decide: async () => {
          f.calls += 1;
          const error = new Error("timeout");
          (error as Error & { kind: string }).kind = "timeout";
          throw error;
        },
      };
      const timeout = await verify(f, {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "timeout",
      });
      expect(timeout.statusCode, timeout.body).toBe(504);
      expect(await eventCount(f)).toBe(before);

      f.deps.storyJudge = undefined;
      const unavailable = await verify(f, {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "unavailable",
      });
      expect(unavailable.statusCode, unavailable.body).toBe(503);
      expect(unavailable.json().code).toBe("E_JEV_UNAVAILABLE");
      expect(await eventCount(f)).toBe(before);

      f.deps.storyJudge = { decide: async () => ({ answers: {} }) };
      const badFormat = await verify(f, {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "bad-format",
      });
      expect(badFormat.statusCode, badFormat.body).toBe(409);
      expect(badFormat.json().code).toBe("E_JEV_FORMAT");
      expect(await eventCount(f)).toBe(before);

      setJudge(f, "accept");
      const afterTimeout = await verify(f, {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "timeout",
      });
      expect(afterTimeout.statusCode, afterTimeout.body).toBe(200);
      expect(afterTimeout.json().accepted).toBe(true);

      const secondDir = await mkdtemp(join(tmpdir(), "galgame-g32a-fail2-"));
      const g = await boot(secondDir);
      try {
        await setupT1(g);
        setJudge(g, "accept");
        const countBefore = await eventCount(g);
        const failSpy = vi.spyOn(g.deps.arbiter!, "apply").mockResolvedValueOnce({
          ok: false, error: { code: "E_STORE_FAULT", message: "injected" },
          rejected: [], events: [], mode: "atomic", seq: 0, applied: [],
        } as never);
        const storeFail = await verify(g, {
          step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "store-fail",
        });
        expect(storeFail.statusCode, storeFail.body).toBe(503);
        expect(await eventCount(g)).toBe(countBefore);
        failSpy.mockRestore();
        const recovered = await verify(g, {
          step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "store-fail",
        });
        expect(recovered.statusCode, recovered.body).toBe(200);
        expect(recovered.json().accepted).toBe(true);

        const raceDir = await mkdtemp(join(tmpdir(), "galgame-g32a-race-"));
        const h = await boot(raceDir);
        try {
          await setupT1(h);
          setJudge(h, "accept");
          const arb = h.deps.arbiter!;
          const original = arb.apply.bind(arb);
          const raceSpy = vi.spyOn(arb, "apply").mockImplementationOnce(async (roomId, ops, cause, opts) => {
            const seq = await (h.deps.store as typeof h.deps.store & { load: (id: string) => Promise<number> }).load(roomId);
            await original(roomId, [{
              op: "attr.set", args: { entityId: h.actorId, key: "story_route", value: "" }, by: "test", reason: "race",
            }], {
              v: 1, id: "race-writer", roomId, seq: seq + 1, ts: Date.now(), actorId: h.actorId, type: "tick", payload: {},
            });
            return original(roomId, ops, cause, opts);
          });
          const race = await verify(h, {
            step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "race",
          });
          expect(race.statusCode, race.body).toBe(409);
          expect(race.json().code).toBe("E_SEQ_GAP");
          expect(await receiptEvents(h)).toHaveLength(0);
          raceSpy.mockRestore();
          const afterRace = await verify(h, {
            step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "race",
          });
          expect(afterRace.statusCode, afterRace.body).toBe(200);
          expect(afterRace.json().accepted).toBe(true);
        } finally {
          h.restore();
          await h.app.close();
          await rm(raceDir, { recursive: true, force: true });
        }
      } finally {
        g.restore();
        await g.app.close();
        await rm(secondDir, { recursive: true, force: true });
      }
    } finally {
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 90_000);
});

describe("G3.2a 旧 cause / 伪造 / 坏回执", () => {
  it("旧 verify_<room>_<id> 真实推进也只能 409，不猜指纹", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-legacy-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      const seq = await (f.deps.store as typeof f.deps.store & { load: (id: string) => Promise<number> }).load(f.roomId);
      const applied = await f.deps.arbiter!.apply(f.roomId, [{
        op: "attr.set", args: { entityId: f.actorId, key: "story_step", value: "t2" }, by: "test", reason: "旧成功",
      }], {
        v: 1, id: `verify_${f.roomId}_legacy`, roomId: f.roomId, seq: seq + 1, ts: Date.now(),
        actorId: f.actorId, type: "tick", payload: {},
      });
      expect(applied.ok, JSON.stringify(applied)).toBe(true);
      const before = await eventCount(f);
      const res = await verify(f, {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "legacy",
      });
      expect(res.statusCode, res.body).toBe(409);
      expect(f.calls).toBe(0);
      expect(await eventCount(f)).toBe(before);
    } finally {
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("同键但只有 accepted 回执、没有 step/memory 的伪造批次 409", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-forge-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      const payload = { step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "forge" };
      const expectation = expectationOf(f, payload);
      const forged = verifyReceiptProposal(expectation, { accepted: true });
      const seq = await (f.deps.store as typeof f.deps.store & { load: (id: string) => Promise<number> }).load(f.roomId);
      const applied = await f.deps.arbiter!.apply(f.roomId, [forged.proposal], {
        v: 1, id: verifyCauseId(f.roomId, seq), roomId: f.roomId, seq: seq + 1, ts: Date.now(),
        actorId: f.actorId, type: "story.verify", payload: {},
      });
      expect(applied.ok, JSON.stringify(applied)).toBe(true);
      const before = await eventCount(f);
      const res = await verify(f, payload);
      expect(res.statusCode, res.body).toBe(409);
      expect(f.calls).toBe(0);
      expect(await eventCount(f)).toBe(before);
    } finally {
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("非 verify 写入被拒；坏版本回执 fail closed", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-bad-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      const payload = { step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "bad" };
      const expectation = expectationOf(f, payload);
      const good = verifyReceiptProposal(expectation, { accepted: true });
      // 普通 turn/tick 不能写保留属性：整批拒绝，零事件。
      const seq = await (f.deps.store as typeof f.deps.store & { load: (id: string) => Promise<number> }).load(f.roomId);
      const applied = await f.deps.arbiter!.apply(f.roomId, [good.proposal], {
        v: 1, id: "turn_other", roomId: f.roomId, seq: seq + 1, ts: Date.now(),
        actorId: f.actorId, type: "turn.input", payload: {},
      });
      expect(applied.ok, JSON.stringify(applied)).toBe(false);
      expect(applied.rejected[0]?.code).toBe("E_FORBIDDEN");
      const before = await eventCount(f);
      expect(await eventCount(f)).toBe(before);

      const badVersionPayload = {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "bad-version",
      };
      const badExpectation = expectationOf(f, badVersionPayload);
      const badKey = verifyKeyOf(badExpectation);
      const badValue = JSON.stringify({
        v: 2, k: badKey.digest, s: badKey.scope, fp: badKey.fingerprint,
        step: "t1", r: "accepted",
      });
      const seq2 = await (f.deps.store as typeof f.deps.store & { load: (id: string) => Promise<number> }).load(f.roomId);
      const applied2 = await f.deps.arbiter!.apply(f.roomId, [{
        op: "attr.set", args: { entityId: f.actorId, key: VERIFY_RECEIPT_ATTR, value: badValue },
        by: "test", reason: "坏版本回执",
      }], {
        v: 1, id: verifyCauseId(f.roomId, seq2), roomId: f.roomId, seq: seq2 + 1, ts: Date.now(),
        actorId: f.actorId, type: "story.verify", payload: {},
      });
      expect(applied2.ok, JSON.stringify(applied2)).toBe(true);
      const beforeBad = await eventCount(f);
      const badVersion = await verify(f, badVersionPayload);
      expect(badVersion.statusCode, badVersion.body).toBe(409);
      expect(f.calls).toBe(0);
      expect(await eventCount(f)).toBe(beforeBad);
    } finally {
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("G3.2a 出站脱敏", () => {
  it("/state、/events、/story、/map/travel 都不带私有回执/指纹/原话", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-leak-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      const payload = { step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "leak" };
      const accepted = await verify(f, payload);
      expect(accepted.statusCode, accepted.body).toBe(200);
      const receipt = await lastReceipt(f);
      const key = verifyKeyOf(expectationOf(f, payload));

      const state = await get(f, `${f.path}/state`);
      expect(state.statusCode, state.body).toBe(200);
      expect(state.body).not.toContain(VERIFY_RECEIPT_ATTR);
      expect(state.body).not.toContain(key.digest);
      expect(state.body).not.toContain(receipt?.fp ?? "");
      expect(state.body).not.toContain(NATURAL.t1);

      const events = await get(f, `${f.path}/events?fromSeq=0&limit=200`);
      expect(events.statusCode, events.body).toBe(200);
      expect(events.body).not.toContain(VERIFY_RECEIPT_ATTR);
      expect(events.body).not.toContain(key.digest);
      expect(events.body).not.toContain(receipt?.fp ?? "");
      const rows = events.json() as { events?: Array<{ type?: string; payload?: Record<string, unknown> }> };
      expect((rows.events ?? []).some((entry) =>
        entry.type === "attr.changed" && entry.payload?.key === VERIFY_RECEIPT_ATTR,
      )).toBe(false);

      const story = await get(f, `${f.path}/story`);
      expect(story.statusCode, story.body).toBe(200);
      expect(story.body).not.toContain(VERIFY_RECEIPT_ATTR);
      expect(story.body).not.toContain(key.digest);
      expect(story.body).not.toContain(receipt?.fp ?? "");

      const travel = await post(f, `${f.path}/map/travel`, { actorId: f.actorId, locId: "loc_teaching_1" });
      expect(travel.statusCode, travel.body).toBe(200);
      expect(travel.body).not.toContain(VERIFY_RECEIPT_ATTR);
      expect(travel.body).not.toContain(key.digest);
      expect(travel.body).not.toContain(receipt?.fp ?? "");
    } finally {
      f.restore();
      await f.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});
