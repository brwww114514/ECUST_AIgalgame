/**
 * G3.2b-C2b：真实临时房 HTTP t1/t2→食堂→直问，再用 C1 真实 transition +
 * buildT3Batch + Arbiter.apply 写 partial（明确非 HTTP 回执接线），验证 C3
 * 上层读取入口只复用可核实的相邻真实轮。
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  boot, setupT3, post, prepare, apply, events, closeAndRemove, answers, hit, miss, none, supportHit, reverse,
  move, receiptRawOf, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { inspectVerifyReceiptDetailed, verifyKeyOf } from "./story-verify-receipt.ts";
import {
  transitionCandidate, decideCandidate, CANDIDATE_QUESTIONS,
} from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import type { T3BridgeInput } from "./story-t3-bridge.ts";
import { readT3BridgeHistory, buildT3BridgeCandidateRequest } from "./story-t3-bridge.ts";
import { readT3BridgeSource } from "./story-t3-bridge-source.ts";
import { readT3BridgeHistoryForC3 } from "./story-t3-bridge-c2b.ts";
import { OpenRouterDecisionsClient } from "./jev-client.ts";

const LOC = "loc_canteen";
const QUESTION = "你下午是不是用我的卡进了侧门？";

function installModel(f: Fx): void {
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const actor = String((req as { actorId?: unknown }).actorId ?? T3_TARGET_ID);
    const silent = actor !== T3_TARGET_ID;
    const utterance = silent ? undefined : { mode: "broadcast", content: "我下午只是去还书。" };
    const raw = JSON.stringify({ kind: silent ? "silent" : "speak", ...(utterance ? { utterance } : {}) });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
}

/** 同批 mental：老赵（jin）think，陈默按参数 silent/speak；其余沉默。 */
function installMental(f: Fx, ma: "silent" | "speak" = "silent"): void {
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    let raw: string;
    if (actor === "npc_closed_jin") {
      raw = JSON.stringify({ kind: "think", mental: { thought: "先听陈默怎么说。", plan: "不插话。", salience: 0.4, about: [T3_TARGET_ID] } });
    } else if (actor === T3_TARGET_ID && ma === "speak") {
      raw = JSON.stringify({ kind: "speak", utterance: { mode: "broadcast", content: "我下午只是去还书。" } });
    } else {
      raw = JSON.stringify({ kind: "silent" });
    }
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
}

async function chat(f: Fx, content: string, id: string, mode = "addressed"): Promise<void> {
  const res = await post(f, `${f.path}/conversation`, {
    actorId: f.actorId, clientTurnId: id,
    utterance: { id: `utt_${id}`, mode, target: T3_TARGET_ID, content },
  });
  expect(res.statusCode, res.body).toBe(200);
}

async function inputOf(f: Fx, utterance = "那我刚才问的那个呢？"): Promise<T3BridgeInput> {
  const source = await readT3BridgeSource(f.deps, {
    roomId: f.roomId, playerId: f.actorId, targetId: T3_TARGET_ID, locationId: LOC,
  });
  expect(source.ok, JSON.stringify(source)).toBe(true);
  if (!source.ok) throw new Error(source.code);
  return { ...source.input, utterance };
}

async function partialAfterChat(f: Fx, transition: ReturnType<typeof transitionCandidate>, id: string,
  text = QUESTION): Promise<void> {
  installModel(f);
  await chat(f, QUESTION, `${id}-chat`);
  const prepared = await prepare(f, "", transition, id, { text });
  expect(prepared.batch.result).toBe("partial");
  const applied = await apply(f, prepared);
  expect(applied.ok, JSON.stringify(applied)).toBe(true);
}

