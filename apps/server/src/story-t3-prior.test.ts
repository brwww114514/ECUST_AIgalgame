import { describe, expect, it } from "vitest";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { t3PriorBefore } from "./story-t3-prior.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";

const ROOM = "room_t3_prior";
const PLAYER = "plr_a";

function ev(seq: number, type: string, payload: Record<string, unknown>, roomId = ROOM): Envelope {
  return {
    v: 1, id: `evt_${seq}`, roomId, seq, ts: 1000 + seq,
    actorId: PLAYER, type, payload,
  };
}

function created(seq: number, id: string, attrs: Record<string, unknown>): Envelope {
  return ev(seq, "entity.created", {
    entity: { id, kind: id === T3_TARGET_ID ? "npc" : "plr", name: id, attrs },
  });
}

function attr(seq: number, entityId: string, key: string, from: unknown, to: unknown): Envelope {
  return ev(seq, "attr.changed", { entityId, key, from, to, clamped: false });
}

describe("t3 前序属性投影", () => {
  it("按 entity.created 初值与 attr.changed.to 重建，缺属性保留真实默认空", () => {
    const events = [
      created(1, PLAYER, { story_step: "t3", [T3_POINTS_ATTR]: "A" }),
      created(2, T3_TARGET_ID, {}),
      attr(3, PLAYER, "story_evidence", null, "ev_a"),
      attr(4, PLAYER, "story_evidence", "ev_a", "ev_a,ev_b"),
    ];
    const result = t3PriorBefore(events, ROOM, PLAYER, 5);
    expect(result).toMatchObject({
      ok: true,
      state: {
        step: "t3", points: "A", pointsFrom: "A",
        playerEvidence: "ev_a,ev_b",
        targetKnownEvidence: undefined,
        targetTestimony: undefined,
      },
    });
  });

  it("缺实体/seq 缺口/重复/cross-room/from 不自洽均 fail-closed", () => {
    expect(t3PriorBefore([created(2, PLAYER, { story_step: "t3" })], ROOM, PLAYER, 2))
      .toMatchObject({ ok: false });
    expect(t3PriorBefore([created(1, PLAYER, { story_step: "t3" }), created(3, T3_TARGET_ID, {})],
      ROOM, PLAYER, 3)).toMatchObject({ ok: false, message: expect.stringMatching(/不完整/) });
    expect(t3PriorBefore([created(1, PLAYER, { story_step: "t3" }), created(1, T3_TARGET_ID, {})],
      ROOM, PLAYER, 2)).toMatchObject({ ok: false, message: expect.stringMatching(/重复/) });
    expect(t3PriorBefore([ev(1, "entity.created", {
      entity: { id: PLAYER, kind: "plr", name: PLAYER, attrs: { story_step: "t3" } },
    }, "other_room")], ROOM, PLAYER, 2)).toMatchObject({
      ok: false, message: expect.stringMatching(/跨房/),
    });
    expect(t3PriorBefore([
      created(1, PLAYER, { story_step: "t3", story_evidence: "ev_a" }),
      created(2, T3_TARGET_ID, {}),
      attr(3, PLAYER, "story_evidence", "ev_forged", "ev_b"),
    ], ROOM, PLAYER, 4)).toMatchObject({ ok: false, message: expect.stringMatching(/from/) });
  });

  it("损坏值/非 t3 步骤/损坏 points 不猜完成", () => {
    expect(t3PriorBefore([
      created(1, PLAYER, { story_step: "t3", story_evidence: 42 }),
      created(2, T3_TARGET_ID, {}),
    ], ROOM, PLAYER, 3)).toMatchObject({ ok: false, message: expect.stringMatching(/损坏/) });
    expect(t3PriorBefore([
      created(1, PLAYER, { story_step: "t2" }),
      created(2, T3_TARGET_ID, {}),
    ], ROOM, PLAYER, 3)).toMatchObject({ ok: false, message: expect.stringMatching(/t3/) });
    expect(t3PriorBefore([
      created(1, PLAYER, { story_step: "t3", [T3_POINTS_ATTR]: "AB" }),
      created(2, T3_TARGET_ID, {}),
    ], ROOM, PLAYER, 3)).toMatchObject({ ok: false, message: expect.stringMatching(/进度/) });
  });
});
