/**
 * G3.2a 回执单元的纯函数边界：键/指纹稳定性、≤512 严格编码、EventLog 可信批次形状。
 * 集成路径由 closed-stacks-g3.2a.test.ts 走真实 createApp/FileStore/Arbiter。
 */
import { describe, expect, it } from "vitest";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import {
  VERIFY_RECEIPT_ATTR, decodeVerifyReceipt, encodeVerifyReceipt, inspectVerifyReceipt,
  verifyCauseId, verifyKeyOf, verifyReceiptProposal, type VerifyExpectation,
} from "./story-verify-receipt.ts";

const base: VerifyExpectation = {
  roomId: "room_a",
  actorId: "plr_a",
  playerId: "plr_a",
  entry: "verify",
  clientTurnId: "turn-1",
  step: "t1",
  target: "npc_closed_lin",
  text: "我看到了工作证，她今晚值班吗？",
};

function envelope(cause: string, type: string, payload: Record<string, unknown>, seq = 1): Envelope {
  return {
    v: 1, id: `evt_${seq}`, roomId: base.roomId, seq, ts: 1000 + seq,
    actorId: base.actorId, type, payload, causedBy: cause,
  };
}

function acceptedBatch(expectation = base) {
  const built = verifyReceiptProposal(expectation, { accepted: true });
  const cause = verifyCauseId(expectation.roomId, 0);
  return {
    built,
    events: [
      envelope(cause, "attr.changed", {
        entityId: expectation.playerId, key: "story_step", from: "t1", to: "t2", clamped: false,
      }, 1),
      envelope(cause, "memory.written", {
        ownerId: expectation.playerId, content: "记忆", tags: ["story", "closed_stacks", "核对"],
        visibility: "private",
      }, 2),
      envelope(cause, "memory.written", {
        ownerId: "npc_closed_lin", content: "对方记忆", tags: ["story", "closed_stacks", "核对"],
        visibility: "private", about: [expectation.playerId],
      }, 3),
      envelope(cause, "attr.changed", {
        entityId: expectation.playerId, key: VERIFY_RECEIPT_ATTR, from: null, to: built.value, clamped: false,
      }, 4),
    ],
  };
}

