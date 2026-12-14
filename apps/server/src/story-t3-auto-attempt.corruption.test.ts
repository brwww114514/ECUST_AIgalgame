import { describe, expect, it } from "vitest";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import {
  AUTO_ATTEMPT_ATTR, autoAttemptFinalCauseId, autoAttemptKeyOf,
  autoAttemptPlaceholderCauseId, committedAutoAttemptProposal,
  pendingAutoAttemptProposal, type AutoAttemptExpectation,
} from "./story-t3-auto-attempt.ts";
import { inspectAutoAttemptHistory } from "./story-t3-auto-attempt.lookup.ts";

const request = { mode: "addressed", target: "npc_target", content: "真实请求" };
const exp: AutoAttemptExpectation = {
  roomId: "room_a", actorId: "plr_a", playerId: "plr_a",
  clientTurnId: "turn-a", request,
};
const value = pendingAutoAttemptProposal(exp).value;
const placeholderCause = autoAttemptPlaceholderCauseId(exp);

function event(overrides: Partial<Envelope> & { seq: number }): Envelope {
  const { seq, ...rest } = overrides;
  return {
    v: 1, id: `evt_${seq}`, roomId: exp.roomId, seq, ts: 1,
    actorId: exp.playerId, type: "attr.changed",
    payload: { entityId: exp.playerId, key: AUTO_ATTEMPT_ATTR, from: null, to: value },
    causedBy: placeholderCause, ...rest,
  };
}

describe("G4-B1 尝试记录损坏/隔离", () => {
  it("本请求专属占位 cause 下 owner 错误 → conflict，不降级 none", () => {
    const wrongOwner = event({
      seq: 1, payload: { entityId: "npc_target", key: AUTO_ATTEMPT_ATTR, from: null, to: value },
    });
    expect(inspectAutoAttemptHistory([wrongOwner], exp)).toMatchObject({ kind: "conflict" });
  });

  it("本请求专属占位 cause 下事件类型错误 → conflict", () => {
    const wrongType = event({ seq: 1, type: "memory.written" });
    expect(inspectAutoAttemptHistory([wrongType], exp)).toMatchObject({ kind: "conflict" });
  });

  it("本键记录摘要出现在错误 cause → conflict；无关坏 pending 不锁全房", () => {
    const wrongCause = event({ seq: 1, causedBy: "evt_conv_other" });
    expect(inspectAutoAttemptHistory([wrongCause], exp)).toMatchObject({ kind: "conflict" });
    const unrelated = event({
      seq: 1, causedBy: "evt_auto_attempt_other",
      payload: { entityId: exp.playerId, key: AUTO_ATTEMPT_ATTR, from: null, to: "{" },
    });
    expect(inspectAutoAttemptHistory([unrelated], exp)).toEqual({ kind: "none" });
  });

  it("同 clientTurnId 跨玩家身份隔离，普通 evt_conv memory 不误判", () => {
    const otherPlayer: AutoAttemptExpectation = { ...exp, actorId: "plr_b", playerId: "plr_b" };
    expect(inspectAutoAttemptHistory([event({ seq: 1 })], otherPlayer)).toEqual({ kind: "none" });
    const normalChat: Envelope = {
      v: 1, id: "evt_conv_turn-a_mem", roomId: exp.roomId, seq: 1, ts: 1,
      actorId: exp.playerId, type: "memory.written", causedBy: "evt_conv_turn-a",
      payload: { ownerId: exp.playerId, content: request.content, tags: ["dialogue"], visibility: "private" },
    };
    expect(inspectAutoAttemptHistory([normalChat], exp)).toEqual({ kind: "none" });
    expect(autoAttemptKeyOf(otherPlayer).digest).not.toBe(autoAttemptKeyOf(exp).digest);
  });

  it("最终批次重复 seq 或 pending→final from/to 断裂 → conflict", () => {
    const finalCause = autoAttemptFinalCauseId(exp);
    const memoryEvent: Envelope = {
      v: 1, id: "evt_mem", roomId: exp.roomId, seq: 2, ts: 1,
      actorId: exp.playerId, type: "memory.written", causedBy: finalCause,
      payload: { ownerId: exp.playerId, content: request.content, tags: ["dialogue"] },
    };
    const committed = committedAutoAttemptProposal(exp).value;
    const duplicateSeq = event({
      seq: 2, type: "attr.changed", causedBy: finalCause,
      payload: { entityId: exp.playerId, key: AUTO_ATTEMPT_ATTR, from: value, to: committed },
    });
    expect(inspectAutoAttemptHistory([event({ seq: 1 }), memoryEvent, duplicateSeq], exp))
      .toMatchObject({ kind: "conflict" });

    const brokenFrom = event({
      seq: 3, type: "attr.changed", causedBy: finalCause,
      payload: { entityId: exp.playerId, key: AUTO_ATTEMPT_ATTR, from: "{}", to: committed },
    });
    expect(inspectAutoAttemptHistory([event({ seq: 1 }), memoryEvent, brokenFrom], exp))
      .toMatchObject({ kind: "conflict" });
  });
});
