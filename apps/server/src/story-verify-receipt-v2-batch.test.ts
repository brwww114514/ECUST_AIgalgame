import { describe, expect, it } from "vitest";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { validateT3ReceiptBatch } from "./story-verify-receipt-v2-batch.ts";
import { T3_TARGET_ID, verifyReceiptV2Proposal } from "./story-verify-receipt-v2.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";
import type { T3PriorState } from "./story-t3-prior.ts";
import { VERIFY_RECEIPT_ATTR, type VerifyExpectation } from "./story-verify-receipt.ts";

const base: VerifyExpectation = {
  roomId: "room_t3", actorId: "plr_a", playerId: "plr_a", entry: "verify",
  clientTurnId: "turn-a", step: "t3", target: "npc_closed_ma",
  text: "17:25 刷我卡的是陈默，我想问他是不是借卡从侧门进去、进去做什么。",
};
const task = closedTasks.find((entry) => entry.id === "t3")!;

function prior(overrides: Partial<T3PriorState> = {}): T3PriorState {
  return {
    step: "t3", points: "", pointsFrom: "",
    playerEvidence: undefined, targetKnownEvidence: undefined, targetTestimony: undefined,
    ...overrides,
  };
}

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

function attr(entityId: string, key: string, from: unknown, to: unknown, seq: number): Envelope {
  return event("attr.changed", { entityId, key, from, to, clamped: false }, seq);
}

function step(seq: number, from = "t3", to = "t4"): Envelope {
  return attr("plr_a", "story_step", from, to, seq);
}

function points(from: string | null, to: string, seq: number, entityId = "plr_a"): Envelope {
  return attr(entityId, T3_POINTS_ATTR, from, to, seq);
}

function evidence(seq: number, playerFrom: string | null = null, playerTo = task.yield.join(",")): Envelope[] {
  return [
    attr("plr_a", "story_evidence", playerFrom, playerTo, seq),
    attr(T3_TARGET_ID, "story_known_evidence", null, task.requires.join(","), seq + 1),
    attr(T3_TARGET_ID, "story_testimony", null, task.testimony!.id, seq + 2),
  ];
}

function completeEvents(options: { priorPoints?: "A" | ""; playerFrom?: string | null; playerTo?: string } = {}): Envelope[] {
  const priorPoints = options.priorPoints ?? "";
  const list: Envelope[] = [step(1)];
  if (priorPoints !== "") list.push(points(priorPoints, "", 2));
  list.push(...evidence(10, options.playerFrom ?? null, options.playerTo));
  list.push(memory("plr_a", 20), memory(T3_TARGET_ID, 21));
  return list;
}

