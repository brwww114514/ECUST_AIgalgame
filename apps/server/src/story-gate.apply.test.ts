/**
 * b4 影子门 apply（Phase 4a）：写入条件、地点硬门槛与失败路径。
 * 用真实 store/memory 夹具，Jev/Arbiter 用注入 fake，不走网络。
 */
import { describe, expect, it } from "vitest";
import type { StoryGateStore } from "./story-gate.context.ts";
import type { JevClient } from "./story-gate.jev.ts";
import { StoryGateService, type GateArbiter } from "./story-gate.ts";
import { PLR, ROOM, answerSet, fakeArbiter, fakeJev, fixture } from "./story-gate.testkit.ts";

function applyService(jev: JevClient, arbiter: GateArbiter, data = fixture()) {
  return new StoryGateService({
    store: data.store,
    memory: data.memory,
    contentDir: "content",
    jev,
    arbiter,
    config: { applyCooldownMs: 0 },
  });
}

describe("story gate · apply（Phase 4a）", () => {
  it("advance：只调用一次 attr.set(true)，cause=tick，带 expectedSeq", async () => {
    const data = fixture();
    const arbiter = fakeArbiter();
    const result = await applyService(fakeJev(answerSet()), arbiter, data).apply(ROOM);
    expect(result).toMatchObject({ ok: true, applied: true, decision: "advance" });
    expect(arbiter.calls).toHaveLength(1);
    const call = arbiter.calls[0]!;
    expect(call.ops).toHaveLength(1);
    expect(call.ops[0]).toMatchObject({
      op: "attr.set",
      by: "story.gate",
      args: { entityId: PLR, key: "story_gate_b4", value: true },
    });
    expect(call.cause.type).toBe("tick");
    expect(call.opts?.expectedSeq).toBe(data.store.seq(ROOM));
  });

  it("hold：不写", async () => {
    const arbiter = fakeArbiter();
    const jev = fakeJev(
      answerSet({ approach: { type: "choice", choice: "hold", confidence: 0.9, probabilities: { advance: 0.1, hold: 0.9 } } }),
    );
    const result = await applyService(jev, arbiter).apply(ROOM);
    expect(result).toMatchObject({ ok: true, applied: false, decision: "hold" });
    expect(arbiter.calls).toHaveLength(0);
  });

  it("already true：不写", async () => {
    const arbiter = fakeArbiter();
    const result = await applyService(fakeJev(answerSet()), arbiter, fixture({ gateApplied: true })).apply(ROOM);
    expect(result).toMatchObject({ ok: true, applied: false, reason: "already" });
    expect(arbiter.calls).toHaveLength(0);
  });

  it("目标在场但不在 b4 地点：eligible:false，不调 Jev、不写", async () => {
    const jev = fakeJev(answerSet());
    const arbiter = fakeArbiter();
    const result = await applyService(jev, arbiter, fixture({ locId: "loc_canteen" })).apply(ROOM);
    expect(result).toMatchObject({ ok: true, applied: false, eligible: false, decision: "hold", reason: "location" });
    expect(jev.calls).toBe(0);
    expect(arbiter.calls).toHaveLength(0);
  });

  it("stale story_step：不写", async () => {
    const base = fixture();
    let snapshots = 0;
    const store: StoryGateStore = {
      async snapshot(roomId) {
        snapshots += 1;
        const state = await base.store.snapshot(roomId);
        if (snapshots < 2) return state;
        const player = state.entities[PLR]!;
        return {
          ...state,
          entities: { ...state.entities, [PLR]: { ...player, attrs: { ...player.attrs, story_step: "b5_ledger" } } },
        };
      },
      events: (roomId, fromSeq, limit) => base.store.events(roomId, fromSeq, limit),
      load: (roomId) => base.store.load(roomId),
      seq: (roomId) => base.store.seq(roomId),
    };
    const arbiter = fakeArbiter();
    const service = new StoryGateService({
      store,
      memory: base.memory,
      contentDir: "content",
      jev: fakeJev(answerSet()),
      arbiter,
      config: { applyCooldownMs: 0 },
    });
    const result = await service.apply(ROOM);
    expect(result).toMatchObject({ ok: false, applied: false, reason: "stale" });
    expect(arbiter.calls).toHaveLength(0);
  });

  it("写前地点变化：stale，不写", async () => {
    const base = fixture();
    let snapshots = 0;
    const store: StoryGateStore = {
      async snapshot(roomId) {
        snapshots += 1;
        const state = await base.store.snapshot(roomId);
        if (snapshots < 2) return state;
        return { ...state, room: { ...state.room, scene: { ...state.room.scene, locId: "loc_canteen" } } };
      },
      events: (roomId, fromSeq, limit) => base.store.events(roomId, fromSeq, limit),
      load: (roomId) => base.store.load(roomId),
      seq: (roomId) => base.store.seq(roomId),
    };
    const arbiter = fakeArbiter();
    const service = new StoryGateService({
      store,
      memory: base.memory,
      contentDir: "content",
      jev: fakeJev(answerSet()),
      arbiter,
      config: { applyCooldownMs: 0 },
    });
    const result = await service.apply(ROOM);
    expect(result).toMatchObject({ ok: false, applied: false, reason: "stale" });
    expect(arbiter.calls).toHaveLength(0);
  });

  it("arbiter 拒绝：ok:false、applied:false", async () => {
    const arbiter = fakeArbiter({
      ok: false,
      applied: [],
      error: { code: "E_FORBIDDEN", message: "denied" },
    });
    const result = await applyService(fakeJev(answerSet()), arbiter).apply(ROOM);
    expect(result).toMatchObject({ ok: false, applied: false, reason: "arbiter_rejected", code: "E_FORBIDDEN" });
    expect(arbiter.calls).toHaveLength(1);
  });
});
