import { describe, expect, it } from "vitest";
import {
  classifyConversationError,
  classifyConversationOutcome,
  makeConversationRequest,
  selectRetryableConversationRequest,
  updateConversationOutcome,
  type ConversationRequestRecord,
  type SavedConversationRequest,
} from "./conversation-retry.ts";

function request(over: Partial<Parameters<typeof makeConversationRequest>[0]> = {}): ConversationRequestRecord {
  return makeConversationRequest({
    roomId: "r1",
    actorId: "a1",
    clientTurnId: "id-1",
    entry: "utterance",
    text: "你下午去了哪里？",
    input: "你下午去了哪里？",
    target: { id: "npc_a", name: "甲" },
    utterance: { mode: "addressed", target: "npc_a", content: "你下午去了哪里？" },
    auto: false,
    ...over,
  });
}

describe("V2 结局分类", () => {
  it("只有明确 retryable 的错误算可重试存储错误；其余错误是终态", () => {
    expect(classifyConversationError({ code: "E_STORE_FAULT", retryable: true }))
      .toEqual({ kind: "retryable", retryable: true });
    expect(classifyConversationError({ code: "E_STORE_FAULT", retryable: false }))
      .toEqual({ kind: "terminal", retryable: false });
    expect(classifyConversationError({ code: "E_PRECONDITION" }))
      .toEqual({ kind: "terminal", retryable: false });
    expect(classifyConversationError({ code: "E_CONTENT_BLOCKED", retryable: false }))
      .toEqual({ kind: "terminal", retryable: false });
  });

  it("未确认与成功各自独立，不能把终态当未确认重放", () => {
    expect(classifyConversationOutcome({ type: "unconfirmed" }))
      .toEqual({ kind: "unconfirmed", retryable: true });
    expect(classifyConversationOutcome({ type: "committed" }))
      .toEqual({ kind: "settled", retryable: false });
    expect(classifyConversationOutcome({
      type: "error",
      code: "E_TURN_BUSY",
      retryable: false,
    })).toEqual({ kind: "terminal", retryable: false });
  });
});

describe("原始 V2 请求记录", () => {
  it("保存当次真实 ID、房间/角色、入口、目标、mode/content/action、auto，并克隆对象", () => {
    const draft = { mode: "whisper", target: "npc_a", content: "小声说", action: "凑近" };
    const target = { id: "npc_a", name: "甲" };
    const rec = makeConversationRequest({
      roomId: "r1",
      actorId: "a1",
      clientTurnId: "real-id-9",
      entry: "utterance",
      text: "小声说",
      input: "对甲说：小声说",
      target,
      utterance: draft,
      auto: false,
    });
    draft.content = "改掉了";
    target.name = "改掉了";
    expect(rec).toEqual({
      roomId: "r1",
      actorId: "a1",
      clientTurnId: "real-id-9",
      entry: "utterance",
      text: "小声说",
      input: "对甲说：小声说",
      target: { id: "npc_a", name: "甲" },
      utterance: { mode: "whisper", target: "npc_a", content: "小声说", action: "凑近" },
      auto: false,
    });
  });

  it("auto 入口强制 auto=true，保留空文本/无目标", () => {
    const rec = makeConversationRequest({
      roomId: "r1",
      actorId: "a1",
      clientTurnId: "auto-1",
      entry: "auto",
      text: "",
      input: "",
      target: null,
      auto: true,
    });
    expect(rec.entry).toBe("auto");
    expect(rec.auto).toBe(true);
    expect(rec.target).toBeNull();
    expect(rec.clientTurnId).toBe("auto-1");
  });
});

describe("V2 重试选择：优先原始可重试请求", () => {
  it("明确 retryable 与未确认都可选中同一原始记录（同 ID、同 payload 字段）", () => {
    const original = request({ clientTurnId: "real-id-9", auto: true, entry: "auto", target: null, utterance: undefined });
    let saved: SavedConversationRequest = { request: original, status: "pending" };
    saved = updateConversationOutcome(saved, original, classifyConversationError({ code: "E_STORE_FAULT", retryable: true }))!;
    expect(saved.status).toBe("retryable");
    const picked = selectRetryableConversationRequest(saved, { roomId: "r1", actorId: "a1" });
    expect(picked).toBe(original);
    expect(picked).toMatchObject({
      clientTurnId: "real-id-9", roomId: "r1", actorId: "a1", entry: "auto", auto: true,
    });

    const unconfirmed = updateConversationOutcome(saved, original, classifyConversationOutcome({ type: "unconfirmed" }))!;
    expect(selectRetryableConversationRequest(unconfirmed, { roomId: "r1", actorId: "a1" })).toBe(original);
  });

  it("终态/已提交/等待中一律不可重放；切房或换角色也失效", () => {
    const original = request();
    for (const outcome of [
      classifyConversationError({ code: "E_CONTENT_BLOCKED", retryable: false }),
      classifyConversationError({ code: "E_STORE_FAULT", retryable: false }),
      { kind: "settled" as const, retryable: false },
    ]) {
      const saved = updateConversationOutcome({ request: original, status: "pending" }, original, outcome);
      expect(selectRetryableConversationRequest(saved, { roomId: "r1", actorId: "a1" })).toBeNull();
    }
    expect(selectRetryableConversationRequest({ request: original, status: "pending" }, { roomId: "r1", actorId: "a1" })).toBeNull();
    const retryable = updateConversationOutcome(
      { request: original, status: "pending" },
      original,
      classifyConversationError({ code: "E_STORE_FAULT", retryable: true }),
    );
    expect(selectRetryableConversationRequest(retryable, { roomId: "r2", actorId: "a1" })).toBeNull();
    expect(selectRetryableConversationRequest(retryable, { roomId: "r1", actorId: "a2" })).toBeNull();
    expect(selectRetryableConversationRequest(null, { roomId: "r1", actorId: "a1" })).toBeNull();
  });

  it("迟到旧请求的回调不能覆盖新请求的重试状态", () => {
    const oldReq = request({ clientTurnId: "old" });
    const newReq = request({ clientTurnId: "new" });
    const saved: SavedConversationRequest = { request: newReq, status: "pending" };
    expect(updateConversationOutcome(
      saved,
      oldReq,
      classifyConversationError({ code: "E_STORE_FAULT", retryable: true }),
    )).toBe(saved);
    const updated = updateConversationOutcome(
      saved,
      newReq,
      classifyConversationError({ code: "E_STORE_FAULT", retryable: true }),
    );
    expect(updated?.status).toBe("retryable");
    expect(updated?.request.clientTurnId).toBe("new");
    // 房间切换/清空后迟到回调不能重建
    expect(updateConversationOutcome(null, newReq, classifyConversationOutcome({ type: "unconfirmed" })))
      .toBeNull();
  });
});
