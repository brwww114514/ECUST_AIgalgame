import { describe, expect, it } from "vitest";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { validateT3ReceiptBatch } from "./story-verify-receipt-v2-batch.ts";
import { T3_TARGET_ID, verifyReceiptV2Proposal } from "./story-verify-receipt-v2.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";
import { VERIFY_RECEIPT_ATTR, type VerifyExpectation } from "./story-verify-receipt.ts";

const base: VerifyExpectation = {
  roomId: "room_t3", actorId: "plr_a", playerId: "plr_a", entry: "verify",
  clientTurnId: "turn-a", step: "t3", target: "npc_closed_ma",
  text: "17:25 刷我卡的是陈默，我想问他是不是借卡从侧门进去、进去做什么。",
};

function event(type: string, payload: Record<string, unknown>, seq: number, causedBy = "story.verify.v1:room_t3:0:1"): Envelope {
  return {
    v: 1, id: `evt_${seq}`, roomId: "room_t3", seq, ts: 1000 + seq,
    actorId: "plr_a", type, payload, causedBy,
  };
}

function memory(ownerId: string, seq: number): Envelope {
  return event("memory.written", {
    ownerId, content: "核对记忆", tags: ["story", "closed_stacks", "核对"],
    visibility: "private", salience: 100,
  }, seq);
}

function step(seq: number): Envelope {
  return event("attr.changed", {
    entityId: "plr_a", key: "story_step",
    from: "t3", to: "t4", clamped: false,
  }, seq);
}

function points(from: string, to: string, seq: number, entityId = "plr_a"): Envelope {
  return event("attr.changed", {
    entityId, key: T3_POINTS_ATTR, from, to, clamped: false,
  }, seq);
}

describe("t3 回执 v2 批次校验", () => {
  const partial = verifyReceiptV2Proposal(base, "partial", ["A"]).receipt;
  const complete = verifyReceiptV2Proposal(base, "complete", ["A", "B"]).receipt;
  const unchanged = verifyReceiptV2Proposal(base, "unchanged", []).receipt;

  it("partial 只允许空→一个单点，反馈与点一致", () => {
    expect(validateT3ReceiptBatch([points("", "A", 1)], base, partial)).toBeUndefined();
    expect(validateT3ReceiptBatch([points("", "A", 1)], base, partial, "")).toBeUndefined();
    expect(validateT3ReceiptBatch([points("", "A", 1)], base, partial, "A")).toMatch(/前序/);
    expect(validateT3ReceiptBatch([points("A", "B", 1)], base, partial)).toMatch(/partial/);
    expect(validateT3ReceiptBatch([points(null as never, "B", 1)], base, partial))
      .toMatch(/反馈/);
    expect(validateT3ReceiptBatch([points("", "A", 1), memory("plr_a", 2)], base, partial)).toMatch(/partial/);
  });

  it("complete 必须一次正确 step、必要时清点、本人+陈默各一条记忆", () => {
    const good = [step(1), points("A", "", 2), memory("plr_a", 3), memory(T3_TARGET_ID, 4)];
    expect(validateT3ReceiptBatch(good, base, complete)).toBeUndefined();
    expect(validateT3ReceiptBatch(good, base, complete, "A")).toBeUndefined();
    expect(validateT3ReceiptBatch([step(1), memory("plr_a", 2), memory(T3_TARGET_ID, 3)], base, complete, "A"))
      .toMatch(/清空/);
    expect(validateT3ReceiptBatch([step(1), points("A", "", 2), memory("plr_a", 3), memory(T3_TARGET_ID, 4)], base, complete, ""))
      .toMatch(/清点事件/);
    expect(validateT3ReceiptBatch([points("", "A", 1)], base, complete)).toMatch(/步骤/);
    expect(validateT3ReceiptBatch([step(1), points("", "", 2), memory("plr_a", 3), memory(T3_TARGET_ID, 4)], base, complete))
      .toMatch(/清空/);
    expect(validateT3ReceiptBatch([step(1), memory("plr_a", 2)], base, complete)).toMatch(/记忆/);
    expect(validateT3ReceiptBatch([step(1), memory(T3_TARGET_ID, 2)], base, complete)).toMatch(/记忆/);
    expect(validateT3ReceiptBatch([
      step(1),
      event("attr.changed", { entityId: "plr_a", key: "story_evidence", from: "", to: "ev_other", clamped: false }, 2),
      memory("plr_a", 3), memory(T3_TARGET_ID, 4),
    ], base, complete)).toMatch(/证据/);
  });

  it("拒绝错人、重复点、夹带无关属性/事件与 unchanged 额外写入", () => {
    expect(validateT3ReceiptBatch([
      step(1), points("A", "", 2), memory(T3_TARGET_ID, 3), memory(T3_TARGET_ID, 4),
    ], base, complete)).toMatch(/记忆/);
    expect(validateT3ReceiptBatch([
      step(1), points("A", "", 2), points("", "A", 3), memory("plr_a", 4), memory(T3_TARGET_ID, 5),
    ], base, complete)).toMatch(/清空/);
    expect(validateT3ReceiptBatch([
      step(1), event("attr.changed", { entityId: "plr_a", key: "story_t3_points", from: "A", to: "", clamped: false }, 2),
      event("attr.changed", { entityId: "plr_a", key: "money", from: 0, to: 1, clamped: false }, 3),
      memory("plr_a", 4), memory(T3_TARGET_ID, 5),
    ], base, complete)).toMatch(/无关/);
    expect(validateT3ReceiptBatch([memory("plr_a", 1)], base, unchanged)).toMatch(/保留/);
  });

  it("目标/步骤不符直接拒绝", () => {
    expect(validateT3ReceiptBatch([], { ...base, target: "npc_closed_lin" }, unchanged)).toMatch(/t3\/陈默/);
    expect(validateT3ReceiptBatch([], { ...base, step: "t4" }, unchanged)).toMatch(/t3\/陈默/);
  });

  it("回执 key 不参与批次校验，但事件里不能夹带另一张回执", () => {
    const other = event("attr.changed", {
      entityId: "plr_a", key: VERIFY_RECEIPT_ATTR, from: null, to: "{\"v\":2}", clamped: false,
    }, 2);
    expect(validateT3ReceiptBatch([step(1), other, memory("plr_a", 3), memory(T3_TARGET_ID, 4)], base, complete))
      .toMatch(/无关/);
  });
});
