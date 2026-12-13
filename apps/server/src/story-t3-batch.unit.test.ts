import { describe, expect, it } from "vitest";
import {
  VERIFY_RECEIPT_ATTR, decodeVerifyReceipt, verifyKeyOf, verifyReceiptProposal,
  type VerifyExpectation,
} from "./story-verify-receipt.ts";
import {
  decodeVerifyReceiptV2, verifyReceiptV2Proposal,
} from "./story-verify-receipt-v2.ts";
import { readT3Points, T3_POINTS_ATTR, writeT3PointsProposal } from "./story-t3-points.ts";

const base: VerifyExpectation = {
  roomId: "room_t3",
  actorId: "plr_a",
  playerId: "plr_a",
  entry: "verify",
  clientTurnId: "turn-t3",
  step: "t3",
  target: "npc_closed_ma",
  text: "17:25 刷我卡的是陈默，我想问他是不是借卡从侧门进去、进去做什么。",
};

describe("t3 回执 v2 编解码", () => {
  it("旧 v1 固定向量不变（键/作用域/指纹）", () => {
    expect(verifyKeyOf(base)).toEqual({
      digest: "d941fe50c7ae8ecc4859f86cd467bbd636d127fae3f8c02d0f43b0f637dcfab7",
      fingerprint: "45e4758257f37d5047a11b85ccd38098caab20ee23077223c4e5980ecc106918",
      scope: "85955fd71eee2cc93fa5bb81de6ed0e750777f71fc14e9538c3ddee4943cf47e",
    });
  });

  it("partial 只由新增单点派生反馈；键与 v1 完全一致", () => {
    const built = verifyReceiptV2Proposal(base, "partial", ["A"]);
    expect(built.receipt).toMatchObject({ v: 2, step: "t3", r: "partial", fb: "partial_a" });
    expect(built.receipt.k).toBe(verifyKeyOf(base).digest);
    expect(built.receipt.s).toBe(verifyKeyOf(base).scope);
    expect(built.receipt.fp).toBe(verifyKeyOf(base).fingerprint);
    expect(built.value.length).toBeLessThanOrEqual(512);
    expect(built.value).not.toContain(base.text);
    expect(decodeVerifyReceiptV2(built.value)).toEqual({ ok: true, receipt: built.receipt });
    expect(built.proposal.args).toMatchObject({ entityId: "plr_a", key: VERIFY_RECEIPT_ATTR });
  });

  it("v1 固定读写不变；v1/v2 共用同一键但 payload 版本隔离", () => {
    const v1 = verifyReceiptProposal(base, { accepted: true });
    const decoded1 = decodeVerifyReceipt(v1.value);
    expect(decoded1.ok).toBe(true);
    if (!decoded1.ok) return;
    expect(decoded1.receipt.v).toBe(1);
    expect(decoded1.receipt.step).toBe("t3");
    expect(verifyKeyOf(base).digest).toBe(v1.key.digest);

    const v2 = verifyReceiptV2Proposal(base, "complete", ["A", "B"]);
    expect(v2.receipt.v).toBe(2);
    expect(v2.receipt.k).toBe(v1.key.digest);
    expect(decodeVerifyReceipt(v2.value).ok).toBe(false);
    expect(decodeVerifyReceiptV2(v1.value).ok).toBe(false);
  });

  it("拒绝非 t3/非陈默、无新增单点的 complete、双点 partial", () => {
    expect(() => verifyReceiptV2Proposal({ ...base, step: "t4" }, "partial", ["A"])).toThrow(/t3/);
    expect(() => verifyReceiptV2Proposal({ ...base, target: "npc_closed_lin" }, "partial", ["A"])).toThrow(/陈默/);
    expect(() => verifyReceiptV2Proposal(base, "partial", ["A", "B"])).toThrow(/partial/);
    expect(() => verifyReceiptV2Proposal(base, "complete", [])).toThrow(/complete/);
  });

  it("严格拒绝多余字段、结果反馈不一致与超长", () => {
    const built = verifyReceiptV2Proposal(base, "unchanged", []);
    const extra = JSON.stringify({ ...built.receipt, text: "原话" });
    expect(decodeVerifyReceiptV2(extra).ok).toBe(false);
    const badFeedback = JSON.stringify({ ...built.receipt, fb: "partial_a" });
    expect(decodeVerifyReceiptV2(badFeedback).ok).toBe(false);
    expect(decodeVerifyReceiptV2(JSON.stringify({ ...built.receipt, raw: "A" })).ok).toBe(false);
    expect(decodeVerifyReceiptV2("x".repeat(513)).ok).toBe(false);
  });
});

describe("t3 私有进度读取", () => {
  it("只接受缺省/空/A/B；其他值 E_PRECONDITION，不兜底", () => {
    expect(readT3Points(undefined)).toEqual({ ok: true, points: "" });
    expect(readT3Points("")).toEqual({ ok: true, points: "" });
    expect(readT3Points("A")).toEqual({ ok: true, points: "A" });
    expect(readT3Points("B")).toEqual({ ok: true, points: "B" });
    expect(readT3Points("AB")).toMatchObject({ ok: false, code: "E_PRECONDITION" });
    expect(readT3Points("a")).toMatchObject({ ok: false, code: "E_PRECONDITION" });
    expect(writeT3PointsProposal("plr_a", "A", "点")).toMatchObject({
      op: "attr.set", args: { entityId: "plr_a", key: T3_POINTS_ATTR, value: "A" },
    });
  });
});