describe("verifyKeyOf", () => {
  it("键/作用域/指纹都是固定长度 SHA256，且同请求稳定", () => {
    const one = verifyKeyOf(base);
    const again = verifyKeyOf({ ...base });
    expect(one).toEqual(again);
    for (const value of [one.digest, one.fingerprint, one.scope]) {
      expect(value).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("房间、角色、clientTurnId 分区；同 ID 改文本键不变但指纹变", () => {
    const one = verifyKeyOf(base);
    expect(verifyKeyOf({ ...base, roomId: "room_b" }).digest).not.toBe(one.digest);
    expect(verifyKeyOf({ ...base, actorId: "plr_b", playerId: "plr_b" }).digest).not.toBe(one.digest);
    expect(verifyKeyOf({ ...base, clientTurnId: "turn-2" }).digest).not.toBe(one.digest);

    const changedText = verifyKeyOf({ ...base, text: `${base.text}改` });
    expect(changedText.digest).toBe(one.digest);
    expect(changedText.fingerprint).not.toBe(one.fingerprint);

    const changedTarget = verifyKeyOf({ ...base, target: "npc_b" });
    expect(changedTarget.digest).toBe(one.digest);
    expect(changedTarget.fingerprint).not.toBe(one.fingerprint);

    const changedStep = verifyKeyOf({ ...base, step: "t2" });
    expect(changedStep.digest).toBe(one.digest);
    expect(changedStep.fingerprint).not.toBe(one.fingerprint);
  });

  it("target 缺省按 null 编码，不做大小写/标点/内部空格归一", () => {
    const omitted = verifyKeyOf({ ...base, target: undefined });
    expect(omitted.fingerprint).not.toBe(verifyKeyOf(base).fingerprint);
    expect(verifyKeyOf({ ...base, text: "A B" }).fingerprint)
      .not.toBe(verifyKeyOf({ ...base, text: "a b" }).fingerprint);
    expect(verifyKeyOf({ ...base, text: "A  B" }).fingerprint)
      .not.toBe(verifyKeyOf({ ...base, text: "A B" }).fingerprint);
  });
});

describe("回执编码", () => {
  const valid = {
    v: 1 as const,
    k: "a".repeat(64),
    s: "b".repeat(64),
    fp: "c".repeat(64),
    step: "t1",
    r: "accepted" as const,
  };

  it("≤512 字符且可往返", () => {
    const raw = encodeVerifyReceipt(valid);
    expect(raw.length).toBeLessThanOrEqual(512);
    expect(decodeVerifyReceipt(raw)).toEqual({ ok: true, receipt: valid });
  });

  it("拒绝未知版本、额外键、accepted 带反馈码、rejected 缺反馈码、超长", () => {
    expect(decodeVerifyReceipt(JSON.stringify({ ...valid, v: 2 })).ok).toBe(false);
    expect(decodeVerifyReceipt(JSON.stringify({ ...valid, extra: true })).ok).toBe(false);
    expect(decodeVerifyReceipt(JSON.stringify({ ...valid, fb: "rejected" })).ok).toBe(false);
    expect(decodeVerifyReceipt(JSON.stringify({
      ...valid, r: "rejected", step: "t1",
    })).ok).toBe(false);
    expect(decodeVerifyReceipt(JSON.stringify({ ...valid, step: "x".repeat(600) })).ok).toBe(false);
    expect(decodeVerifyReceipt(JSON.stringify(valid)).ok).toBe(true);
  });
});

describe("inspectVerifyReceipt", () => {
  it("命中同键 accepted 批次且 step/memory/回执形状一致 → 重放", () => {
    const { events } = acceptedBatch();
    expect(inspectVerifyReceipt(events, undefined, base)).toEqual({
      kind: "replay", accepted: true,
    });
  });

  it("只有 accepted 回执、没有真实 step/memory → fail closed", () => {
    const { built, events } = acceptedBatch();
    const onlyReceipt = events.filter((entry) => entry.payload && (entry.payload as { key?: string }).key === VERIFY_RECEIPT_ATTR);
    const noMemory = events.filter((entry) => entry.type !== "memory.written");
    expect(inspectVerifyReceipt(onlyReceipt, undefined, base).kind).toBe("conflict");
    expect(inspectVerifyReceipt(noMemory, undefined, base).kind).toBe("conflict");
    expect(built.value).toContain('"r":"accepted"');
  });

  it("拒绝回执只允许单条；多一条 step 写入即矛盾", () => {
    const built = verifyReceiptProposal(base, { accepted: false, feedback: "incomplete" });
    const cause = verifyCauseId(base.roomId, 0);
    const receipt = envelope(cause, "attr.changed", {
      entityId: base.playerId, key: VERIFY_RECEIPT_ATTR, from: null, to: built.value, clamped: false,
    }, 1);
    expect(inspectVerifyReceipt([receipt], undefined, base)).toEqual({
      kind: "replay", accepted: false, feedback: "incomplete",
    });
    const extra = envelope(cause, "attr.changed", {
      entityId: base.playerId, key: "story_step", from: "t1", to: "t2", clamped: false,
    }, 2);
    expect(inspectVerifyReceipt([receipt, extra], undefined, base).kind).toBe("conflict");
  });

  it("同 ID 改文本 → 指纹不一致 conflict，零重放", () => {
    const { events } = acceptedBatch();
    expect(inspectVerifyReceipt(events, undefined, { ...base, text: "完全换一句" }).kind).toBe("conflict");
  });

  it("旧 verify_<room>_<id> cause 不猜成功", () => {
    const legacy = envelope(`verify_${base.roomId}_${base.clientTurnId}`, "attr.changed", {
      entityId: base.playerId, key: "story_step", from: "t1", to: "t2", clamped: false,
    });
    expect(inspectVerifyReceipt([legacy], undefined, base).kind).toBe("conflict");
  });

  it("事件缺失但属性里有同键回执 → fail closed；坏值含键摘要也 fail closed", () => {
    const { built } = acceptedBatch();
    expect(inspectVerifyReceipt([], built.value, base).kind).toBe("conflict");
    expect(inspectVerifyReceipt([], `{"garbage":"${verifyKeyOf(base).digest}"}`, base).kind).toBe("conflict");
  });

  it("非核对 cause 的伪造回执、重复回执、回执不在批次末尾都 fail closed", () => {
    const { built } = acceptedBatch();
    const forgedCause = "turn_other";
    const forged = envelope(forgedCause, "attr.changed", {
      entityId: base.playerId, key: VERIFY_RECEIPT_ATTR, from: null, to: built.value, clamped: false,
    });
    expect(inspectVerifyReceipt([forged], undefined, base).kind).toBe("conflict");

    const cause = verifyCauseId(base.roomId, 0);
    const first = envelope(cause, "attr.changed", {
      entityId: base.playerId, key: VERIFY_RECEIPT_ATTR, from: null, to: built.value, clamped: false,
    }, 1);
    const second = envelope(cause, "attr.changed", {
      entityId: base.playerId, key: VERIFY_RECEIPT_ATTR, from: null, to: built.value, clamped: false,
    }, 2);
    expect(inspectVerifyReceipt([first, second], undefined, base).kind).toBe("conflict");

    const { events } = acceptedBatch();
    // 追加到同一批次，避免重新生成带时间戳的 cause 跨毫秒后变成另一批。
    const after = envelope(events[0]!.causedBy!, "attr.changed", {
      entityId: base.playerId, key: "story_step", from: "t1", to: "t2", clamped: false,
    }, 5);
    expect(inspectVerifyReceipt([...events, after], undefined, base).kind).toBe("conflict");
  });

  it("回执 cause 必须精确匹配房间、规范前序号与时间字段", () => {
    const built = verifyReceiptProposal(base, { accepted: false, feedback: "rejected" });
    const receipt = (cause: string, seq = 2) => envelope(cause, "attr.changed", {
      entityId: base.playerId, key: VERIFY_RECEIPT_ATTR, from: null, to: built.value, clamped: false,
    }, seq);
    expect(inspectVerifyReceipt([receipt("story.verify.v1:NOT-A-BATCH")], built.value, base).kind)
      .toBe("conflict");
    expect(inspectVerifyReceipt([receipt("story.verify.v1:room_b:917:1234")], built.value, base).kind)
      .toBe("conflict");
    expect(inspectVerifyReceipt([receipt(`story.verify.v1:${base.roomId}:917:1234`)], built.value, base).kind)
      .toBe("conflict");
  });

  it("批次必须连续、同房同发起者，且回执唯一末条", () => {
    const { events } = acceptedBatch();
    const cause = events[0]!.causedBy!;
    const receipt = events.at(-1)!;
    const step = events[0]!;
    const playerMemory = events[1]!;
    const targetMemory = events[2]!;

    const interleaved = [
      { ...step, seq: 1 },
      envelope("turn_other", "attr.changed", {
        entityId: base.playerId, key: "story_route", from: null, to: "x", clamped: false,
      }, 2),
      { ...playerMemory, seq: 3 },
      { ...targetMemory, seq: 4 },
      { ...receipt, seq: 5 },
    ];
    expect(inspectVerifyReceipt(interleaved, undefined, base).kind).toBe("conflict");

    const wrongActor = events.map((entry) =>
      entry === playerMemory ? { ...entry, actorId: "plr_other" } : entry);
    expect(inspectVerifyReceipt(wrongActor, undefined, base).kind).toBe("conflict");

    const wrongRoom = events.map((entry) =>
      entry === targetMemory ? { ...entry, roomId: "room_b" } : entry);
    expect(inspectVerifyReceipt(wrongRoom, undefined, base).kind).toBe("conflict");

    const gap = [
      { ...step, seq: 1 },
      { ...playerMemory, seq: 2 },
      { ...targetMemory, seq: 4 },
      { ...receipt, seq: 5 },
    ];
    expect(inspectVerifyReceipt(gap, undefined, base).kind).toBe("conflict");
    expect(inspectVerifyReceipt(events, undefined, { ...base, clientTurnId: "turn-1" }).kind)
      .toBe("replay");
    void cause;
  });

  it("accepted 批次必须有真实 step/本人记忆，拒绝无关同批写入", () => {
    const { events } = acceptedBatch();
    const receipt = events.at(-1)!;
    const step = events[0]!;
    const playerMemory = events[1]!;
    const targetMemory = events[2]!;
    const withoutPlayerMemory = [
      { ...step, seq: 1 }, { ...targetMemory, seq: 2 }, { ...receipt, seq: 3 },
    ];
    expect(inspectVerifyReceipt(withoutPlayerMemory, undefined, base).kind).toBe("conflict");

    const withoutTargetMemory = [
      { ...step, seq: 1 }, { ...playerMemory, seq: 2 }, { ...receipt, seq: 3 },
    ];
    expect(inspectVerifyReceipt(withoutTargetMemory, undefined, base).kind).toBe("conflict");

    const badTags = events.map((entry) => entry === playerMemory
      ? { ...entry, payload: { ...(entry.payload as Record<string, unknown>), tags: ["other"] } }
      : entry);
    expect(inspectVerifyReceipt(badTags, undefined, base).kind).toBe("conflict");

    const badOwner = events.map((entry) => entry === playerMemory
      ? { ...entry, payload: { ...(entry.payload as Record<string, unknown>), ownerId: "npc_x" } }
      : entry);
    expect(inspectVerifyReceipt(badOwner, undefined, base).kind).toBe("conflict");

    const unrelatedAttr = {
      ...envelope(events[0]!.causedBy!, "attr.changed", {
        entityId: base.playerId, key: "story_route", from: null, to: "x", clamped: false,
      }, 4),
    };
    const withUnrelated = [...events.slice(0, -1), unrelatedAttr, { ...receipt, seq: 5 }];
    expect(inspectVerifyReceipt(withUnrelated, undefined, base).kind).toBe("conflict");
  });

  it("早期 t1 的 step from 为 null/空串时仍可重放，后续步骤不允许", () => {
    const { events } = acceptedBatch();
    const nullFrom = events.map((entry, index) => index === 0
      ? { ...entry, payload: { ...(entry.payload as Record<string, unknown>), from: null } }
      : entry);
    expect(inspectVerifyReceipt(nullFrom, undefined, base).kind).toBe("replay");

    const emptyFrom = events.map((entry, index) => index === 0
      ? { ...entry, payload: { ...(entry.payload as Record<string, unknown>), from: "" } }
      : entry);
    expect(inspectVerifyReceipt(emptyFrom, undefined, base).kind).toBe("replay");

    const t2 = { ...base, step: "t2" };
    const built = verifyReceiptProposal(t2, { accepted: true });
    const cause = verifyCauseId(t2.roomId, 0);
    const step = envelope(cause, "attr.changed", {
      entityId: t2.playerId, key: "story_step", from: null, to: "t3", clamped: false,
    }, 1);
    expect(inspectVerifyReceipt([step, envelope(cause, "memory.written", {
      ownerId: t2.playerId, tags: ["story", "closed_stacks", "核对"], visibility: "private",
    }, 2), envelope(cause, "attr.changed", {
      entityId: t2.playerId, key: VERIFY_RECEIPT_ATTR, from: null, to: built.value, clamped: false,
    }, 3)], undefined, t2).kind).toBe("conflict");
  });
});
