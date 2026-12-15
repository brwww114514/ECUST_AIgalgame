import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Proposal } from "../../../packages/shared/src/contract/types.ts";
import {
  boot, closeAndRemove, events, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import {
  AUTO_ATTEMPT_ATTR, AutoAttemptRecorder, autoAttemptFinalCause, autoAttemptKeyOf,
  autoAttemptPlaceholderCause, committedAutoAttemptProposal, decodeAutoAttemptRecord,
  pendingAutoAttemptProposal, type AutoAttemptAdmission, type AutoAttemptExpectation,
  type AutoAttemptPrepareInput, type AutoAttemptServiceDeps,
} from "./story-t3-auto-attempt.ts";

const CONTENT = "你下午是不是去还书了？";
const TARGET = T3_TARGET_ID;

let dataDir = "";
let f: Fx;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
});

function request(overrides: Partial<AutoAttemptExpectation["request"]> = {}) {
  return { mode: "addressed", target: TARGET, content: CONTENT, ...overrides };
}

function expectation(id: string, req = request()): AutoAttemptExpectation {
  return {
    roomId: f.roomId, actorId: f.actorId, playerId: f.actorId,
    clientTurnId: id, request: req,
  };
}

function admission(req = request(), delivery: Partial<AutoAttemptAdmission["delivery"]> = {}): AutoAttemptAdmission {
  return {
    audited: true,
    hardPreconditionPassed: true,
    directTargetId: req.target!,
    delivery: {
      speaker: f.actorId, to: req.target!, mode: "addressed",
      target: req.target, channels: ["content", "action"], content: req.content, ...delivery,
    },
  };
}

function input(id: string, req = request(), overrides: Partial<AutoAttemptPrepareInput> = {}): AutoAttemptPrepareInput {
  return {
    roomId: f.roomId, actorId: f.actorId, playerId: f.actorId,
    clientTurnId: id, request: req, admission: admission(req), expectedSeq: 0, ...overrides,
  };
}

function recorder(arbiter = f.deps.arbiter): AutoAttemptRecorder {
  return new AutoAttemptRecorder({
    store: f.deps.store, arbiter: arbiter as AutoAttemptServiceDeps["arbiter"],
  });
}

async function seq(): Promise<number> {
  return (f.deps.store as unknown as { load(roomId: string): Promise<number> }).load(f.roomId);
}

async function prepare(id: string, req = request(), overrides: Partial<AutoAttemptPrepareInput> = {}) {
  const expectedSeq = overrides.expectedSeq ?? await seq();
  return recorder().prepare(input(id, req, { ...overrides, expectedSeq }));
}

async function bootRoom(): Promise<void> {
  dataDir = await mkdtemp(join(tmpdir(), "g4-b1-"));
  f = await boot(dataDir);
}

