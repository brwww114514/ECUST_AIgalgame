/**
 * C6-R1：同回合第三人公开插话只作提交完整性证据，不进入 Jev 语境。
 * 只在本进程内改副本；受控 LLM，无真实模型/网关。
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boot, setupT3, post, verify, closeAndRemove, answers, hit, miss, none, supportHit, type Fx } from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { readT3BridgeSource, readT3BridgeSourceFrom } from "./story-t3-bridge-source.ts";
import { readT3BridgeHistory } from "./story-t3-bridge.ts";
import { t3UnchangedAnswers } from "./closed-stacks-t3-test-answers.ts";
import { OpenRouterDecisionsClient } from "./jev-client.ts";
import { recentOf } from "../../../packages/engine/src/v2/conversation.step.ts";

const JIN = "npc_closed_jin";
const JIN_TEXT = "我只看见他往侧门那边走，别的没瞧见。";

function installMulti(f: Fx): void {
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    const utterance = actor === T3_TARGET_ID
      ? { mode: "addressed", target: "林晓", content: "我下午只是去还书。" }
      : actor === JIN
        ? { mode: "broadcast", content: JIN_TEXT }
        : undefined;
    const raw = JSON.stringify(utterance ? { kind: "speak", utterance: { speaker: actor, ...utterance } } : { kind: "silent" });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
}

async function chat(f: Fx, id: string, content = "是你刷了我的卡吗？") {
  const res = await post(f, `${f.path}/conversation`, {
    actorId: f.actorId, clientTurnId: id,
    utterance: { id: `utt_${id}`, mode: "addressed", target: T3_TARGET_ID, content },
  });
  expect(res.statusCode, res.body).toBe(200);
  return res;
}

async function bridgeOf(f: Fx) {
  const source = await readT3BridgeSource(f.deps, {
    roomId: f.roomId, playerId: f.actorId, targetId: T3_TARGET_ID, locationId: "loc_canteen",
  });
  expect(source.ok, JSON.stringify(source)).toBe(true);
  if (!source.ok) throw new Error(source.code);
  return { source, result: readT3BridgeHistory({ ...source.input, utterance: "那你进去干嘛了？" }) };
}

describe("G3.2b-C6-R1 同轮第三人公开插话", () => {
  it("老赵公开插话真实提交，但 latest 只保留玩家与陈默两行", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c6-r1-third-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      installMulti(f);
      const turn = await chat(f, "c6r1-third");
      const delivered = turn.body.split("\n\n").some((block) => block.includes(JIN_TEXT) && block.includes(JIN));
      expect(delivered, turn.body).toBe(true);
      const eventList = await f.deps.store.events(f.roomId, 0);
      expect(eventList.some((e) => e.type === "memory.written" && (e.payload as { ownerId?: string }).ownerId === JIN)).toBe(true);
      const session = f.deps.conversation?.host.getByRoom(f.roomId);
      expect(recentOf(session!).at(-1)?.deliveries.some((d) => d.speaker === JIN)).toBe(true);
      const { result } = await bridgeOf(f);
      expect(result.barrier).toBeNull();
      expect(result.history.map((line) => line.speaker)).toEqual(["player", "npc"]);
      expect(result.history.map((line) => line.text)).not.toContain(JIN_TEXT);
      expect(JSON.stringify(result.history)).not.toContain("老赵");
    } finally { await closeAndRemove(f, dir); }
  }, 60_000);

  it("第三人私聊/重复副本/缺记忆/内容冲突/离场都保守清空，且反序不改变结论", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c6-r1-invalid-"));
    const f = await boot(dir);
    try {
      await setupT3(f); installMulti(f); await chat(f, "c6r1-invalid");
      const { source } = await bridgeOf(f);
      const input = source.input;
      const round = input.session!.recent.at(-1)!;
      const withRound = (deliveries: typeof round.deliveries) => readT3BridgeHistory({ ...input, utterance: "那你进去干嘛了？", session: { ...input.session!, recent: [...input.session!.recent.slice(0, -1), { ...round, deliveries }] } });
      const jin = round.deliveries.filter((d) => d.speaker === JIN);
      expect(jin.length).toBeGreaterThan(0);
      const variants = [
        round.deliveries.map((d) => d.speaker === JIN ? { ...d, mode: "whisper" } : d),
        [...round.deliveries, { ...jin[0]! }],
        round.deliveries.map((d) => d.speaker === JIN ? { ...d, memoryId: undefined } : d),
        round.deliveries.map((d) => d.speaker === JIN && d.to === input.playerId ? { ...d, content: "伪造副本" } : d),
        round.deliveries.map((d) => d.speaker === JIN ? { ...d, speaker: "npc_absent" } : d),
      ];
      for (const deliveries of variants) {
        const result = withRound(deliveries);
        expect(result.history).toEqual([]);
        expect(result.barrier).not.toBeNull();
      }
      const reversed = withRound([...round.deliveries].reverse());
      expect(reversed.history.map((line) => line.speaker)).toEqual(["player", "npc"]);
      expect(JSON.stringify(reversed.history)).not.toContain(JIN_TEXT);
      const addressed = withRound(round.deliveries.map((d) => d.speaker === JIN ? { ...d, mode: "addressed", target: input.playerId } : d));
      expect(addressed.history.map((line) => line.speaker)).toEqual(["player", "npc"]);
      expect(JSON.stringify(addressed.history)).not.toContain(JIN_TEXT);
    } finally { await closeAndRemove(f, dir); }
  }, 60_000);

  it("T37 真实路由：公开插话→partial→重启同 ID 重放零新增→第二句 complete", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c6-r1-t37-"));
    let f = await boot(dir);
    try {
      await setupT3(f); installMulti(f);
      await chat(f, "c6r1-t37-chat");
      const firstAnswers = answers(hit, miss, none, supportHit);
      f.deps.storyJudge = { decide: async () => ({ answers: firstAnswers }) };
      const before = (await f.deps.store.events(f.roomId, 0)).length;
      const first = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "是你刷了我的卡吗？", clientTurnId: "c6r1-t37-partial" });
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().result).toBe("partial");
      expect((await f.deps.store.events(f.roomId, 0)).length).toBeGreaterThan(before);
      const reuse = { roomId: f.roomId, actorId: f.actorId };
      await f.close();
      f = await boot(dir, reuse);
      const afterRestart = (await f.deps.store.events(f.roomId, 0)).length;
      const replay = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "是你刷了我的卡吗？", clientTurnId: "c6r1-t37-partial" });
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json().replay).toBe(true);
      expect((await f.deps.store.events(f.roomId, 0)).length).toBe(afterRestart);
      f.deps.storyJudge = { decide: async () => ({ answers: answers(miss, hit, none, supportHit) }) };
      const second = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "那你进去干嘛了？", clientTurnId: "c6r1-t37-complete" });
      expect(second.statusCode, second.body).toBe(200);
      expect(second.json().result).toBe("complete");
      const afterComplete = (await f.deps.store.events(f.roomId, 0)).length;
      const replayDone = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "那你进去干嘛了？", clientTurnId: "c6r1-t37-complete" });
      expect(replayDone.json().replay).toBe(true);
      expect((await f.deps.store.events(f.roomId, 0)).length).toBe(afterComplete);
    } finally { await f.close().catch(() => {}); await rm(dir, { recursive: true, force: true }); }
  }, 60_000);

  it("sourceFrom 同快照：墓碑/非 NPC/名单残留都不进入 active 身份集", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c6-r1-identities-"));
    const f = await boot(dir);
    try {
      await setupT3(f); installMulti(f); await chat(f, "c6r1-identities");
      const events = await f.deps.store.events(f.roomId, 0);
      const base = await f.deps.store.snapshot(f.roomId);
      const session = f.deps.conversation?.host.getByRoom(f.roomId);
      const req = { roomId: f.roomId, playerId: f.actorId, targetId: T3_TARGET_ID, locationId: "loc_canteen" };
      const variants = ["tombstoned", "non_npc", "missing"] as const;
      for (const variant of variants) {
        const state = structuredClone(base);
        if (variant === "tombstoned") state.entities[JIN]!.status = "tombstoned";
        if (variant === "non_npc") state.entities[JIN]!.kind = "item";
        if (variant === "missing") delete state.entities[JIN];
        const src = readT3BridgeSourceFrom(req, state, events, events.at(-1)?.seq ?? 0, session);
        expect(src.ok).toBe(true);
        if (!src.ok) continue;
        expect(src.input.validNpcIds).not.toContain(JIN);
        const result = readT3BridgeHistory({ ...src.input, utterance: "那你进去干嘛了？" });
        expect(result.history).toEqual([]);
        expect(result.barrier?.code).toBe("other_speaker");
      }
    } finally { await closeAndRemove(f, dir); }
  }, 60_000);

  it("T24 吃饭与 NAT 双问仍只取当前最新两行，不向前回搜", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c6-r1-latest-"));
    let f = await boot(dir);
    try {
      await setupT3(f); installMulti(f);
      await chat(f, "c6r1-t24-q", "是你刷了我的卡吗？");
      await chat(f, "c6r1-t24-food", "先去吃饭吧。");
      const t24 = await bridgeOf(f);
      expect(t24.result.history.map((line) => line.text)).toEqual(["先去吃饭吧。", "我下午只是去还书。"]);
      await f.app.close();
      f = await boot(dir, { roomId: f.roomId, actorId: f.actorId });
      installMulti(f);
      await chat(f, "c6r1-nat", "是你刷了我的卡吗？你进去干嘛了？");
      const nat = await bridgeOf(f);
      expect(nat.result.history.map((line) => line.text)).toEqual(["是你刷了我的卡吗？你进去干嘛了？", "我下午只是去还书。"]);
    } finally { await f.app.close().catch(() => {}); await rm(dir, { recursive: true, force: true }); }
  }, 60_000);

  it("第三人只自收/私聊 action/广播空正文均不能通过预过滤", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c6-r1-prefilter-"));
    const f = await boot(dir);
    try {
      await setupT3(f); installMulti(f); await chat(f, "c6r1-prefilter");
      const { source } = await bridgeOf(f);
      const input = source.input;
      const round = input.session!.recent.at(-1)!;
      const make = (deliveries: typeof round.deliveries) => readT3BridgeHistory({ ...input, utterance: "那你进去干嘛了？", session: { ...input.session!, recent: [...input.session!.recent.slice(0, -1), { ...round, deliveries }] } });
      const jin = round.deliveries.find((d) => d.speaker === JIN)!;
      const replaceJin = (patch: (d: typeof jin) => typeof jin) => round.deliveries.map((d) => d.speaker === JIN ? patch(d) : d);
      expect(make(round.deliveries).history.map((line) => line.speaker)).toEqual(["player", "npc"]);
      const withoutJin = round.deliveries.filter((d) => d.speaker !== JIN);
      const oneJin = { ...jin, to: JIN, utteranceId: "one" };
      const selfOnly = [...withoutJin, oneJin];
      expect(make(selfOnly).history).toEqual([]);
      expect(make(selfOnly).barrier?.code).toBe("no_content");
      const playerCopy = { ...oneJin, to: input.playerId, content: "foo" };
      const selfNoMemory = [...withoutJin, playerCopy, { ...oneJin, memoryId: undefined }];
      for (const order of [selfNoMemory, [...withoutJin, { ...oneJin, memoryId: undefined }, playerCopy]]) {
        expect(make(order).history).toEqual([]);
        expect(make(order).barrier?.code).toBe("missing_memory");
      }
      const actionBogus = { ...oneJin, channels: ["action"], content: undefined, memoryId: "bogus" };
      const actionSame = { ...oneJin, channels: ["action"], content: undefined };
      for (const order of [
        [...withoutJin, playerCopy, actionBogus], [...withoutJin, actionBogus, playerCopy],
        [...withoutJin, playerCopy, actionSame], [...withoutJin, actionSame, playerCopy],
      ]) {
        expect(make(order).history).toEqual([]);
        expect(make(order).barrier?.code).toBe("invalid_round");
      }
      const addressed = [...withoutJin, { ...oneJin, to: input.playerId, mode: "addressed", target: input.targetId }];
      expect(make(addressed).history.map((line) => line.speaker)).toEqual(["player", "npc"]);
      const noIdentities = { ...input, validNpcIds: undefined };
      expect(readT3BridgeHistory({ ...noIdentities, utterance: "那你进去干嘛了？" }).barrier?.code).toBe("other_speaker");
    } finally { await closeAndRemove(f, dir); }
  }, 60_000);

  it("真实 OpenRouterDecisionsClient 的序列化 body 精确两行，且不夹带第三人正文", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c6-r1-wire-"));
    const f = await boot(dir);
    const key = await mkdtemp(join(tmpdir(), "galgame-c6-r1-key-"));
    try {
      await setupT3(f);
      installMulti(f);
      await chat(f, "c6r1-wire");
      const bodies: Array<Record<string, unknown>> = [];
      const queue = [answers(hit, miss, none, supportHit), answers(miss, hit, none, supportHit)];
      const client = new OpenRouterDecisionsClient({
        keyFile: join(key, "key"), timeoutMs: 1000,
        fetchImpl: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response(JSON.stringify({ model: "virtual", answers: queue.shift() ?? t3UnchangedAnswers(), usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
        },
      });
      await writeFile(join(key, "key"), "virtual-key\n");
      f.deps.storyJudge = client;
      const first = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "是你刷了我的卡吗？", clientTurnId: "c6r1-wire-partial" });
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().result).toBe("partial");
      const second = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "那你进去干嘛了？", clientTurnId: "c6r1-wire-complete" });
      expect(second.statusCode, second.body).toBe(200);
      expect(second.json().result).toBe("complete");
      expect(bodies).toHaveLength(2);
      for (const body of bodies) {
        const state = body.state as { latest?: { lines?: Array<{ text?: string }> }; earlier?: unknown[] };
        expect(state.latest?.lines?.map((line) => line.text)).toEqual(["是你刷了我的卡吗？", "我下午只是去还书。"]);
        expect(state.earlier).toEqual([]);
        expect(JSON.stringify(state)).not.toContain(JIN_TEXT);
      }
    } finally { await closeAndRemove(f, dir); await rm(key, { recursive: true, force: true }); }
  }, 60_000);
});
