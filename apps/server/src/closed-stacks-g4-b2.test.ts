import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  answers, boot, closeAndRemove, events, get, hit, miss, none, post, setupT3, supportHit, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { AutoAttemptRecorder, decodeAutoAttemptRecord, type AutoAttemptExpectation } from "./story-t3-auto-attempt.ts";
import { AUTO_ATTEMPT_ATTR } from "./story-t3-auto-attempt.identity.ts";

const CONTENT = "你下午是不是去还书了？";
let dataDir = "";
let f: Fx;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
});

function installReply(): void {
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const messages = (req as { messages?: Array<{ role: string; content: string }> }).messages ?? [];
    f.llmCalls.push(messages.map((message) => `${message.role}:\n${message.content}`).join("\n\n"));
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    const silent = actor !== T3_TARGET_ID;
    const utterance = silent ? undefined : {
      mode: "addressed", speaker: actor, target: "林晓", content: "我下午只是去还书。",
    };
    const raw = JSON.stringify({ kind: silent ? "silent" : "speak", ...(utterance ? { utterance } : {}) });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
}

function installJudge(): { calls: () => number; states: () => readonly Record<string, unknown>[] } {
  let calls = 0;
  const states: Record<string, unknown>[] = [];
  f.deps.storyJudge = {
    decide: async (state: Record<string, unknown>) => {
      calls += 1;
      states.push(structuredClone(state));
      return { answers: answers(hit, miss, none, supportHit) };
    },
  };
  return { calls: () => calls, states: () => states };
}

async function chat(content: string, clientTurnId: string) {
  return post(f, `${f.path}/conversation`, {
    actorId: f.actorId, clientTurnId,
    utterance: { id: `utt_${clientTurnId}`, mode: "addressed", target: T3_TARGET_ID, content },
  });
}

function expectation(clientTurnId: string): AutoAttemptExpectation {
  return {
    roomId: f.roomId, actorId: f.actorId, playerId: f.actorId,
    clientTurnId, request: { mode: "addressed", target: T3_TARGET_ID, content: CONTENT },
  };
}

describe("G4-B2 自动判定消费接线（真实 createApp/HTTP/FileStore/Arbiter）", () => {
  it("真实聊天进入一次判定，最终批次含真实对话与最后回执，重放零调用零写入", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-basic-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();
    const before = (await events(f)).length;
    const res = await chat(CONTENT, "b2-first");
    expect(res.statusCode, res.body).toBe(200);
    expect(judge.calls()).toBe(1);
    const all = await events(f);
    expect(all.length).toBeGreaterThan(before);
    const recorder = new AutoAttemptRecorder({ store: f.deps.store, arbiter: f.deps.arbiter });
    expect(await recorder.inspect(expectation("b2-first"))).toMatchObject({ kind: "committed" });
    const auto = all.filter((event) => event.type === "attr.changed"
      && (event.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR);
    expect(auto).toHaveLength(2);
    expect(decodeAutoAttemptRecord((auto[0]!.payload as { to: string }).to)).toMatchObject({ ok: true, record: { st: "p" } });
    expect(decodeAutoAttemptRecord((auto[1]!.payload as { to: string }).to)).toMatchObject({ ok: true, record: { st: "c" } });
    const batch = all.filter((event) => event.causedBy === "evt_conv_b2-first" && event.actorId === f.actorId);
    expect(batch.at(-1)!.seq).toBe(auto[1]!.seq);
    expect(batch.at(-1)!.causedBy).toBe("evt_conv_b2-first");

    // 第二问确实拿到上一轮真实对话；提示词里没有私有记录。
    const second = await chat("那你进去做什么？", "b2-second");
    expect(second.statusCode, second.body).toBe(200);
    expect(judge.calls()).toBe(2);
    const judgeState = judge.states()[1] as {
      latest?: { round?: number; lines?: Array<{ speaker: string; text: string }> } | null;
      earlier?: unknown;
      utterance?: string;
    };
    expect(Object.keys(judge.states()[1]!).sort()).toEqual(["cut", "earlier", "latest", "speaker", "target", "utterance"]);
    expect(judgeState.latest?.lines).toEqual([
      { speaker: "林晓", text: CONTENT },
      { speaker: "陈默", text: "我下午只是去还书。" },
    ]);
    expect(judgeState.earlier).toEqual([]);
    expect(judgeState.utterance).toBe("那你进去做什么？");
    const judgeStateJson = JSON.stringify(judgeState);
    expect(judgeStateJson).not.toContain(AUTO_ATTEMPT_ATTR);
    expect(judgeStateJson).not.toContain("evt_auto_attempt_");
    expect(judgeStateJson).not.toContain("story_t3_points");
    expect(judgeStateJson).not.toContain("story_verify_receipt");
    const prompt = f.llmCalls.at(-1) ?? "";
    expect(prompt).toContain(CONTENT);
    expect(prompt).toContain("我下午只是去还书。");
    expect(prompt).not.toContain(AUTO_ATTEMPT_ATTR);
    expect(prompt).not.toContain("evt_auto_attempt_");

    const replayBefore = await events(f);
    const llmBefore = f.llmCalls.length;
    const replay = await chat(CONTENT, "b2-first");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(judge.calls()).toBe(2);
    expect(f.llmCalls.length).toBe(llmBefore);
    const replayAfter = await events(f);
    expect(replayAfter.filter((event) => event.causedBy === "evt_conv_b2-first")).toHaveLength(
      replayBefore.filter((event) => event.causedBy === "evt_conv_b2-first").length);

    const changed = await chat("换一句话", "b2-first");
    expect(changed.statusCode).toBe(409);
    expect(judge.calls()).toBe(2);
  });

  it("吃饭换话题：judge state 只保留最近一回合，earlier 为空且无私密字段", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-b2-food-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    installReply();
    const judge = installJudge();
    expect((await chat(CONTENT, "b2-food-first")).statusCode).toBe(200);
    expect((await chat("先去吃饭吧。", "b2-food-meal")).statusCode).toBe(200);
    expect(judge.calls()).toBe(2);
    const mealFollow = await chat("那你进去做什么？", "b2-food-follow");
    expect(mealFollow.statusCode, mealFollow.body).toBe(200);
    expect(judge.calls()).toBe(3);
    const state = judge.states()[2] as {
      latest?: { round?: number; lines?: Array<{ speaker: string; text: string }> } | null;
      earlier?: unknown;
      utterance?: string;
    };
    expect(state.earlier).toEqual([]);
    expect(state.latest?.lines).toEqual([
      { speaker: "林晓", text: "先去吃饭吧。" },
      { speaker: "陈默", text: "我下午只是去还书。" },
    ]);
    expect(JSON.stringify(state.latest)).not.toContain(CONTENT);
    expect(state.utterance).toBe("那你进去做什么？");
    const json = JSON.stringify(state);
    expect(json).not.toContain(AUTO_ATTEMPT_ATTR);
    expect(json).not.toContain("evt_auto_attempt_");
    expect(json).not.toContain("story_t3_points");
    expect(json).not.toContain("story_verify_receipt");
  });
});
