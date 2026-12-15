/**
 * G3.2a 出站分页与真实会话/上游脱敏：隐藏事件仍推进 lastSeq；
 * 有回执后 /conversation SSE 与 NPC 模型 prompt 不含回执键/值/指纹，且不触发 Jev。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  NATURAL, boot, close, expectationOf, get, lastReceipt, post, receiptEvents, setJudge, setupT1, verify,
} from "./closed-stacks-g3.2a.fixture.ts";
import { VERIFY_RECEIPT_ATTR, verifyKeyOf } from "./story-verify-receipt.ts";

afterAll(() => { vi.restoreAllMocks(); });

const PAYLOAD = {
  step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "projection-1",
};

describe("G3.2a 隐藏事件分页", () => {
  it("limit=1 时被隐藏的拒绝回执仍推进 lastSeq，客户端不会卡住", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-page-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      setJudge(f, "reject");
      const rejected = await verify(f, PAYLOAD);
      expect(rejected.statusCode, rejected.body).toBe(200);
      expect(rejected.json().accepted).toBe(false);
      const receipt = (await receiptEvents(f))[0]!;
      const page = await get(f, `${f.path}/events?fromSeq=${receipt.seq}&limit=1`);
      expect(page.statusCode, page.body).toBe(200);
      const body = page.json() as { events: unknown[]; lastSeq: number };
      expect(body.events).toEqual([]);
      expect(body.lastSeq).toBe(receipt.seq);
    } finally {
      await close(f);
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("G3.2a 真实会话与上游脱敏", () => {
  it("/conversation SSE、NPC prompt 与重放都不带回执键/值/指纹，也不二次 Jev", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-conv-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      setJudge(f, "reject");
      const rejected = await verify(f, PAYLOAD);
      expect(rejected.statusCode, rejected.body).toBe(200);
      const receipt = await lastReceipt(f);
      const rawReceipt = ((await receiptEvents(f))[0]!.payload as { to?: string }).to ?? "";
      const key = verifyKeyOf(expectationOf(f, PAYLOAD));
      expect(receipt).toBeDefined();

      const beforeLlm = f.llmCalls.length;
      const beforeJev = f.calls;
      const conversation = await post(f, `${f.path}/conversation`, {
        actorId: f.actorId,
        clientTurnId: "conv-after-receipt",
        utterance: { mode: "addressed", target: "npc_closed_lin", content: "刚才的核对，你还记得吗？" },
      });
      expect(conversation.statusCode, conversation.body).toBe(200);
      expect(f.llmCalls.length).toBeGreaterThan(beforeLlm);
      const prompts = f.llmCalls.slice(beforeLlm).map((call) => call.prompt).join("\n\n");
      const outbound = `${conversation.body}\n${prompts}`;
      for (const marker of [VERIFY_RECEIPT_ATTR, rawReceipt, key.digest, key.fingerprint, "story.verify.v1:"]) {
        expect(outbound).not.toContain(marker);
      }
      expect(f.calls).toBe(beforeJev);

      const replay = await verify(f, PAYLOAD);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json().replay).toBe(true);
      expect(f.calls).toBe(beforeJev);
    } finally {
      await close(f);
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 90_000);
});
