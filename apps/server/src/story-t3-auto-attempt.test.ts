import { describe, expect, it } from "vitest";
import {
  autoAttemptKeyOf,
  autoAttemptRecord,
  decodeAutoAttemptRecord,
  encodeAutoAttemptRecord,
  normalizeAliasAutoAttempt,
  normalizeAutoAttemptBody,
  normalizeCanonicalAutoAttempt,
  type AutoAttemptExpectation,
} from "./story-t3-auto-attempt.ts";

const TARGET = "npc_closed_chen";
const content = "你下午是不是去还书了？";
const request = { mode: "addressed", target: TARGET, content };

function expectation(overrides: Partial<AutoAttemptExpectation> = {}): AutoAttemptExpectation {
  return {
    roomId: "room_a", actorId: "plr_a", playerId: "plr_a",
    clientTurnId: "turn-1", request, ...overrides,
  };
}

describe("自动判定请求归一", () => {
  it("规范入口与 #85 别名入口得到同一语义请求，忽略 utterance.id", () => {
    const canonical = normalizeAutoAttemptBody({
      utterance: { id: "utt_random", mode: "addressed", target: TARGET, content, action: "压低声音" },
    });
    const alias = normalizeAliasAutoAttempt({ targetNpcId: TARGET, input: content });
    expect(canonical).toEqual({
      ok: true, request: { mode: "addressed", target: TARGET, content, action: "压低声音" },
    });
    expect(alias).toEqual({ ok: true, request: { mode: "addressed", target: TARGET, content } });
    expect(normalizeAutoAttemptBody({
      utterance: { id: "utt_other", mode: "addressed", target: TARGET, content },
    })).toEqual(normalizeAutoAttemptBody({ targetNpcId: TARGET, input: content }));
    expect(normalizeAutoAttemptBody({
      utterance: { id: "utt_other", mode: "addressed", target: TARGET, content },
    })).toEqual({ ok: true, request });
  });

  it("广播别名与规范入口的同一目标请求不等价", () => {
    expect(normalizeAliasAutoAttempt({ input: content }))
      .toEqual({ ok: true, request: { mode: "broadcast", content } });
  });

  it("拒绝 @all、多目标和空输入", () => {
    expect(normalizeCanonicalAutoAttempt({ mode: "addressed", target: "all", content }).ok).toBe(false);
    expect(normalizeCanonicalAutoAttempt({ mode: "addressed", target: [TARGET], content }).ok).toBe(false);
    expect(normalizeCanonicalAutoAttempt({ mode: "addressed", target: [TARGET, "npc_b"], content }).ok).toBe(false);
    expect(normalizeAliasAutoAttempt({ input: "" }).ok).toBe(false);
  });
});

describe("自动判定身份/指纹", () => {
  it("键按房间、认证玩家、clientTurnId 分区", () => {
    const base = autoAttemptKeyOf(expectation());
    expect(autoAttemptKeyOf(expectation()).digest).toBe(base.digest);
    expect(autoAttemptKeyOf(expectation({ roomId: "room_b" })).digest).not.toBe(base.digest);
    expect(autoAttemptKeyOf(expectation({ actorId: "plr_b" })).digest).not.toBe(base.digest);
    expect(autoAttemptKeyOf(expectation({ clientTurnId: "turn-2" })).digest).not.toBe(base.digest);
    expect(base.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(base.scope).toMatch(/^[a-f0-9]{64}$/);
  });

  it("同键改原文/目标/方式会改指纹", () => {
    const base = autoAttemptKeyOf(expectation());
    expect(autoAttemptKeyOf(expectation({ request: { ...request, content: "换一句话" } })).fingerprint).not.toBe(base.fingerprint);
    expect(autoAttemptKeyOf(expectation({ request: { ...request, target: "npc_b" } })).fingerprint).not.toBe(base.fingerprint);
    expect(autoAttemptKeyOf(expectation({ request: { ...request, mode: "broadcast" } })).fingerprint).not.toBe(base.fingerprint);
  });
});

describe("自动判定记录编解码", () => {
  it("pending/committed 往返且不包含请求原文", () => {
    for (const status of ["p", "c"] as const) {
      const record = autoAttemptRecord(expectation(), status);
      const raw = encodeAutoAttemptRecord(record);
      expect(raw).not.toContain(content);
      expect(raw).not.toContain(TARGET);
      expect(decodeAutoAttemptRecord(raw)).toEqual({ ok: true, record });
    }
  });

  it("拒绝损坏、越界和多余字段", () => {
    expect(decodeAutoAttemptRecord("{")).toEqual({ ok: false });
    expect(decodeAutoAttemptRecord("x".repeat(513))).toEqual({ ok: false });
    const record = autoAttemptRecord(expectation(), "p");
    expect(decodeAutoAttemptRecord(JSON.stringify({ ...record, extra: true }))).toEqual({ ok: false });
    expect(decodeAutoAttemptRecord(JSON.stringify({ ...record, k: "not-a-digest" }))).toEqual({ ok: false });
  });
});