describe("G4-B1 自动判定尝试记录（真实 FileStore/Arbiter）", () => {
  it("审核/硬前置/直问/真实投递任一不通过都不占位", async () => {
    await bootRoom();
    const before = (await events(f)).length;
    const req = request();
    const cases: AutoAttemptAdmission[] = [
      { ...admission(req), audited: false },
      { ...admission(req), hardPreconditionPassed: false },
      { ...admission(req), directTargetId: "npc_other" },
      admission(req, { to: f.actorId }),
      admission(req, { to: "npc_other" }),
      admission(req, { target: "npc_other" }),
      admission(req, { content: "不同的正文" }),
      admission(req, { mode: "broadcast" }),
      admission(req, { channels: ["content", "notice"], notice: "旁白" }),
      admission(req, { channels: ["action"], action: "夹带动作" }),
      admission(req, { action: "未请求的动作" }),
    ];
    for (const value of cases) {
      expect(await prepare("ineligible", req, { admission: value }))
        .toMatchObject({ kind: "ineligible" });
    }
    expect((await events(f)).length).toBe(before);
  });

  it("只提交一条 pending，同 ID 同请求回 pending，改文冲突，换 ID 可占位", async () => {
    await bootRoom();
    const before = (await events(f)).length;
    const outcome = await prepare("turn-a");
    expect(outcome).toMatchObject({ kind: "permit", seq: before + 1 });
    const all = await events(f);
    expect(all).toHaveLength(before + 1);
    const event = all.at(-1)!;
    expect(event.type).toBe("attr.changed");
    expect(event.payload).toMatchObject({ entityId: f.actorId, key: AUTO_ATTEMPT_ATTR });
    expect(event.causedBy?.startsWith("evt_auto_attempt_")).toBe(true);
    const decoded = decodeAutoAttemptRecord((event.payload as { to: string }).to);
    expect(decoded).toMatchObject({
      ok: true, record: { st: "p", k: autoAttemptKeyOf(expectation("turn-a")).digest },
    });
    expect(await recorder().inspect(expectation("turn-a"))).toEqual({ kind: "pending", seq: before + 1 });
    const rebuilt = new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter });
    expect(await rebuilt.inspect(expectation("turn-a"))).toEqual({ kind: "pending", seq: before + 1 });

    expect(await prepare("turn-a", request(), { expectedSeq: before + 1 }))
      .toEqual({ kind: "pending", seq: before + 1 });
    expect((await events(f)).length).toBe(before + 1);

    const changed = await prepare("turn-a", request({ content: "换一句话" }));
    expect(changed.kind).toBe("conflict");
    expect((await events(f)).length).toBe(before + 1);
    const targetChanged = request({ target: "npc_other" });
    expect(await prepare("turn-a", targetChanged, {
      admission: admission(targetChanged),
    })).toMatchObject({ kind: "conflict" });
    expect(await prepare("turn-a", request({ mode: "whisper" }), {
      admission: admission(request({ mode: "whisper" })),
    })).toMatchObject({ kind: "conflict" });

    expect(await prepare("turn-b", request(), { expectedSeq: before + 1 }))
      .toMatchObject({ kind: "permit", seq: before + 2 });
  });

  it("最终回执与对话同批落库；只证明消费、可跨重启识别且不重建结果", async () => {
    await bootRoom();
    const permit = await prepare("turn-final");
    if (permit.kind !== "permit") throw new Error("expected permit");
    const e = permit.expectation;
    const memory: Proposal = {
      op: "memory.write",
      args: { ownerId: f.actorId, content: CONTENT, tags: ["dialogue"], visibility: "private", salience: 3 },
      by: "dialogue.speak",
      reason: "test",
    };
    const final = committedAutoAttemptProposal(e).proposal;
    const result = await f.deps.arbiter.apply(
      f.roomId, [memory, final], autoAttemptFinalCause(e, permit.seq),
      { expectedSeq: permit.seq },
    );
    expect(result.ok).toBe(true);
    const finalEvent = result.events.find((entry) => {
      const payload = entry.payload as { key?: string; to?: string };
      return entry.type === "attr.changed" && payload.key === AUTO_ATTEMPT_ATTR;
    });
    expect(decodeAutoAttemptRecord((finalEvent!.payload as { to: string }).to)).toMatchObject({
      ok: true, record: { st: "c" },
    });
    expect(result.events.some((entry) => entry.type === "memory.written")).toBe(true);
    expect(await recorder().inspect(e)).toEqual({ kind: "committed", seq: permit.seq + 2 });

    const count = (await events(f)).length;
    expect(await prepare("turn-final", request(), { expectedSeq: permit.seq + 2 }))
      .toMatchObject({ kind: "committed" });
    expect((await events(f)).length).toBe(count);
    const committed = await recorder().inspect(e);
    expect(JSON.stringify(committed)).not.toContain(CONTENT);
    expect(await prepare("turn-final", request({ content: "改文" }))).toMatchObject({ kind: "conflict" });

    // 另一个请求覆盖本人最后一条记录后，原 committed 仍从历史识别。
    const other = await prepare("turn-after", request({ content: "覆盖原键" }));
    expect(other).toMatchObject({ kind: "permit" });
    expect(await recorder().inspect(e)).toEqual({ kind: "committed", seq: permit.seq + 2 });
  });

  it("同 seq 并发最多一次许可，另一个失败不写第二条占位", async () => {
    await bootRoom();
    const before = await seq();
    const [a, b] = await Promise.all([
      prepare("conc-a", request(), { expectedSeq: before }),
      prepare("conc-b", request(), { expectedSeq: before }),
    ]);
    expect([a, b].filter((outcome) => outcome.kind === "permit")).toHaveLength(1);
    expect((await events(f)).length).toBe(before + 1);
  });

  it("落盘前失败/不明零外呼；占位后异常不重试且重启仍识别 pending", async () => {
    await bootRoom();
    const before = (await events(f)).length;
    const throwing = { apply: async () => { throw new Error("before-write"); } };
    expect(await recorder(throwing as never).prepare(input("fail-before", request(), { expectedSeq: before })))
      .toMatchObject({ kind: "failed" });
    expect((await events(f)).length).toBe(before);

    const fault = { apply: async () => ({ ok: false, seq: before, events: [], error: { code: "E_STORE_FAULT", message: "no write" } }) };
    expect(await recorder(fault as never).prepare(input("fail-result", request(), { expectedSeq: before })))
      .toMatchObject({ kind: "failed", code: "E_STORE_FAULT" });
    expect((await events(f)).length).toBe(before);
    const stale = await prepare("stale-seq", request(), { expectedSeq: before + 5 });
    expect(stale).toMatchObject({ kind: "failed" });
    expect((await events(f)).length).toBe(before);

    let portCalls = 0;
    const real = f.deps.arbiter;
    const unknown = {
      apply: async (...args: Parameters<typeof real.apply>) => {
        await real.apply(...args);
        throw new Error("append-outcome-unknown");
      },
    };
    const outcome = await recorder(unknown as never).prepare(
      input("fail-unknown", request(), { expectedSeq: before }),
    );
    if (outcome.kind === "permit") portCalls += 1;
    expect(outcome).toMatchObject({ kind: "failed" });
    expect(portCalls).toBe(0);
    expect((await events(f)).length).toBe(before + 1);
    expect(await recorder().inspect(expectation("fail-unknown"))).toMatchObject({ kind: "pending" });

    const exactExpectation = expectation("wrong-placeholder");
    const exactCause = autoAttemptPlaceholderCause(exactExpectation, before + 1);
    const exactValue = pendingAutoAttemptProposal(exactExpectation).value;
    const wrongEvents = [
      [{ type: "attr.changed", roomId: f.roomId, actorId: f.actorId, seq: before + 2, causedBy: exactCause.id, payload: { entityId: TARGET, key: AUTO_ATTEMPT_ATTR, to: exactValue } }],
      [{ type: "attr.changed", roomId: f.roomId, actorId: f.actorId, seq: before + 2, causedBy: "evt_auto_attempt_wrong", payload: { entityId: f.actorId, key: AUTO_ATTEMPT_ATTR, to: exactValue } }],
      [{ type: "attr.changed", roomId: f.roomId, actorId: f.actorId, seq: before + 2, causedBy: exactCause.id, payload: { entityId: f.actorId, key: AUTO_ATTEMPT_ATTR, to: "{}" } }],
      [
        { type: "attr.changed", roomId: f.roomId, actorId: f.actorId, seq: before + 2, causedBy: exactCause.id, payload: { entityId: f.actorId, key: AUTO_ATTEMPT_ATTR, to: exactValue } },
        { type: "attr.changed", roomId: f.roomId, actorId: f.actorId, seq: before + 3, causedBy: exactCause.id, payload: { entityId: f.actorId, key: AUTO_ATTEMPT_ATTR, to: exactValue } },
      ],
    ];
    for (const events of wrongEvents) {
      const fake = { apply: async () => ({ ok: true, seq: before + 1, events }) };
      expect(await recorder(fake as never).prepare(input("wrong-placeholder", request(), { expectedSeq: before + 1 })))
        .toMatchObject({ kind: "failed" });
    }
    expect((await events(f)).length).toBe(before + 1);
  });

  it("旧键被新键覆盖后仍按历史识别原请求", async () => {
    await bootRoom();
    const a = await prepare("old-a");
    if (a.kind !== "permit") throw new Error("expected permit");
    const bReq = request({ content: "另一句话" });
    const b = await prepare("new-b", bReq, { expectedSeq: a.seq });
    expect(b).toMatchObject({ kind: "permit" });
    expect(await recorder().inspect(expectation("old-a"))).toEqual({ kind: "pending", seq: a.seq });
    expect(await prepare("old-a", request(), { expectedSeq: b.kind === "permit" ? b.seq : a.seq }))
      .toEqual({ kind: "pending", seq: a.seq });
    expect(await recorder().inspect(expectation("new-b", bReq))).toMatchObject({ kind: "pending" });
  });

  it("损坏或伪造记录 fail closed，不当作新请求", async () => {
    await bootRoom();
    const e = expectation("corrupt");
    const before = await seq();
    const bad = await f.deps.arbiter.apply(
      f.roomId,
      [{ op: "attr.set", args: { entityId: f.actorId, key: AUTO_ATTEMPT_ATTR, value: "{" }, by: "story.auto" }],
      autoAttemptPlaceholderCause(e, before), { expectedSeq: before },
    );
    expect(bad.ok).toBe(true);
    const outcome = await prepare("corrupt", request(), { expectedSeq: before + 1 });
    expect(outcome).toMatchObject({ kind: "conflict" });
    expect((await events(f)).length).toBe(before + 1);
  });

  it("最终回执缺 pending 时 fail closed", async () => {
    await bootRoom();
    const e = expectation("forged-final");
    const before = await seq();
    const result = await f.deps.arbiter.apply(
      f.roomId, [committedAutoAttemptProposal(e).proposal],
      autoAttemptFinalCause(e, before), { expectedSeq: before },
    );
    expect(result.ok).toBe(true);
    expect(await prepare("forged-final", request(), { expectedSeq: before + 1 }))
      .toMatchObject({ kind: "conflict" });
  });

  it("自动判定键不能被 story.verify cause 写入", async () => {
    await bootRoom();
    const e = expectation("perm");
    const before = await seq();
    const cause = { ...autoAttemptPlaceholderCause(e, before), type: "story.verify" };
    const result = await f.deps.arbiter.apply(
      f.roomId, [pendingAutoAttemptProposal(e).proposal], cause, { expectedSeq: before },
    );
    expect(result.ok).toBe(false);
    expect(result.rejected[0]?.code).toBe("E_FORBIDDEN");
    expect((await events(f)).length).toBe(before);
  });

});
