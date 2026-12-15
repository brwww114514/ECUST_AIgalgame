import { describe, expect, it } from "vitest";
import type { Envelope, Proposal } from "../../../packages/shared/src/contract/types.ts";
import { closedEvidence, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { transitionCandidate, type CandidateAnswers } from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import {
  AUTO_ATTEMPT_ATTR, autoAttemptFinalCause, autoAttemptPlaceholderCause,
  committedAutoAttemptProposal, pendingAutoAttemptProposal, type AutoAttemptExpectation,
} from "./story-t3-auto-attempt.identity.ts";
import { inspectAutoAttemptHistory } from "./story-t3-auto-attempt.lookup.ts";
import {
  decodeAutoProgressRecord, dialogueMemoryText, progressAutoAttemptProposal,
  validateAutoProgressBatch,
} from "./story-t3-auto-progress.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";
import { T3_STEP, T3_TARGET_ID } from "./story-verify-receipt-v2.ts";

const T3_TASK = closedTasks.find((task) => task.id === T3_STEP)!;
const ROOM = "room_progress";
const PLAYER = "plr_progress";
const CONTENT = "你下午是不是去还书了？";
const PARTIAL_LINE = "我下午只是去还书。";
const COMPLETE_LINE = T3_TASK.testimony!.text;
const hit = { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } } as const;
const miss = { choice: "miss", probabilities: { hit: 0.1, miss: 0.9 } } as const;
const none = { choice: "none", probabilities: { none: 0.9, reverse: 0.05, deny: 0.05 } } as const;
const supportHit = { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } } as const;
const answers = (a: unknown, b: unknown, x: unknown, support: unknown): CandidateAnswers =>
  ({ A: a, B: b, X: x, support }) as CandidateAnswers;

const expectation = (): AutoAttemptExpectation => ({
  roomId: ROOM, actorId: PLAYER, playerId: PLAYER, clientTurnId: "auto-progress",
  request: { mode: "addressed", target: T3_TARGET_ID, content: CONTENT },
});

function event(seq: number, cause: string, type: string, payload: unknown, id = `${cause}-${seq}`): Envelope {
  return { v: 1, id, roomId: ROOM, seq, ts: seq, actorId: PLAYER, type, payload, causedBy: cause } as unknown as Envelope;
}

interface Prior {
  step?: string;
  points: "" | "A" | "B";
  evidence: string;
  known: string;
  testimony: string;
}

function baseEvents(prior: Prior): Envelope[] {
  const playerAttrs = {
    story_step: prior.step ?? T3_STEP,
    story_t3_points: prior.points,
    story_evidence: prior.evidence,
  };
  const targetAttrs = {
    story_known_evidence: prior.known,
    story_testimony: prior.testimony,
  };
  return [
    event(1, "seed-target", "entity.created", {
      entity: { id: T3_TARGET_ID, kind: "npc", name: "陈默", attrs: targetAttrs },
    }),
    event(2, "seed-player", "entity.created", {
      entity: { id: PLAYER, kind: "plr", name: "你", attrs: playerAttrs },
    }),
  ];
}

function pendingOf(exp: AutoAttemptExpectation): { event: Envelope; value: string } {
  const built = pendingAutoAttemptProposal(exp);
  const cause = autoAttemptPlaceholderCause(exp, 2);
  return {
    value: built.value,
    event: event(3, cause.id, "attr.changed", {
      entityId: PLAYER, key: AUTO_ATTEMPT_ATTR, from: null, to: built.value,
    }),
  };
}

function batchWithReceipt(
  exp: AutoAttemptExpectation,
  transition: { result: "partial" | "complete"; added: readonly ("A" | "B")[] },
  targetLine: string,
  business: Proposal[],
  receiptValue: string,
  prior: Prior,
  extra: Proposal[] = [],
): Envelope[] {
  const pending = pendingOf(exp);
  const finalCause = `evt_conv_${exp.clientTurnId}`;
  const events = baseEvents(prior);
  events.push(pending.event);
  let seq = 4;
  const add = (proposal: Proposal): void => {
    if (proposal.op === "attr.set") {
      const args = proposal.args as { entityId: string; key: string; value: unknown };
      events.push(event(seq, finalCause, "attr.changed", {
        entityId: args.entityId, key: args.key, from: null, to: args.value,
      }));
    } else if (proposal.op === "memory.write") {
      const args = proposal.args as {
        ownerId: string; content: string; tags?: string[]; visibility?: string; about?: string[];
      };
      events.push(event(seq, finalCause, "memory.written", {
        ownerId: args.ownerId, content: args.content, tags: args.tags ?? [],
        visibility: args.visibility ?? "private", about: args.about ?? [],
      }));
    } else {
      throw new Error(`unexpected op ${proposal.op}`);
    }
    seq += 1;
  };
  add({
    op: "memory.write",
    args: {
      ownerId: PLAYER, content: dialogueMemoryText(CONTENT), tags: ["dialogue", "addressed"],
      salience: 60, visibility: "public", about: [T3_TARGET_ID],
    },
  });
  add({
    op: "memory.write",
    args: {
      ownerId: T3_TARGET_ID, content: dialogueMemoryText(targetLine),
      tags: ["dialogue", "addressed"], salience: 60, visibility: "public", about: [PLAYER],
    },
  });
  for (const proposal of extra) add(proposal);
  for (const proposal of business) add(proposal);
  events.push(event(seq, finalCause, "attr.changed", {
    entityId: PLAYER, key: AUTO_ATTEMPT_ATTR, from: pending.value, to: receiptValue,
  }));
  void finalCause;
  return events;
}

