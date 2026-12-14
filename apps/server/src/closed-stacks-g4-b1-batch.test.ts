import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Proposal } from "../../../packages/shared/src/contract/types.ts";
import type { UtteranceModeDef } from "../../../packages/shared/src/index.ts";
import { boot, closeAndRemove, type Fx } from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { fitMemoryContent, memoryProposals } from "../../../packages/engine/src/v2/conversation.helpers.ts";
import {
  AutoAttemptRecorder, autoAttemptFinalCause, committedAutoAttemptProposal,
  pendingAutoAttemptProposal, type AutoAttemptAdmission, type AutoAttemptExpectation,
  type AutoAttemptPrepareInput,
} from "./story-t3-auto-attempt.ts";

const CONTENT = "你下午是不是去还书了？";
const TARGET = T3_TARGET_ID;
let dataDir = "";
let f: Fx;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
});

function request() {
  return { mode: "addressed", target: TARGET, content: CONTENT };
}

function expectation(id: string): AutoAttemptExpectation {
  return {
    roomId: f.roomId, actorId: f.actorId, playerId: f.actorId,
    clientTurnId: id, request: request(),
  };
}

function admission(): AutoAttemptAdmission {
  return {
    audited: true, hardPreconditionPassed: true, directTargetId: TARGET,
    delivery: {
      speaker: f.actorId, to: TARGET, mode: "addressed", target: TARGET,
      channels: ["content"], content: CONTENT,
    },
  };
}

function memory(ownerId = f.actorId, content = CONTENT): Proposal {
  return {
    op: "memory.write",
    args: { ownerId, content, tags: ["dialogue"], visibility: "private", salience: 3 },
    by: "dialogue.speak", reason: "test",
  };
}

async function pending(id: string) {
  const expectedSeq = await (f.deps.store as unknown as { load(roomId: string): Promise<number> }).load(f.roomId);
  const input: AutoAttemptPrepareInput = {
    roomId: f.roomId, actorId: f.actorId, playerId: f.actorId,
    clientTurnId: id, request: request(), admission: admission(), expectedSeq,
  };
  const outcome = await new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter }).prepare(input);
  if (outcome.kind !== "permit") throw new Error(`expected permit, got ${outcome.kind}`);
  return outcome;
}

async function applyFinal(e: AutoAttemptExpectation, priorSeq: number, proposals: Proposal[]) {
  const result = await f.deps.arbiter.apply(
    f.roomId, proposals, autoAttemptFinalCause(e, priorSeq), { expectedSeq: priorSeq },
  );
  expect(result.ok).toBe(true);
}

describe("G4-B1 最终回执完整批次证明", () => {
  it("缺玩家记忆、无关记忆、错内容、回执不在最后、夹带 pending、跨批缺口均拒绝", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b1-batch-"));
    f = await boot(dataDir);
    const recorder = new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter });

    const noMemory = await pending("batch-no-memory");
    await applyFinal(noMemory.expectation, noMemory.seq, [committedAutoAttemptProposal(noMemory.expectation).proposal]);
    expect(await recorder.inspect(noMemory.expectation)).toMatchObject({ kind: "conflict" });

    const unrelated = await pending("batch-unrelated");
    await applyFinal(unrelated.expectation, unrelated.seq, [
      memory(TARGET, CONTENT), committedAutoAttemptProposal(unrelated.expectation).proposal,
    ]);
    expect(await recorder.inspect(unrelated.expectation)).toMatchObject({ kind: "conflict" });

    const wrongContent = await pending("batch-wrong-content");
    await applyFinal(wrongContent.expectation, wrongContent.seq, [
      memory(f.actorId, "别的正文"), committedAutoAttemptProposal(wrongContent.expectation).proposal,
    ]);
    expect(await recorder.inspect(wrongContent.expectation)).toMatchObject({ kind: "conflict" });

    const notLast = await pending("batch-not-last");
    await applyFinal(notLast.expectation, notLast.seq, [
      committedAutoAttemptProposal(notLast.expectation).proposal, memory(),
    ]);
    expect(await recorder.inspect(notLast.expectation)).toMatchObject({ kind: "conflict" });

    const extraPending = await pending("batch-extra-pending");
    await applyFinal(extraPending.expectation, extraPending.seq, [
      pendingAutoAttemptProposal(extraPending.expectation).proposal,
      committedAutoAttemptProposal(extraPending.expectation).proposal,
    ]);
    expect(await recorder.inspect(extraPending.expectation)).toMatchObject({ kind: "conflict" });

    const gap = await pending("batch-gap");
    const gapCause = { ...autoAttemptFinalCause(gap.expectation, gap.seq), id: "evt_conv_gap" };
    await f.deps.arbiter.apply(
      f.roomId,
      [{ op: "attr.set", args: { entityId: f.actorId, key: "stamina", value: 50 }, by: "story.auto", reason: "gap" }],
      gapCause, { expectedSeq: gap.seq },
    );
    await applyFinal(gap.expectation, gap.seq + 1, [
      memory(), committedAutoAttemptProposal(gap.expectation).proposal,
    ]);
    expect(await recorder.inspect(gap.expectation)).toMatchObject({ kind: "conflict" });
  });

  it("action 语义与真实 memoryProposals 的拼接/截断一致", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b1-action-"));
    f = await boot(dataDir);
    const recorder = new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter });
    const action = "压低声音";
    const req = { ...request(), action };
    const e: AutoAttemptExpectation = { ...expectation("batch-action"), request: req };
    const expectedSeq = await (f.deps.store as unknown as { load(roomId: string): Promise<number> }).load(f.roomId);
    const input: AutoAttemptPrepareInput = {
      roomId: f.roomId, actorId: f.actorId, playerId: f.actorId,
      clientTurnId: e.clientTurnId, request: req,
      admission: {
        audited: true, hardPreconditionPassed: true, directTargetId: TARGET,
        delivery: {
          speaker: f.actorId, to: TARGET, mode: "addressed", target: TARGET,
          channels: ["content", "action"], content: CONTENT, action,
        },
      },
      expectedSeq,
    };
    const permit = await recorder.prepare(input);
    if (permit.kind !== "permit") throw new Error("expected permit");
    const expectedMemory = fitMemoryContent(`${CONTENT} (${action})`);
    const modes = (f.deps.conversation!.host as unknown as {
      deps: { modes: Map<string, UtteranceModeDef> };
    }).deps.modes;
    const [playerMemory] = memoryProposals(
      { id: "utt_action", speaker: f.actorId, mode: "addressed", target: TARGET, content: CONTENT, action },
      f.roomId,
      modes,
    );
    expect(playerMemory?.args.content).toBe(expectedMemory);
    await applyFinal(e, permit.seq, [playerMemory!, committedAutoAttemptProposal(e).proposal]);
    expect(await recorder.inspect(e)).toMatchObject({ kind: "committed" });
  });
});
