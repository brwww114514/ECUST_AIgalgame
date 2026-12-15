import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  boot, closeAndRemove, get, post, setupT3, verify, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import type { AutoStoryPort, AutoStoryPrepareInput } from "../../../packages/engine/src/v2/auto-story.ts";
import {
  AUTO_ATTEMPT_ATTR, AutoAttemptRecorder, autoAttemptKeyOf, autoAttemptPlaceholderCause,
  pendingAutoAttemptProposal, type AutoAttemptAdmission, type AutoAttemptExpectation,
  type AutoAttemptPrepareInput,
} from "./story-t3-auto-attempt.ts";
import { projectProposalsForPlayer } from "./outbound-secrets.ts";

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

function admission(req = request()): AutoAttemptAdmission {
  return {
    audited: true, hardPreconditionPassed: true, directTargetId: req.target,
    delivery: {
      speaker: f.actorId, to: req.target, mode: "addressed", target: req.target,
      channels: ["content", "action"], content: req.content,
    },
  };
}

async function prepare(id: string) {
  const expectedSeq = await (f.deps.store as unknown as { load(roomId: string): Promise<number> }).load(f.roomId);
  const input: AutoAttemptPrepareInput = {
    roomId: f.roomId, actorId: f.actorId, playerId: f.actorId,
    clientTurnId: id, request: request(), admission: admission(), expectedSeq,
  };
  return new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter }).prepare(input);
}

describe("G4-B1 自动判定私有出口隔离（真实 createApp/FileStore）", () => {
  it("真实 app 两种 HTTP 入口捕获玩家→陈默的 A-R1 投递，不提前写占位", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b1-capture-"));
    f = await boot(dataDir);
    await setupT3(f);
    const host = f.deps.conversation!.host as unknown as {
      deps: { autoStory?: AutoStoryPort };
    };
    const captured: AutoStoryPrepareInput[] = [];
    host.deps.autoStory = {
      prepare: async (input) => { captured.push(input); return { kind: "skip" }; },
      finalize: async () => ({ kind: "none" }),
    };
    const canonical = await post(f, `${f.path}/conversation`, {
      actorId: f.actorId, clientTurnId: "capture-canonical",
      utterance: { id: "utt_capture", mode: "addressed", target: TARGET, content: CONTENT },
    });
    expect(canonical.statusCode, canonical.body).toBe(200);
    const alias = await post(f, `${f.path}/conversation/turns`, {
      actorId: f.actorId, clientTurnId: "capture-alias", targetNpcId: TARGET, input: CONTENT,
    });
    expect(alias.statusCode, alias.body).toBe(200);
    expect(captured).toHaveLength(2);
    let expectedSeq = await (f.deps.store as unknown as { load(roomId: string): Promise<number> }).load(f.roomId);
    for (const [index, input] of captured.entries()) {
      expect(input.utterance).toMatchObject({
        speaker: f.actorId, mode: "addressed", target: TARGET, content: CONTENT,
      });
      const direct = input.deliveries.find((delivery) =>
        delivery.speaker === f.actorId
        && delivery.to === TARGET
        && delivery.target === TARGET
        && delivery.channels.includes("content"));
      expect(direct).toBeTruthy();
      expect(direct!.content).toBe(CONTENT);
      expect(direct!.channels).toContain("action");
      expect(direct!.channels.includes("notice")).toBe(false);
      expect(direct!.action).toBeUndefined();
      const recorder = new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter });
      const outcome = await recorder.prepare({
        roomId: f.roomId, actorId: f.actorId, playerId: f.actorId,
        clientTurnId: `capture-record-${index}`, request: request(),
        admission: {
          audited: true, hardPreconditionPassed: true, directTargetId: TARGET,
          delivery: direct!,
        },
        expectedSeq,
      });
      expect(outcome).toMatchObject({ kind: "permit" });
      expectedSeq += 1;
    }
  });

  it("公共出口/模型输入不泄漏私有键值，显式 verify 与聊天仍正常", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b1-http-"));
    f = await boot(dataDir);
    await setupT3(f);
    const permit = await prepare("http-private");
    if (permit.kind !== "permit") throw new Error("expected permit");
    const key = autoAttemptKeyOf(permit.expectation);
    const raw = pendingAutoAttemptProposal(permit.expectation).value;
    const state = await get(f, `${f.path}/state`);
    expect(state.statusCode).toBe(200);
    for (const secret of [AUTO_ATTEMPT_ATTR, key.digest, key.fingerprint, raw]) {
      expect(state.body).not.toContain(secret);
    }
    const log = await get(f, `${f.path}/events?fromSeq=0&limit=500`);
    expect(log.statusCode).toBe(200);
    for (const secret of [
      AUTO_ATTEMPT_ATTR, key.digest, key.fingerprint, raw,
      autoAttemptPlaceholderCause(permit.expectation, permit.seq).id,
    ]) {
      expect(log.body).not.toContain(secret);
    }
    for (let from = 0; from <= permit.seq; from += 1) {
      const page = await get(f, `${f.path}/events?fromSeq=${from}&limit=1`);
      expect(page.statusCode, page.body).toBe(200);
      expect(page.body).not.toContain(AUTO_ATTEMPT_ATTR);
      expect(page.body).not.toContain(key.digest);
    }
    const before = f.llmCalls.length;
    const chat = await post(f, `${f.path}/conversation`, {
      actorId: f.actorId, clientTurnId: "http-chat",
      utterance: { id: "utt_http", mode: "addressed", target: TARGET, content: CONTENT },
    });
    expect(chat.statusCode, chat.body).toBe(200);
    const prompts = f.llmCalls.slice(before).join("\n");
    for (const secret of [AUTO_ATTEMPT_ATTR, key.digest, key.fingerprint, raw]) {
      expect(prompts).not.toContain(secret);
    }
    const alias = await post(f, `${f.path}/conversation/turns`, {
      actorId: f.actorId, clientTurnId: "http-alias", targetNpcId: TARGET, input: CONTENT,
    });
    expect(alias.statusCode, alias.body).toBe(200);

    // 与 /story/verify 的 t1 同 clientTurnId，显式回执仍按自己的命名空间重放。
    const replay = await verify(f, {
      step: "t1", target: "npc_closed_lin",
      text: "工作证上写着周文英，她今晚是在这里值班吗？", clientTurnId: "t1",
    });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json().replay).toBe(true);

    const projectionRaw = pendingAutoAttemptProposal(expectation("projection")).value;
    const projected = projectProposalsForPlayer([
      { op: "attr.set", args: { entityId: f.actorId, key: AUTO_ATTEMPT_ATTR, value: projectionRaw }, by: "story.auto", reason: "test" },
    ]);
    expect(projected).toEqual([]);
  });
});