describe("G3.2b-C2b 上层读取入口", () => {
  it("B 允许：partial A/B 后，相同原句、不同 clientTurnId 仍复用相邻真实轮", async () => {
    for (const [label, answer] of [
      ["A", answers(hit, miss, none, supportHit)],
      ["B", answers(miss, hit, none, supportHit)],
    ] as const) {
      const dataDir = await mkdtemp(join(tmpdir(), `galgame-c2b-allow-${label}-`));
      const f = await boot(dataDir);
      try {
        await setupT3(f);
        await partialAfterChat(f, transitionCandidate("", answer), `c2b-${label}`);
        const input = await inputOf(f);
        expect(readT3BridgeHistory(input).history).toEqual([]);
        expect(readT3BridgeHistory(input).barrier?.code).toBe("latest_verify");
        const result = readT3BridgeHistoryForC3(input);
        expect(result.barrier, JSON.stringify(result)).toBeNull();
        expect(result.history.map((line) => line.text)).toEqual([QUESTION, "我下午只是去还书。"]);
        expect(JSON.stringify(result.history)).not.toContain("story_verify_receipt");
        expect(JSON.stringify(result.history)).not.toContain("evt_conv_");
      } finally {
        await closeAndRemove(f, dataDir);
      }
    }
  }, 90_000);

  it("B 拒绝：无相邻真实轮、不同正文、非 partial 都回到空历史", async () => {
    {
      const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2b-no-round-"));
      const f = await boot(dataDir);
      try {
        await setupT3(f);
        const prepared = await prepare(f, "", transitionCandidate("", answers(hit, miss, none, supportHit)), "c2b-no-round", { text: QUESTION });
        expect((await apply(f, prepared)).ok).toBe(true);
        const input = await inputOf(f);
        expect(readT3BridgeHistory(input).history).toEqual([]);
        expect(readT3BridgeHistoryForC3(input).history).toEqual([]);
      } finally {
        await closeAndRemove(f, dataDir);
      }
    }
    {
      const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2b-other-text-"));
      const f = await boot(dataDir);
      try {
        await setupT3(f);
        await partialAfterChat(f, transitionCandidate("", answers(hit, miss, none, supportHit)), "c2b-other", "完全不同的核对正文");
        const input = await inputOf(f);
        expect(readT3BridgeHistoryForC3(input).history).toEqual([]);
      } finally {
        await closeAndRemove(f, dataDir);
      }
    }
    {
      const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2b-complete-"));
      const f = await boot(dataDir);
      try {
        await setupT3(f);
        installModel(f);
        await chat(f, QUESTION, "c2b-complete-chat");
        const partial = await prepare(f, "", transitionCandidate("", answers(hit, miss, none, supportHit)), "c2b-complete-1", { text: QUESTION });
        expect((await apply(f, partial)).ok).toBe(true);
        const conflict = await prepare(f, "A", transitionCandidate("A", answers(hit, miss, reverse, supportHit)), "c2b-conflict", { text: QUESTION });
        expect(conflict.batch.result).toBe("conflict");
        expect((await apply(f, conflict)).ok).toBe(true);
        expect(readT3BridgeHistoryForC3(await inputOf(f)).history).toEqual([]);
        const complete = await prepare(f, "A", transitionCandidate("A", answers(hit, hit, none, supportHit)), "c2b-complete-2", { text: QUESTION });
        expect(complete.batch.result).toBe("complete");
        expect((await apply(f, complete)).ok).toBe(true);
        expect(readT3BridgeHistoryForC3(await inputOf(f)).history).toEqual([]);
      } finally {
        await closeAndRemove(f, dataDir);
      }
    }
  }, 120_000);

  it("相邻真实正文按 VerifyBody 同样 trim 后参与 fp，不把空格当不同请求", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2b-trim-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installModel(f);
      await chat(f, `  ${QUESTION}  `, "c2b-trim-chat");
      const prepared = await prepare(f, "", transitionCandidate("", answers(hit, miss, none, supportHit)), "c2b-trim", { text: QUESTION });
      expect((await apply(f, prepared)).ok).toBe(true);
      const result = readT3BridgeHistoryForC3(await inputOf(f));
      expect(result.barrier).toBeNull();
      expect(result.history[0]!.text.trim()).toBe(QUESTION);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("B 拒绝：损坏回执、伪造 cause/跨房、换场/其他写入、过期 recent 都清空", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2b-bad-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      await partialAfterChat(f, transitionCandidate("", answers(hit, miss, none, supportHit)), "c2b-bad");
      const base = await inputOf(f);
      const receipt = base.events.filter((event) => event.type === "attr.changed").at(-1)!;
      const broken = {
        ...base,
        events: base.events.map((event) => event === receipt
          ? { ...event, payload: { ...(event.payload as Record<string, unknown>), to: "{" } }
          : event),
      };
      expect(readT3BridgeHistoryForC3(broken).history).toEqual([]);

      const foreign = {
        ...base,
        events: base.events.map((event) => event === receipt ? { ...event, roomId: "room_other" } : event),
      };
      expect(readT3BridgeHistoryForC3(foreign).history).toEqual([]);
      const foreignActor = {
        ...base,
        events: base.events.map((event) => event === receipt ? { ...event, actorId: T3_TARGET_ID } : event),
      };
      expect(readT3BridgeHistoryForC3(foreignActor).history).toEqual([]);

      const fakeCause = {
        ...base,
        events: base.events.map((event) => event === receipt ? { ...event, causedBy: "story.verify.v1:not-a-batch" } : event),
      };
      expect(readT3BridgeHistoryForC3(fakeCause).history).toEqual([]);
      const missingSeq = {
        ...base,
        events: base.events.filter((event) => event.seq !== receipt.seq - 1),
      };
      expect(readT3BridgeHistoryForC3(missingSeq).history).toEqual([]);

      const prior = base.events.find((event) => event.seq === receipt.seq - 1)!;
      const scene = {
        ...base,
        events: base.events.map((event) => event === prior
          ? { ...event, type: "scene.changed", payload: { locId: LOC, presentIds: [f.actorId, T3_TARGET_ID, "npc_closed_jin"] } }
          : event) as typeof base.events,
      };
      expect(readT3BridgeHistoryForC3(scene).history).toEqual([]);

      const trimmed: T3BridgeInput = {
        ...base,
        session: base.session ? { ...base.session, recent: [] } : base.session,
      };
      expect(readT3BridgeHistoryForC3(trimmed).history).toEqual([]);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 90_000);

  it("同 ID typed 重放不新增；回执指纹由相邻轮真实正文派生，当前 utterance 不参与", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2b-replay-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      await partialAfterChat(f, transitionCandidate("", answers(hit, miss, none, supportHit)), "c2b-replay");
      const input = await inputOf(f, "现在这句只是当前核对，不是旧问句");
      const before = await events(f);
      const receiptRaw = receiptRawOf(before)!;
      const expectation = {
        roomId: f.roomId, actorId: f.actorId, playerId: f.actorId, entry: "verify" as const,
        clientTurnId: "c2b-replay", step: "t3", target: T3_TARGET_ID, text: QUESTION,
      };
      const detailed = inspectVerifyReceiptDetailed(before, receiptRaw, expectation);
      expect(detailed.kind, JSON.stringify(detailed)).toBe("v2");
      expect(detailed.kind === "v2" ? detailed.result : undefined).toBe("partial");
      expect((await events(f)).length).toBe(before.length);
      const fp = verifyKeyOf(expectation).fingerprint;
      expect(receiptRaw).toContain(fp);
      const result = readT3BridgeHistoryForC3(input);
      expect(result.barrier).toBeNull();
      expect(result.history.map((line) => line.text)).toEqual([QUESTION, "我下午只是去还书。"]);
      expect(result.history.some((line) => line.text === input.utterance)).toBe(false);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 90_000);

  it("重启后同一 partial 与相邻真实轮仍一致", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2b-restart-"));
    const f = await boot(dataDir);
    const roomId = f.roomId;
    const actorId = f.actorId;
    try {
      await setupT3(f);
      await partialAfterChat(f, transitionCandidate("", answers(hit, miss, none, supportHit)), "c2b-restart");
      const before = readT3BridgeHistoryForC3(await inputOf(f));
      expect(before.barrier).toBeNull();
      await f.close();
      const restarted = await boot(dataDir, { roomId, actorId });
      try {
        const after = readT3BridgeHistoryForC3(await inputOf(restarted));
        expect(after.barrier).toBeNull();
        expect(after.history).toEqual(before.history);
      } finally {
        await closeAndRemove(restarted, dataDir);
      }
    } finally {
      // f 已关闭；dataDir 由 restarted 清理。这里只兜底关闭一次。
      try { await f.close(); } catch { /* already closed */ }
    }
  }, 90_000);

  it("B 允许：老赵同批 think 的 secret mental 不阻断相邻真实轮", async () => {
    for (const ma of ["silent", "speak"] as const) {
      const dataDir = await mkdtemp(join(tmpdir(), `galgame-c2b-mental-${ma}-`));
      const f = await boot(dataDir);
      try {
        await setupT3(f);
        installMental(f, ma);
        await chat(f, QUESTION, `c2b-mental-${ma}-chat`);
        const prepared = await prepare(f, "", transitionCandidate("", answers(hit, miss, none, supportHit)), `c2b-mental-${ma}`, { text: QUESTION });
        expect(prepared.batch.result).toBe("partial");
        expect((await apply(f, prepared)).ok).toBe(true);
        const input = await inputOf(f);
        const mental = input.events.find((event) => event.type === "memory.written" &&
          Array.isArray((event.payload as Record<string, unknown>).tags) &&
          ((event.payload as Record<string, unknown>).tags as unknown[]).includes("mental"));
        expect(mental, "真实房应写出同批 mental").toBeTruthy();
        expect(mental!.causedBy).toBe(`evt_conv_c2b-mental-${ma}-chat`);
        const result = readT3BridgeHistoryForC3(input);
        expect(result.barrier, JSON.stringify(result)).toBeNull();
        expect(result.history.map((line) => line.text)).toEqual(
          ma === "speak" ? [QUESTION, "我下午只是去还书。"] : [QUESTION],
        );
      } finally {
        await closeAndRemove(f, dataDir);
      }
    }
  }, 90_000);

  it("B 拒绝：同批 mental 的 cause/房/发起者/owner/visibility/tags/正文/重复任一不成立", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2b-mental-bad-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installMental(f, "silent");
      await chat(f, QUESTION, "c2b-mental-bad-chat");
      const prepared = await prepare(f, "", transitionCandidate("", answers(hit, miss, none, supportHit)), "c2b-mental-bad", { text: QUESTION });
      expect((await apply(f, prepared)).ok).toBe(true);
      const base = await inputOf(f);
      const mental = base.events.find((event) => event.type === "memory.written" &&
        ((event.payload as Record<string, unknown>).tags as unknown[] | undefined)?.includes("mental"))!;
      expect(mental).toBeTruthy();
      const p = mental.payload as Record<string, unknown>;
      const patch = (payload: Record<string, unknown>, extra: Partial<typeof mental> = {}) => ({
        ...base,
        events: base.events.map((event) => event === mental ? { ...event, ...extra, payload } : event),
      });
      expect(readT3BridgeHistoryForC3(patch(p, { causedBy: "evt_conv_other" })).history).toEqual([]);
      expect(readT3BridgeHistoryForC3(patch(p, { roomId: "room_other" })).history).toEqual([]);
      expect(readT3BridgeHistoryForC3(patch(p, { actorId: T3_TARGET_ID })).history).toEqual([]);
      expect(readT3BridgeHistoryForC3(patch({ ...p, ownerId: "npc_closed_other" })).history).toEqual([]);
      expect(readT3BridgeHistoryForC3(patch({ ...p, ownerId: f.actorId })).history).toEqual([]);
      expect(readT3BridgeHistoryForC3(patch({ ...p, visibility: "public" })).history).toEqual([]);
      expect(readT3BridgeHistoryForC3(patch({ ...p, tags: ["mental", "dialogue"] })).history).toEqual([]);
      expect(readT3BridgeHistoryForC3(patch({ ...p, content: " " })).history).toEqual([]);
      expect(readT3BridgeHistoryForC3(patch({ ...p, tags: ["dialogue"] })).history).toEqual([]);
      expect(readT3BridgeHistoryForC3(patch({ ...p, tags: ["mental"], visibility: "private" })).history).toEqual([]);

      // 同一 owner 在区间内出现两次：用第二份 mental 顶替最后一条 sim_lease（保持 seq 不变）。
      const lease = base.events.filter((event) => event.type === "attr.changed" &&
        (event.payload as Record<string, unknown>).key === "sim_lease").at(-1);
      expect(lease).toBeTruthy();
      const duplicate = {
        ...base,
        events: base.events.map((event) => event === lease ? { ...mental, seq: lease!.seq } : event),
      };
      expect(readT3BridgeHistoryForC3(duplicate).history).toEqual([]);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 90_000);

  it("B 不捞旧轮：新吃饭/问老赵/私聊/换场返回均以最新动作为准", async () => {
    for (const action of ["food", "old-zhao", "private", "leave-return"] as const) {
      const dataDir = await mkdtemp(join(tmpdir(), `galgame-c2b-action-${action}-`));
      const f = await boot(dataDir);
      try {
        await setupT3(f);
        await partialAfterChat(f, transitionCandidate("", answers(hit, miss, none, supportHit)), `c2b-action-${action}`);
        if (action === "food") {
          await chat(f, "先去吃饭吧。", "c2b-action-food-next");
          const result = readT3BridgeHistoryForC3(await inputOf(f));
          expect(result.history.map((line) => line.text)).toEqual(["先去吃饭吧。", "我下午只是去还书。"]);
          expect(result.history.some((line) => line.text === QUESTION)).toBe(false);
        } else if (action === "old-zhao") {
          const res = await post(f, `${f.path}/conversation`, {
            actorId: f.actorId, clientTurnId: "c2b-action-old-zhao",
            utterance: { id: "utt_old_zhao", mode: "addressed", target: "npc_closed_jin", content: "老赵，刚才有人来问过卡的事吗？" },
          });
          expect(res.statusCode, res.body).toBe(200);
          expect(readT3BridgeHistoryForC3(await inputOf(f)).history).toEqual([]);
        } else if (action === "private") {
          await chat(f, "别出声，告诉我实话。", "c2b-action-private", "whisper");
          expect(readT3BridgeHistoryForC3(await inputOf(f)).history).toEqual([]);
        } else {
          await move(f, "loc_library");
          await move(f, "loc_canteen");
          expect(readT3BridgeHistoryForC3(await inputOf(f)).history).toEqual([]);
        }
      } finally {
        await closeAndRemove(f, dataDir);
      }
    }
  }, 120_000);

  it("B 拒绝重复回执键、feedback 与单点不符和批次点篡改", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2b-tamper-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      await partialAfterChat(f, transitionCandidate("", answers(hit, miss, none, supportHit)), "c2b-tamper");
      const base = await inputOf(f);
      const receipt = base.events.filter((event) => event.type === "attr.changed" &&
        (event.payload as Record<string, unknown>).key === "story_verify_receipt").at(-1)!;

      const duplicate = {
        ...base,
        currentSeq: base.currentSeq + 1,
        events: [...base.events, { ...receipt, seq: base.currentSeq + 1 }],
      };
      expect(readT3BridgeHistoryForC3(duplicate).history).toEqual([]);

      const receiptBody = JSON.parse(String((receipt.payload as Record<string, unknown>).to)) as Record<string, unknown>;
      const wrongFeedback = {
        ...base,
        events: base.events.map((event) => event === receipt
          ? { ...event, payload: { ...(event.payload as Record<string, unknown>), to: JSON.stringify({ ...receiptBody, fb: "partial_b" }) } }
          : event),
      };
      expect(readT3BridgeHistoryForC3(wrongFeedback).history).toEqual([]);

      const points = base.events.filter((event) => event.type === "attr.changed" &&
        (event.payload as Record<string, unknown>).key === "story_t3_points");
      expect(points.length).toBe(1);
      const wrongPoint = {
        ...base,
        events: base.events.map((event) => event === points[0]
          ? { ...event, payload: { ...(event.payload as Record<string, unknown>), to: "B" } }
          : event),
      };
      expect(readT3BridgeHistoryForC3(wrongPoint).history).toEqual([]);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 90_000);

  it("真实客户端 + 虚拟 key：请求结构使用复用历史，当前 utterance 只出现一次且无回执泄漏", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2b-client-"));
    const keyDir = await mkdtemp(join(tmpdir(), "galgame-c2b-key-"));
    const f = await boot(dataDir);
    const savedKey = process.env.OPENROUTER_API_KEY;
    try {
      await setupT3(f);
      await partialAfterChat(f, transitionCandidate("", answers(hit, miss, none, supportHit)), "c2b-client");
      const result = readT3BridgeHistoryForC3(await inputOf(f));
      expect(result.barrier).toBeNull();
      const utterance = "那我刚才问的那个呢？";
      const req = buildT3BridgeCandidateRequest(result.history, {
        targetId: T3_TARGET_ID, locationId: LOC, utterance,
      });
      expect(req.state.earlier).toEqual([]);
      expect(req.state.latest!.lines[0]!.text).toBe(QUESTION);

      delete process.env.OPENROUTER_API_KEY;
      const keyFile = join(keyDir, "api_key");
      await writeFile(keyFile, "sk-c2b-virtual-only\n");
      const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push({ url: String(url), body });
        return new Response(JSON.stringify({ answers: answers(hit, miss, none, supportHit), model: "fake" }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      const client = new OpenRouterDecisionsClient({ fetchImpl: fakeFetch, keyFile });
      const decided = await decideCandidate(client, {
        speakerLabel: "林晓", targetLabel: "陈默", utterance,
        targetId: T3_TARGET_ID, locationId: LOC, history: result.history,
      });
      expect(decided.ok, JSON.stringify(decided)).toBe(true);
      expect(calls).toHaveLength(1);
      const body = calls[0]!.body;
      expect(Object.keys(body).sort()).toEqual(["model", "questions", "state"]);
      const state = body.state as Record<string, unknown>;
      expect(Object.keys(state).sort()).toEqual(["cut", "earlier", "latest", "speaker", "target", "utterance"]);
      expect(state.latest).toEqual(req.state.latest);
      expect(state.earlier).toEqual([]);
      expect(state.utterance).toBe(utterance);
      expect(body.questions).toEqual(CANDIDATE_QUESTIONS);
      const wire = JSON.stringify(body);
      for (const forbidden of ["story_verify_receipt", "story.verify.v1", "evt_conv_", "memoryId", "npc_closed_jin", "老赵", "feedback", "barrier", "prior"]) {
        expect(wire).not.toContain(forbidden);
      }
      expect(wire.split(utterance).length - 1).toBe(1);
    } finally {
      if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = savedKey;
      await rm(keyDir, { recursive: true, force: true });
      await closeAndRemove(f, dataDir);
    }
  }, 90_000);
});