function partialProposal(exp: AutoAttemptExpectation, prior: Prior, point: "A" | "B") {
  const raw = transitionCandidate(prior.points, answers(hit, miss, none, supportHit));
  expect(raw.result).toBe("partial");
  if (raw.result !== "partial") throw new Error("expected partial");
  const transition = { ...raw, result: "partial" as const };
  const proposal = progressAutoAttemptProposal(exp, transition, dialogueMemoryText(PARTIAL_LINE));
  const business: Proposal[] = [{
    op: "attr.set", args: { entityId: PLAYER, key: T3_POINTS_ATTR, value: point },
    by: "story.auto", reason: "t3 取得单点",
  }];
  return { transition, proposal, business };
}

function storyMemoryProposals(): Proposal[] {
  const evidenceNames = T3_TASK.requires.map((id) => closedEvidence.get(id)!.name).join("、");
  const playerContent = T3_TASK.reveal.slice(0, 480).trim();
  const targetContent = `对方向你出示了${evidenceNames}，并核对了案情。你承认：${COMPLETE_LINE}`.slice(0, 480).trim();
  return [
    {
      op: "memory.write",
      args: {
        ownerId: PLAYER, content: playerContent, tags: ["story", "closed_stacks", "核对"],
        salience: 100, visibility: "private", about: [T3_TARGET_ID],
      },
    },
    {
      op: "memory.write",
      args: {
        ownerId: T3_TARGET_ID, content: targetContent, tags: ["story", "closed_stacks", "核对"],
        salience: 100, visibility: "private", about: [PLAYER],
      },
    },
  ];
}

function completeProposal(exp: AutoAttemptExpectation, prior: Prior) {
  const raw = transitionCandidate(prior.points, answers(miss, hit, none, supportHit));
  expect(raw.result).toBe("complete");
  if (raw.result !== "complete") throw new Error("expected complete");
  const transition = { ...raw, result: "complete" as const };
  const proposal = progressAutoAttemptProposal(exp, transition, dialogueMemoryText(COMPLETE_LINE));
  const next = closedTasks[closedTasks.findIndex((task) => task.id === T3_STEP) + 1]!;
  const business: Proposal[] = [
    {
      op: "attr.set", args: { entityId: PLAYER, key: "story_step", value: next.id },
      by: "story.auto", reason: "推进",
    },
    {
      op: "attr.set", args: { entityId: PLAYER, key: "story_evidence", value: T3_TASK.yield.join(",") },
      by: "story.auto", reason: "证据",
    },
    {
      op: "attr.set",
      args: { entityId: T3_TARGET_ID, key: "story_known_evidence", value: T3_TASK.requires.join(",") },
      by: "story.auto", reason: "已见证据",
    },
    {
      op: "attr.set",
      args: { entityId: T3_TARGET_ID, key: "story_testimony", value: T3_TASK.testimony!.id },
      by: "story.auto", reason: "证词",
    },
    ...storyMemoryProposals(),
    {
      op: "attr.set", args: { entityId: PLAYER, key: T3_POINTS_ATTR, value: "" },
      by: "story.auto", reason: "清点",
    },
  ];
  return { transition, proposal, business };
}

function withRealFrom(events: Envelope[], prior: Prior, next: string): Envelope[] {
  const map: Record<string, string | null> = {
    story_evidence: prior.evidence,
    story_known_evidence: prior.known,
    story_testimony: prior.testimony,
    [T3_POINTS_ATTR]: prior.points,
    story_step: prior.step ?? T3_STEP,
  };
  return events.map((item) => {
    if (item.type !== "attr.changed") return item;
    const payload = item.payload as { key?: string; from?: unknown };
    if (!payload.key || !(payload.key in map) || payload.from !== null) return item;
    return { ...item, payload: { ...payload, from: map[payload.key] } };
  });
}

