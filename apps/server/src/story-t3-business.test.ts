import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Envelope, Proposal, WorldState } from "../../../packages/shared/src/contract/types.ts";
import { transitionCandidate, type CandidateAnswers } from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import {
  answers, boot, closeAndRemove, hit, miss, none, reverse, setupT3, snapshot, supportHit, T3_TASK,
  undecided, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_STEP, T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { VERIFY_RECEIPT_ATTR, verifyCauseId, type VerifyExpectation } from "./story-verify-receipt.ts";
import {
  buildT3Batch, buildT3Business, isT3ReceiptLast, T3BatchError, type BuildT3BusinessInput,
} from "./story-t3-batch.ts";
import { T3_POINTS_ATTR, readT3Points, type T3Points } from "./story-t3-points.ts";

let dataDir = "";
let f: Fx;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
});

async function bootAtT3(prefix: string): Promise<void> {
  dataDir = await mkdtemp(join(tmpdir(), prefix));
  f = await boot(dataDir);
  await setupT3(f);
}

async function loadSeq(): Promise<number> {
  return (f.deps.store as unknown as { load(roomId: string): Promise<number> }).load(f.roomId);
}

async function inputFor(
  prior: T3Points,
  transition: ReturnType<typeof transitionCandidate>,
  stateOverride?: WorldState,
): Promise<BuildT3BusinessInput> {
  const state = stateOverride ?? await snapshot(f);
  return {
    player: state.entities[f.actorId]!,
    state,
    task: T3_TASK,
    target: state.entities[T3_TARGET_ID]!,
    prior,
    transition,
  };
}

async function applyBusiness(proposals: readonly Proposal[], clientTurnId: string) {
  const seq = await loadSeq();
  const now = 1_800_100_000_000 + seq;
  const cause: Envelope = {
    v: 1, id: verifyCauseId(f.roomId, seq, now), roomId: f.roomId, seq: seq + 1, ts: now,
    actorId: f.actorId, type: "story.verify",
    payload: { step: T3_STEP, target: T3_TARGET_ID, clientTurnId },
  };
  const result = await f.deps.arbiter.apply(f.roomId, [...proposals], cause, { expectedSeq: seq });
  for (const event of result.events) f.deps.memory.ingest?.(event);
  return result;
}

function proposalKeys(proposals: readonly Proposal[] | undefined): string[] {
  return (proposals ?? []).flatMap((proposal) => {
    const args = proposal.args as { key?: unknown };
    return typeof args.key === "string" ? [args.key] : [];
  });
}

function explicitBatchFor(
  input: BuildT3BusinessInput,
  clientTurnId: string,
): { expectation: VerifyExpectation; batch: ReturnType<typeof buildT3Batch> } {
  const expectation: VerifyExpectation = {
    roomId: f.roomId, actorId: f.actorId, playerId: f.actorId, entry: "verify",
    clientTurnId, step: T3_STEP, target: T3_TARGET_ID, text: "17:25 刷我卡的是陈默，我想问清他借卡进侧门的过程。",
  };
  const seq = 0;
  const cause = verifyCauseId(f.roomId, seq, 1_800_100_000_001);
  const batch = buildT3Batch({
    expectation, player: input.player, state: input.state, task: input.task,
    target: input.target, prior: input.prior, transition: input.transition, cause,
  });
  return { expectation, batch };
}

function partialAnswers(point: "A" | "B"): CandidateAnswers {
  return point === "A" ? answers(hit, miss, none, supportHit) : answers(miss, hit, none, supportHit);
}