describe("t3 回执 v2 批次校验", () => {
  const partial = verifyReceiptV2Proposal(base, "partial", ["A"]).receipt;
  const complete = verifyReceiptV2Proposal(base, "complete", ["A", "B"]).receipt;
  const unchanged = verifyReceiptV2Proposal(base, "unchanged", []).receipt;

  it("partial 只允许空→一个单点，反馈与点一致", () => {
    expect(validateT3ReceiptBatch([points("", "A", 1)], base, partial, prior())).toBeUndefined();
    expect(validateT3ReceiptBatch([points("", "A", 1)], base, partial, prior({ points: "A", pointsFrom: "A" })))
      .toMatch(/前序/);
    expect(validateT3ReceiptBatch([points("A", "B", 1)], base, partial, prior()))
      .toMatch(/partial|单点|from/);
    expect(validateT3ReceiptBatch([points(null, "B", 1)], base, partial, prior()))
      .toMatch(/partial|单点|from/);
    expect(validateT3ReceiptBatch([points("", "A", 1), memory("plr_a", 2)], base, partial, prior()))
      .toMatch(/partial/);
  });

  it("complete 必须一次正确 step、按前序清点、三类证据合并、本人+陈默各一条记忆", () => {
    expect(validateT3ReceiptBatch(completeEvents(), base, complete, prior())).toBeUndefined();
    expect(validateT3ReceiptBatch(completeEvents({ priorPoints: "A" }), base, complete, prior({ points: "A", pointsFrom: "A" })))
      .toBeUndefined();
    expect(validateT3ReceiptBatch([step(1), ...evidence(10), memory("plr_a", 20), memory(T3_TARGET_ID, 21)],
      base, complete, prior({ points: "A", pointsFrom: "A" }))).toMatch(/清空/);
    expect(validateT3ReceiptBatch([step(1), points("", "", 2), ...evidence(10), memory("plr_a", 20), memory(T3_TARGET_ID, 21)],
      base, complete, prior())).toMatch(/清点/);
    expect(validateT3ReceiptBatch([points("", "A", 1)], base, complete, prior())).toMatch(/步骤/);
    expect(validateT3ReceiptBatch([step(1), ...evidence(10), memory("plr_a", 20)], base, complete, prior()))
      .toMatch(/记忆/);
  });

  it("complete 证据必须等于真实 from + 剧本 mergeIds，不允许多/少/夹带/伪造 from", () => {
    const baseEvents = completeEvents();
    const drop = completeEvents({ playerFrom: "ev_old", playerTo: "ev_old," + task.yield.join(",") })
      .map((entry) => ({ ...entry, payload: { ...(entry.payload as Record<string, unknown>) } }));
    (drop.find((entry) => (entry.payload as { key?: string }).key === "story_evidence")!.payload as { to: string }).to = task.yield.join(",");
    expect(validateT3ReceiptBatch(drop, base, complete, prior({ playerEvidence: "ev_old" }))).toMatch(/合并/);

    const extra = completeEvents();
    (extra.find((entry) => (entry.payload as { key?: string }).key === "story_evidence")!.payload as { to: string }).to += ",ev_extra";
    expect(validateT3ReceiptBatch(extra, base, complete, prior())).toMatch(/合并/);

    const forged = completeEvents();
    (forged.find((entry) => (entry.payload as { key?: string }).key === "story_evidence")!.payload as { from: unknown }).from = "ev_forged";
    expect(validateT3ReceiptBatch(forged, base, complete, prior({ playerEvidence: "" }))).toMatch(/from/);

    const duplicate = [...completeEvents(), attr("plr_a", "story_evidence", null, task.yield.join(","), 30)];
    expect(validateT3ReceiptBatch(duplicate, base, complete, prior())).toMatch(/重复/);
  });

  it("原值已足且合并不变时零条；多写一条也拒绝", () => {
    const noChange = prior({
      playerEvidence: task.yield.join(","),
      targetKnownEvidence: task.requires.join(","),
      targetTestimony: task.testimony!.id,
    });
    expect(validateT3ReceiptBatch([step(1), memory("plr_a", 2), memory(T3_TARGET_ID, 3)],
      base, complete, noChange)).toBeUndefined();
    expect(validateT3ReceiptBatch([step(1), attr("plr_a", "story_evidence", task.yield.join(","), task.yield.join(","), 2),
      memory("plr_a", 3), memory(T3_TARGET_ID, 4)], base, complete, noChange)).toMatch(/无变化|多写/);
  });

  it("旧值前缀保留在真实 to 中；from 必须匹配前缀", () => {
    const withOld = completeEvents({ playerFrom: "ev_old", playerTo: "ev_old," + task.yield.join(",") });
    expect(validateT3ReceiptBatch(withOld, base, complete, prior({ playerEvidence: "ev_old" }))).toBeUndefined();
    expect(validateT3ReceiptBatch(withOld, base, complete, prior())).toMatch(/from/);
  });

  it("拒绝错人、重复点、夹带无关属性/事件与 unchanged 额外写入", () => {
    expect(validateT3ReceiptBatch([
      step(1), ...evidence(10), memory(T3_TARGET_ID, 20), memory(T3_TARGET_ID, 21),
    ], base, complete, prior())).toMatch(/记忆/);
    expect(validateT3ReceiptBatch([
      step(1), points("", "A", 2), points("", "A", 3), ...evidence(10), memory("plr_a", 20), memory(T3_TARGET_ID, 21),
    ], base, complete, prior())).toMatch(/清点|重复/);
    expect(validateT3ReceiptBatch([
      step(1), attr("plr_a", "money", 0, 1, 2), ...evidence(10), memory("plr_a", 20), memory(T3_TARGET_ID, 21),
    ], base, complete, prior())).toMatch(/无关/);
    expect(validateT3ReceiptBatch([memory("plr_a", 1)], base, unchanged, prior())).toMatch(/保留/);
  });

  it("目标/步骤不符直接拒绝", () => {
    expect(validateT3ReceiptBatch([], { ...base, target: "npc_closed_lin" }, unchanged, prior())).toMatch(/t3\/陈默/);
    expect(validateT3ReceiptBatch([], { ...base, step: "t4" }, unchanged, prior())).toMatch(/t3\/陈默/);
    expect(validateT3ReceiptBatch([], base, unchanged, prior({ step: "t2" }))).toMatch(/步骤/);
  });

  it("回执 key 不参与批次校验，但事件里不能夹带另一张回执", () => {
    const other = attr("plr_a", VERIFY_RECEIPT_ATTR, null, "{\"v\":2}", 2);
    expect(validateT3ReceiptBatch([step(1), other, ...evidence(10), memory("plr_a", 20), memory(T3_TARGET_ID, 21)],
      base, complete, prior())).toMatch(/无关/);
  });
});