describe("G4-C2b 自动成功记录与批次历史", () => {
  it("v2 记录严格编码；partial/complete 真实批次可被历史识别；v1 旧记录不可充当自动得分", () => {
    const exp = expectation();
    const prior: Prior = { points: "", evidence: "", known: "", testimony: "" };
    const partial = partialProposal(exp, prior, "A");
    const events = withRealFrom(
      batchWithReceipt(exp, partial.transition, PARTIAL_LINE, partial.business, partial.proposal.value, prior),
      prior, "t4",
    );
    expect(decodeAutoProgressRecord(partial.proposal.value)).toMatchObject({
      ok: true, record: { v: 2, r: "partial", a: ["A"] },
    });
    expect(decodeAutoProgressRecord("{")).toEqual({ ok: false });
    expect(decodeAutoProgressRecord(JSON.stringify({ ...partial.proposal.record, extra: true }))).toEqual({ ok: false });
    const pending = events.find((item) => item.seq === 3)!;
    const committed = events.at(-1)!;
    expect(validateAutoProgressBatch(events, exp, pending, committed)).toEqual({
      ok: true, result: "partial", added: ["A"],
    });
    expect(inspectAutoAttemptHistory(events, exp)).toMatchObject({
      kind: "committed", auto: { result: "partial", added: ["A"] },
    });

    const completePrior: Prior = { points: "A", evidence: "", known: "", testimony: "" };
    const complete = completeProposal(exp, completePrior);
    const completeEvents = withRealFrom(
      batchWithReceipt(exp, complete.transition, COMPLETE_LINE, complete.business, complete.proposal.value, completePrior),
      completePrior, "t4",
    );
    expect(validateAutoProgressBatch(
      completeEvents, exp, completeEvents.find((item) => item.seq === 3)!,
      completeEvents.at(-1)!,
    )).toEqual({ ok: true, result: "complete", added: ["B"] });
    expect(inspectAutoAttemptHistory(completeEvents, exp)).toMatchObject({
      kind: "committed", auto: { result: "complete", added: ["B"] },
    });

    // 旧 v1 消费回执（无业务）仍兼容 B2；夹带自动点写入不得被当作成功推进。
    const oldPending = pendingOf(exp);
    const oldValue = committedAutoAttemptProposal(exp).value;
    const oldEvents = baseEvents(prior);
    oldEvents.push(oldPending.event);
    oldEvents.push(event(4, `evt_conv_${exp.clientTurnId}`, "attr.changed", {
      entityId: PLAYER, key: T3_POINTS_ATTR, from: null, to: "A",
    }));
    oldEvents.push(event(5, `evt_conv_${exp.clientTurnId}`, "memory.written", {
      ownerId: PLAYER, content: dialogueMemoryText(CONTENT), tags: ["dialogue", "addressed"],
    }));
    oldEvents.push(event(6, `evt_conv_${exp.clientTurnId}`, "attr.changed", {
      entityId: PLAYER, key: AUTO_ATTEMPT_ATTR, from: oldPending.value, to: oldValue,
    }));
    expect(inspectAutoAttemptHistory(oldEvents, exp).kind).toBe("conflict");
  });

  it("缺失陈默对话记忆、改目标记忆、错 from、非紧邻业务或旧点未清均 fail closed", () => {
    const exp = expectation();
    const prior: Prior = { points: "", evidence: "", known: "", testimony: "" };
    const partial = partialProposal(exp, prior, "A");
    const clean = withRealFrom(
      batchWithReceipt(exp, partial.transition, PARTIAL_LINE, partial.business, partial.proposal.value, prior),
      prior, "t4",
    );
    const pending = clean.find((item) => item.seq === 3)!;
    const committed = clean.at(-1)!;
    const withoutTarget = clean.filter((item) =>
      item.type !== "memory.written" || (item.payload as { ownerId?: string }).ownerId !== T3_TARGET_ID);
    expect(inspectAutoAttemptHistory(withoutTarget, exp).kind).toBe("conflict");
    const changedTarget = clean.map((item) => {
      if (item.type !== "memory.written") return item;
      const payload = item.payload as { ownerId?: string; content?: string };
      return payload.ownerId === T3_TARGET_ID
        ? { ...item, payload: { ...payload, content: "换了一句" } } : item;
    });
    expect(inspectAutoAttemptHistory(changedTarget, exp).kind).toBe("conflict");
    const wrongFrom = clean.map((item) => {
      if (item.type !== "attr.changed") return item;
      const payload = item.payload as { key?: string; from?: unknown };
      return payload.key === T3_POINTS_ATTR ? { ...item, payload: { ...payload, from: "B" } } : item;
    });
    expect(inspectAutoAttemptHistory(wrongFrom, exp).kind).toBe("conflict");
    const pointEvent = clean.find((item) => item.type === "attr.changed"
      && (item.payload as { key?: string }).key === T3_POINTS_ATTR)!;
    const swapped = clean.map((item) => {
      if (item === pointEvent) return { ...item, seq: committed.seq };
      if (item === committed) return { ...item, seq: pointEvent.seq };
      return item;
    });
    expect(validateAutoProgressBatch(
      swapped, exp, pending, swapped.find((item) => item.seq === pointEvent.seq)!,
    ).ok).toBe(false);
    const extraAfter = [...clean.slice(0, -1), {
      ...clean.find((item) => (item.payload as { key?: string }).key === T3_POINTS_ATTR)!,
      seq: 7,
    }];
    expect(validateAutoProgressBatch(extraAfter, exp, pending, extraAfter.at(-1)!).ok).toBe(false);
  });
});