describe("G4-C2a t3 共用纯业务提案", () => {
  it.each([["A", "B"], ["B", "A"]] as const)(
    "%s→%s：partial 只写一个点，complete 复用 proposeAccepted 并清点，自动不含显式回执",
    async (first, second) => {
      await bootAtT3(`g4-c2a-order-${first}-`);
      const baselineEvents = (await f.deps.store.events(f.roomId, 0)).length;
      const partialTransition = transitionCandidate("", partialAnswers(first));
      const partialInput = await inputFor("", partialTransition);
      const partial = buildT3Business(partialInput);
      expect(partial.result).toBe("partial");
      expect(partial.added).toEqual([first]);
      expect(proposalKeys(partial.proposals)).toEqual([T3_POINTS_ATTR]);
      expect(partial.proposals).toContainEqual(expect.objectContaining({
        op: "attr.set", args: expect.objectContaining({ entityId: f.actorId, key: T3_POINTS_ATTR, value: first }),
      }));
      expect(proposalKeys(partial.proposals)).not.toContain(VERIFY_RECEIPT_ATTR);
      const explicitPartial = explicitBatchFor(partialInput, `biz-partial-${first}`);
      expect(partial.proposals).toEqual(explicitPartial.batch.proposals.slice(0, -1));
      expect(isT3ReceiptLast(explicitPartial.batch)).toBe(true);
      expect((await applyBusiness(partial.proposals, `biz-partial-${first}`)).ok).toBe(true);
      expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe(first);

      const completeTransition = transitionCandidate(first, partialAnswers(second));
      expect(completeTransition.result).toBe("complete");
      const completeInput = await inputFor(first, completeTransition);
      const complete = buildT3Business(completeInput);
      expect(complete.result).toBe("complete");
      expect(complete.added).toEqual([second]);
      expect(proposalKeys(complete.proposals)).toEqual(expect.arrayContaining([
        T3_POINTS_ATTR, "story_step", "story_evidence", "story_known_evidence", "story_testimony",
      ]));
      expect(proposalKeys(complete.proposals)).not.toContain(VERIFY_RECEIPT_ATTR);
      expect(complete.proposals).toContainEqual(expect.objectContaining({
        op: "attr.set", args: expect.objectContaining({ entityId: f.actorId, key: T3_POINTS_ATTR, value: "" }),
      }));
      expect(complete.proposals.some((proposal) => proposal.op === "memory.write"
        && (proposal.args as { ownerId?: string }).ownerId === f.actorId)).toBe(true);
      expect(complete.proposals.some((proposal) => proposal.op === "memory.write"
        && (proposal.args as { ownerId?: string }).ownerId === T3_TARGET_ID)).toBe(true);
      const explicitComplete = explicitBatchFor(completeInput, `biz-complete-${second}`);
      expect(complete.proposals).toEqual(explicitComplete.batch.proposals.slice(0, -1));
      expect(isT3ReceiptLast(explicitComplete.batch)).toBe(true);
      expect((await applyBusiness(complete.proposals, `biz-complete-${second}`)).ok).toBe(true);
      const state = await snapshot(f);
      expect(state.entities[f.actorId]!.attrs.story_step).toBe("t4");
      expect(state.entities[T3_TARGET_ID]!.attrs.story_testimony).toContain(T3_TASK.testimony!.id);
      expect(state.entities[T3_TARGET_ID]!.attrs.story_known_evidence).toContain("ev_card_record");
      const all = await f.deps.store.events(f.roomId, 0);
      expect(all.slice(baselineEvents).some((event) => (event.payload as { key?: string }).key === VERIFY_RECEIPT_ATTR)).toBe(false);
    },
  );

  it("双点 complete：不写空点清理，不伪造显式回执；无新增三态零业务提案", async () => {
    await bootAtT3("g4-c2a-double-");
    const doubleTransition = transitionCandidate("", answers(hit, hit, none, supportHit));
    expect(doubleTransition.result).toBe("complete");
    expect(doubleTransition.added).toEqual(["A", "B"]);
    const doubleInput = await inputFor("", doubleTransition);
    const doubleBatch = buildT3Business(doubleInput);
    expect(doubleBatch.added).toEqual(["A", "B"]);
    expect(proposalKeys(doubleBatch.proposals)).not.toContain(T3_POINTS_ATTR);
    expect(proposalKeys(doubleBatch.proposals)).not.toContain(VERIFY_RECEIPT_ATTR);
    expect(doubleBatch.proposals).toContainEqual(expect.objectContaining({
      op: "memory.write", args: expect.objectContaining({ ownerId: T3_TARGET_ID, visibility: "private" }),
    }));
    const autoLabelled = buildT3Business(doubleInput, { by: "story.auto" });
    expect(autoLabelled.proposals.every((proposal) => proposal.by === "story.auto")).toBe(true);
    expect(autoLabelled.proposals.some((proposal) => proposal.by === "story.verify")).toBe(false);
    expect(autoLabelled.proposals.some((proposal) => {
      const args = proposal.args as { key?: string };
      return args.key === VERIFY_RECEIPT_ATTR;
    })).toBe(false);
    expect((await applyBusiness(doubleBatch.proposals, "biz-double")).ok).toBe(true);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t4");
    expect((await snapshot(f)).entities[T3_TARGET_ID]!.attrs.story_testimony).toContain(T3_TASK.testimony!.id);

    await bootAtT3("g4-c2a-nonew-");
    const partial = buildT3Business(await inputFor("", transitionCandidate("", partialAnswers("A"))));
    expect((await applyBusiness(partial.proposals, "biz-nonew-partial")).ok).toBe(true);
    for (const [name, transition] of [
      ["unchanged", transitionCandidate("A", answers(hit, miss, none, supportHit))],
      ["clarify", transitionCandidate("A", answers(undecided, miss, none, supportHit))],
      ["conflict", transitionCandidate("A", answers(hit, miss, reverse, supportHit))],
    ] as const) {
      const business = buildT3Business(await inputFor("A", transition));
      expect(business.result, name).toBe(name);
      expect(business.added, name).toEqual([]);
      expect(business.proposals, name).toEqual([]);
      expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR], name).toBe("A");
    }
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t3");
    expect((await snapshot(f)).entities[T3_TARGET_ID]!.attrs.story_testimony ?? "").toBe("");
  });

  it("越权/过期状态拒绝，普通 dialogue.speak 不能写受限点，显式批次仍带最后回执", async () => {
    await bootAtT3("g4-c2a-reject-");
    const baseState = await snapshot(f);
    const basePlayer = baseState.entities[f.actorId]!;
    const baseTarget = baseState.entities[T3_TARGET_ID]!;
    const transition = transitionCandidate("", partialAnswers("A"));
    const base = await inputFor("", transition, baseState);
    const business = buildT3Business(base);
    expect(proposalKeys(business.proposals)).toEqual([T3_POINTS_ATTR]);

    const expectReject = (label: string, mutate: (input: BuildT3BusinessInput) => BuildT3BusinessInput) => {
      expect(() => buildT3Business(mutate(base)), label).toThrow(T3BatchError);
    };
    expectReject("不在状态中的玩家", (input) => ({
      ...input, player: { ...basePlayer, id: "plr_other" },
    }));
    expectReject("非 active 玩家", (input) => {
      const state = structuredClone(baseState);
      state.entities[f.actorId] = { ...state.entities[f.actorId]!, status: "dormant" };
      return { ...input, player: state.entities[f.actorId]!, state };
    });
    expectReject("不在房间成员中的玩家", (input) => {
      const state = structuredClone(baseState);
      state.room.members = state.room.members.filter((member) => member.actorId !== f.actorId);
      return { ...input, player: state.entities[f.actorId]!, state };
    });
    expectReject("不在场的陈默", (input) => {
      const state = structuredClone(baseState);
      state.room.scene.presentIds = state.room.scene.presentIds.filter((id) => id !== T3_TARGET_ID);
      return { ...input, player: state.entities[f.actorId]!, target: state.entities[T3_TARGET_ID]!, state };
    });
    expectReject("错误步骤", (input) => {
      const state = structuredClone(baseState);
      state.entities[f.actorId]!.attrs.story_step = "t2";
      return { ...input, player: state.entities[f.actorId]!, state };
    });
    expectReject("错误任务", (input) => ({
      ...input, task: { ...T3_TASK, id: "t1" } as typeof T3_TASK,
    }));
    expectReject("错误目标", (input) => ({
      ...input, target: baseState.entities["npc_closed_lin"]!,
    }));
    expectReject("prior 与真实进度不一致", (input) => ({
      ...input, prior: "B",
    }));

    const seq = await loadSeq();
    const cause: Envelope = {
      v: 1, id: `evt_conv_biz-illegal`, roomId: f.roomId, seq: seq + 1, ts: 1_800_100_000_009,
      actorId: f.actorId, type: "dialogue.speak", payload: {},
    };
    const illegal = await f.deps.arbiter.apply(f.roomId, [...business.proposals], cause, { expectedSeq: seq });
    expect(illegal.ok).toBe(false);
    expect(JSON.stringify(illegal.rejected)).toContain("E_FORBIDDEN");
    expect(readT3Points((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR])).toEqual({ ok: true, points: "" });

    const explicit = explicitBatchFor(base, "biz-explicit");
    expect(explicit.batch.proposals.slice(0, -1)).toEqual(business.proposals);
    expect(isT3ReceiptLast(explicit.batch)).toBe(true);
    expect(JSON.stringify(explicit.batch.proposals)).toContain(VERIFY_RECEIPT_ATTR);
    expect(explicit.batch.receipt.r).toBe("partial");
    expect(proposalKeys(business.proposals)).not.toContain(VERIFY_RECEIPT_ATTR);
  });
});
