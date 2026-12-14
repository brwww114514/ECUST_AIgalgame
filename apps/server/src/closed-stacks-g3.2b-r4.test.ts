/**
 * G3.2b-R4：合法 speak 被无关坏 mental 拖成 silent 的引擎修复。
 * 真实 createApp/registerRoutes/FileStore + HTTP；受控 LLM；无真实模型。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  boot, setupT3, post, events, answers, hit, miss, none, supportHit, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { readSnapshotFile } from "./closed-stacks-g1b.fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";

const MA = T3_TARGET_ID;
const JIN = "npc_closed_jin";
const QUESTION = "你下午是不是用我的卡进了侧门？";
const SHORT = "那我刚才问的那个呢？";
const CHEN_LINE = "我下午只是去还书。";
const BAD = "BAD_MENTAL_SENTINEL_R4_7f3";

type Sse = { type: string; data: Record<string, unknown> };
function sse(body: string): Sse[] {
  return body.split("\n\n").filter(Boolean).flatMap((block) => {
    const type = /^event: (.+)$/m.exec(block)?.[1];
    const raw = /^data: (.+)$/m.exec(block)?.[1];
    return type && raw ? [{ type, data: JSON.parse(raw) as Record<string, unknown> }] : [];
  });
}
function maUtterances(body: string): Sse[] {
  return sse(body).filter((e) => e.type === "conversation.utterance" &&
    (e.data.delivery as Record<string, unknown> | undefined)?.speaker === MA);
}
function outcomeOf(body: string, npcId: string): Record<string, unknown> | undefined {
  const committed = sse(body).find((e) => e.type === "conversation.committed");
  const outcomes = committed?.data.outcomes;
  return Array.isArray(outcomes) ? outcomes.find((o) => (o as Record<string, unknown>).npcId === npcId) as Record<string, unknown> : undefined;
}

function installChat(f: Fx, ma: "bad" | "silent"): Array<Record<string, unknown>> {
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  const calls: Array<Record<string, unknown>> = [];
  sw.chat = async (req: unknown): Promise<unknown> => {
    calls.push(req as Record<string, unknown>);
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    let raw: string;
    if (actor === JIN) {
      raw = JSON.stringify({ kind: "think", mental: { thought: "先听陈默怎么说。", plan: "不插话。", salience: 3 } });
    } else if (actor === MA && ma === "bad") {
      raw = JSON.stringify({
        kind: "speak", utterance: { content: CHEN_LINE },
        mental: { thought: BAD, plan: "不解释。", about: "npc_closed_jin", salience: 3 },
      });
    } else {
      raw = JSON.stringify({ kind: "silent" });
    }
    const json = JSON.parse(raw) as Record<string, unknown>;
    return { raw, json, usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
  return calls;
}

function installJudge(f: Fx): Array<{ state: Record<string, unknown>; questions: Record<string, unknown> }> {
  const calls: Array<{ state: Record<string, unknown>; questions: Record<string, unknown> }> = [];
  f.deps.storyJudge = {
    decide: async (state, questions) => {
      calls.push({ state, questions });
      if (Object.prototype.hasOwnProperty.call(questions, "A")) {
        const complete = state.utterance === SHORT;
        return { answers: complete ? { A: hit, B: hit, X: none, support: supportHit } : { A: hit, B: miss, X: none, support: supportHit } };
      }
      return { answers: { verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: 1 } };
    },
  };
  return calls;
}

async function chat(f: Fx, content: string, clientTurnId: string, target = MA): Promise<string> {
  const res = await post(f, `${f.path}/conversation`, {
    actorId: f.actorId, clientTurnId,
    utterance: { id: `utt_${clientTurnId}`, mode: "addressed", target, content },
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.body;
}
async function verify(f: Fx, text: string, clientTurnId: string) {
  const res = await post(f, `${f.path}/story/verify`, { step: "t3", target: MA, text, clientTurnId });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Record<string, unknown>>();
}

describe("G3.2b-R4 坏 mental 不拖垮合法 speak", () => {
  it("HTTP：陈默合法 speak + 坏 about；日志不写坏 mental；partial→重启 replay→短句 complete 的 wire 仅两行", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-r4-main-"));
    let f = await boot(dataDir);
    try {
      await setupT3(f);
      const chatCalls = installChat(f, "bad");
      const judge = installJudge(f);
      const body = await chat(f, QUESTION, "r4-chat");
      expect(chatCalls.length).toBeGreaterThan(0);
      const utterances = maUtterances(body);
      expect(utterances).toHaveLength(1);
      expect((utterances[0]!.data.delivery as Record<string, unknown>).content).toBe(CHEN_LINE);
      expect(body).not.toContain(BAD);
      expect(JSON.stringify(await f.deps.store.snapshot(f.roomId))).not.toContain(BAD);

      const log = await events(f);
      const chatMem = log.filter((e) => e.causedBy === "evt_conv_r4-chat" && e.type === "memory.written");
      const tagsOf = (e: typeof chatMem[number]) => Array.isArray((e.payload as Record<string, unknown>).tags)
        ? ((e.payload as Record<string, unknown>).tags as string[]) : [];
      const dialogue = chatMem.filter((e) => tagsOf(e).includes("dialogue")).map((e) => (e.payload as Record<string, unknown>).ownerId);
      const mental = chatMem.filter((e) => tagsOf(e).includes("mental")).map((e) => (e.payload as Record<string, unknown>).ownerId);
      expect(dialogue).toEqual(expect.arrayContaining([f.actorId, MA]));
      expect(mental).toEqual([JIN]);
      expect(JSON.stringify(log)).not.toContain(BAD);
      expect(JSON.stringify(f.deps.memory.all(f.roomId))).not.toContain(BAD);

      const partial = await verify(f, QUESTION, "r4-partial");
      expect(partial).toMatchObject({ ok: true, result: "partial" });
      expect(partial.replay).not.toBe(true);
      const partialJudge = judge.at(-1)!;
      expect(partialJudge.state.utterance).toBe(QUESTION);
      expect((partialJudge.state.latest as { lines: unknown[] }).lines).toHaveLength(2);
      expect(partialJudge.state.earlier).toEqual([]);
      expect(JSON.stringify(partialJudge.state)).not.toContain(BAD);

      const beforeEvents = (await events(f)).length;
      const beforeCalls = judge.length;
      const reused = { roomId: f.roomId, actorId: f.actorId };
      await f.close();
      f = await boot(dataDir, reused);
      installChat(f, "bad");
      const judge2 = installJudge(f);
      const replay = await verify(f, QUESTION, "r4-partial");
      expect(replay).toMatchObject({ replay: true, result: "partial" });
      expect((await events(f)).length).toBe(beforeEvents);
      expect(judge2.length).toBe(0);
      expect(beforeCalls).toBeGreaterThan(0);

      const short = await verify(f, SHORT, "r4-short");
      expect(short).toMatchObject({ result: "complete" });
      const shortJudge = judge2.at(-1)!;
      expect(shortJudge.state.utterance).toBe(SHORT);
      expect(shortJudge.state.earlier).toEqual([]);
      const lines = (shortJudge.state.latest as { lines: Array<{ speaker: string; text: string }> }).lines;
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatchObject({ speaker: "林晓", text: QUESTION });
      expect(lines[1]).toMatchObject({ speaker: "陈默", text: CHEN_LINE });
      expect(JSON.stringify(shortJudge.state)).not.toContain(BAD);
    } finally {
      await f.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 120_000);

  it("HTTP：下一轮真实追问陈默，陈默收到新输入且 prompt/快照无坏 mental", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-r4-next-ma-"));
    let f = await boot(dataDir);
    try {
      await setupT3(f);
      const firstCalls = installChat(f, "bad");
      installJudge(f);
      await chat(f, QUESTION, "r4-chat-first");
      expect(JSON.stringify(firstCalls)).not.toContain(BAD);

      const nextCalls = installChat(f, "silent");
      const second = "陈默，你刚才说的还书，是去还哪一本？";
      await chat(f, second, "r4-next-ma", MA);

      const maCalls = nextCalls.filter((call) => String((call as { actorId?: unknown }).actorId ?? "") === MA);
      expect(maCalls).toHaveLength(1);
      const prompt = ((maCalls[0] as { messages?: Array<{ content?: unknown }> }).messages ?? [])
        .map((message) => String(message.content ?? "")).join("\n");
      expect(prompt).toContain(second);
      expect(prompt).toContain(CHEN_LINE);
      expect(prompt).not.toContain(BAD);
      expect(JSON.stringify(nextCalls)).not.toContain(BAD);
      expect(JSON.stringify(await f.deps.store.snapshot(f.roomId))).not.toContain(BAD);
      expect(JSON.stringify(f.deps.memory.all(f.roomId))).not.toContain(BAD);

      const snap = await readSnapshotFile(dataDir, f.roomId);
      expect(snap.version).toBe(2);
      const session = snap.sessions.find((item) => (item.recent ?? [])
        .some((round) => round.deliveries.some((d) => d.speaker === MA && d.content === CHEN_LINE)));
      expect(session, "真实持久化会话 recent 含陈默本次投递").toBeTruthy();
      expect(JSON.stringify(session)).not.toContain(BAD);
    } finally {
      await f.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 120_000);

  it("HTTP 对照：陈默 silent + 老赵 think，短句 wire 仅玩家一行且不补造回复", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-r4-silent-"));
    let f = await boot(dataDir);
    try {
      await setupT3(f);
      installChat(f, "silent");
      const judge = installJudge(f);
      const body = await chat(f, QUESTION, "r4-silent-chat");
      expect(maUtterances(body)).toHaveLength(0);
      expect(body).not.toContain(CHEN_LINE);
      const partial = await verify(f, QUESTION, "r4-silent-partial");
      expect(partial).toMatchObject({ result: "partial" });
      const partialJudge = judge.at(-1)!;
      expect((partialJudge.state.latest as { lines: unknown[] }).lines).toHaveLength(1);
      const short = await verify(f, SHORT, "r4-silent-short");
      expect(short).toMatchObject({ result: "complete" });
      const shortJudge = judge.at(-1)!;
      const lines = (shortJudge.state.latest as { lines: Array<{ speaker: string; text: string }> }).lines;
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ speaker: "林晓", text: QUESTION });
      expect(shortJudge.state.earlier).toEqual([]);
    } finally {
      await f.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 120_000);

  it("HTTP：审核拒绝/不可用时不投递，坏 mental 也不会变成发言", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-r4-audit-"));
    let f = await boot(dataDir);
    try {
      await setupT3(f);
      installChat(f, "bad");
      installJudge(f);
      const host = (f.deps.conversation!.host as unknown as { deps: { audit: { review: (args: unknown) => Promise<unknown> } } }).deps;
      host.audit.review = async (args: unknown) => (args as { actorId?: string }).actorId === MA
        ? { kind: "blocked", verdict: { allow: false, severity: 3, categories: ["test"], reason: "test" } }
        : { kind: "ok" };
      const blocked = await chat(f, QUESTION, "r4-audit-block");
      expect(maUtterances(blocked)).toHaveLength(0);
      expect(outcomeOf(blocked, MA)?.reason).toBe("audit_blocked");

      host.audit.review = async (args: unknown) => (args as { actorId?: string }).actorId === MA ? { kind: "unavailable" } : { kind: "ok" };
      const unavailable = await chat(f, QUESTION, "r4-audit-unavailable");
      expect(maUtterances(unavailable)).toHaveLength(0);
      expect(outcomeOf(unavailable, MA)?.reason).toBe("audit_unavailable");
    } finally {
      await f.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 120_000);
});
