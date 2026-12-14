/**
 * G3.2b-C2a-R1 精简回归：真实临时房 HTTP/host/EventLog 的派生副本。
 * 只在本进程内改副本；不读外部抓包、不写临时 fixture 到仓库。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  boot, setupT3, post, verify, prepare, apply, events, closeAndRemove,
  answers, hit, miss, none, supportHit, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { transitionCandidate } from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import { isT3CandidateQuestions, t3UnchangedAnswers } from "./closed-stacks-t3-test-answers.ts";
import type { T3BridgeInput, T3BridgeResult } from "./story-t3-bridge.ts";
import { readT3BridgeHistory } from "./story-t3-bridge.ts";
import { readT3BridgeSource } from "./story-t3-bridge-source.ts";

const LOC = "loc_canteen";

function installModel(f: Fx, content: string | null = "我下午只是去还书。"): void {
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const actor = String((req as { actorId?: unknown }).actorId ?? T3_TARGET_ID);
    const silent = actor !== T3_TARGET_ID || content === null;
    const raw = JSON.stringify(silent
      ? { kind: "silent" }
      : { kind: "speak", utterance: { mode: "broadcast", content } });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
}

async function chat(f: Fx, content: string, id: string): Promise<void> {
  const res = await post(f, `${f.path}/conversation`, {
    actorId: f.actorId, clientTurnId: id,
    utterance: { id: `utt_${id}`, mode: "addressed", target: T3_TARGET_ID, content },
  });
  expect(res.statusCode, res.body).toBe(200);
}

async function realInput(f: Fx, utterance = "那你进去做什么？"): Promise<T3BridgeInput> {
  const source = await readT3BridgeSource(f.deps, {
    roomId: f.roomId, playerId: f.actorId, targetId: T3_TARGET_ID, locationId: LOC,
  });
  expect(source.ok, JSON.stringify(source)).toBe(true);
  if (!source.ok) throw new Error(source.code);
  return { ...source.input, utterance };
}

function bridge(input: T3BridgeInput): T3BridgeResult {
  return readT3BridgeHistory(input);
}

function withLastRound(input: T3BridgeInput, mutate: (round: T3BridgeInput["session"] extends infer _ ? NonNullable<T3BridgeInput["session"]>["recent"][number] : never) => T3BridgeInput["session"] extends infer _ ? NonNullable<T3BridgeInput["session"]>["recent"][number] : never): T3BridgeInput {
  const session = input.session!;
  const recent = session.recent.map((round, index) => index === session.recent.length - 1 ? mutate(round) : round);
  return { ...input, session: { ...session, recent } };
}

function reversed(input: T3BridgeInput): T3BridgeInput {
  return withLastRound(input, (round) => ({ ...round, deliveries: [...round.deliveries].reverse() }));
}

function targetCopies(input: T3BridgeInput): T3BridgeInput["session"] extends infer _ ? NonNullable<T3BridgeInput["session"]>["recent"][number]["deliveries"] : never {
  return input.session!.recent.at(-1)!.deliveries.filter((delivery) => delivery.speaker === T3_TARGET_ID);
}

function mutateTargetVisible(input: T3BridgeInput, patch: { mode?: string; content?: string }): T3BridgeInput {
  return withLastRound(input, (round) => ({
    ...round,
    deliveries: round.deliveries.map((delivery) =>
      delivery.speaker === T3_TARGET_ID && delivery.to === input.playerId && delivery.channels.includes("content")
        ? { ...delivery, ...patch }
        : delivery),
  }));
}

describe("G3.2b-C2a-R1 回归（真实房副本）", () => {
  it("R1-1 同一发言所有副本一致：反转不改变结论；私有玩家可见副本不能借公开副本过闸", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2a-r1-copies-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installModel(f);
      await chat(f, "你下午是不是用我的卡进了侧门？", "r1-copies");
      const base = await realInput(f);
      expect(bridge(base).barrier).toBeNull();
      expect(bridge(reversed(base)).history).toEqual(bridge(base).history);

      const privateVisible = mutateTargetVisible(base, { mode: "dm" });
      expect(bridge(privateVisible).history).toEqual([]);
      expect(bridge(reversed(privateVisible)).history).toEqual([]);

      const privateEavesdropper = withLastRound(base, (round) => ({
        ...round,
        deliveries: round.deliveries.map((delivery) =>
          delivery.speaker === T3_TARGET_ID && delivery.to === "npc_closed_jin" && delivery.channels.includes("content")
            ? { ...delivery, mode: "dm" }
            : delivery),
      }));
      expect(bridge(privateEavesdropper).history).toEqual([]);
      expect(bridge(reversed(privateEavesdropper)).history).toEqual([]);

      const inconsistent = mutateTargetVisible(base, { content: "这句只出现在玩家副本里。" });
      expect(bridge(inconsistent).history).toEqual([]);
      expect(bridge(reversed(inconsistent)).history).toEqual([]);

      const playerInconsistent = withLastRound(base, (round) => ({
        ...round,
        deliveries: round.deliveries.map((delivery) =>
          delivery.speaker === base.playerId && delivery.to === T3_TARGET_ID && delivery.channels.includes("content")
            ? { ...delivery, content: "玩家副本与目标副本不一致。" }
            : delivery),
      }));
      expect(bridge(playerInconsistent).history).toEqual([]);
      expect(bridge(reversed(playerInconsistent)).history).toEqual([]);

      const duplicateRecipient = withLastRound(base, (round) => {
        const visible = round.deliveries.find((delivery) =>
          delivery.speaker === T3_TARGET_ID && delivery.to === base.playerId && delivery.channels.includes("content"))!;
        return { ...round, deliveries: [...round.deliveries, { ...visible }] };
      });
      expect(bridge(duplicateRecipient).history).toEqual([]);

      const broadcastTargets = withLastRound(base, (round) => ({
        ...round,
        deliveries: round.deliveries.map((delivery) =>
          delivery.speaker === T3_TARGET_ID && delivery.mode === "broadcast"
            ? { ...delivery, target: delivery.to }
            : delivery),
      }));
      expect(bridge(broadcastTargets).barrier).toBeNull();
      expect(bridge(broadcastTargets).history).toHaveLength(2);

      // 合法旁听副本（老赵）与 broadcast 回应保持可判。
      expect(targetCopies(base).some((delivery) => delivery.to === "npc_closed_jin")).toBe(true);
      expect(bridge(base).history).toHaveLength(2);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("R1-1b 陈默沉默只保留玩家问句；玩家目标副本被改成广播则两侧都不进历史", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2a-r1-silent-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installModel(f);
      await chat(f, "你下午是不是用我的卡进了侧门？", "r1-bad-player");
      const replyBase = await realInput(f);

      installModel(f, null);
      await chat(f, "你只要听着。", "r1-silent");
      const silent = await realInput(f);
      expect(bridge(silent).barrier).toBeNull();
      expect(bridge(silent).history).toHaveLength(1);
      expect(bridge(silent).history[0]!.speaker).toBe("player");

      const badPlayerSide = withLastRound(replyBase, (round) => ({
        ...round,
        deliveries: round.deliveries.map((delivery) =>
          delivery.speaker === replyBase.playerId && delivery.to === T3_TARGET_ID
            ? { ...delivery, mode: "broadcast", ...(delivery.target ? { target: undefined } : {}) }
            : delivery),
      }));
      expect(bridge(badPlayerSide).history).toEqual([]);
      expect(bridge(reversed(badPlayerSide)).history).toEqual([]);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("R1-2 旧问卡 + 吃饭回复同 cause 也不能跨过 84 回执/86 新玩家轮", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2a-r1-interval-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installModel(f);
      await chat(f, "你下午是不是用我的卡进了侧门？", "r1-old-card");
      await chat(f, "先去吃饭吧。", "r1-food");
      const base = await realInput(f);
      const rounds = base.session!.recent;
      const oldPlayer = rounds[0]!.deliveries.filter((delivery) => delivery.speaker === base.playerId);
      const foodRound = rounds.at(-1)!;
      const foodTarget = foodRound.deliveries.filter((delivery) => delivery.speaker === T3_TARGET_ID);
      const targetMemoryId = foodTarget.find((delivery) => delivery.channels.includes("content"))!.memoryId!;
      const oldMemory = base.events.find((event) => {
        if (event.type !== "memory.written") return false;
        const payload = event.payload as Record<string, unknown>;
        return payload.ownerId === base.playerId && payload.tags instanceof Object &&
          Array.isArray(payload.tags) && payload.tags.includes("dialogue");
      })!;
      const oldCause = oldMemory.causedBy!;
      const eventsWithSameCause = base.events.map((event) => {
        const payload = event.payload as Record<string, unknown>;
        return event.type === "memory.written" && payload.memoryId === targetMemoryId
          ? { ...event, causedBy: oldCause }
          : event;
      });
      const fabricated: T3BridgeInput = {
        ...base,
        events: eventsWithSameCause,
        session: {
          ...base.session!,
          recent: [{ turn: foodRound.turn, deliveries: [...oldPlayer, ...foodTarget] }],
        },
      };
      expect(bridge(fabricated).history).toEqual([]);
      expect(bridge(fabricated).barrier).not.toBeNull();

      const withScene = {
        ...fabricated,
        events: fabricated.events.map((event) => event.seq === 85
          ? { ...event, type: "scene.changed", payload: { locId: LOC, presentIds: [f.actorId, T3_TARGET_ID, "npc_closed_jin"] } }
          : event),
      };
      expect(bridge(withScene).history).toEqual([]);
      expect(bridge(withScene).barrier).not.toBeNull();

      const duplicateSeq = { ...fabricated, events: [...fabricated.events, fabricated.events.find((event) => event.seq === 87)!] };
      expect(bridge(duplicateSeq).history).toEqual([]);

      const foreignRoom = {
        ...fabricated,
        events: fabricated.events.map((event) => event.seq === 81 ? { ...event, roomId: "room_other" } : event),
      };
      expect(bridge(foreignRoom).history).toEqual([]);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 90_000);

  it("R1-2c 玩家句与回应之间夹入 scene 必须清空，而不是拿最新记忆当同一提交", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2a-r1-scene-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installModel(f);
      await chat(f, "你下午是不是用我的卡进了侧门？", "r1-scene");
      const base = await realInput(f);
      const playerMemory = base.events.find((event) => event.type === "memory.written" &&
        (event.payload as Record<string, unknown>).ownerId === base.playerId &&
        Array.isArray((event.payload as Record<string, unknown>).tags) &&
        ((event.payload as Record<string, unknown>).tags as unknown[]).includes("dialogue"))!;
      const responseMemory = base.events.find((event) => event.type === "memory.written" &&
        (event.payload as Record<string, unknown>).ownerId === T3_TARGET_ID &&
        Array.isArray((event.payload as Record<string, unknown>).tags) &&
        ((event.payload as Record<string, unknown>).tags as unknown[]).includes("dialogue"))!;
      const sceneSeq = responseMemory.seq;
      const movedResponse = { ...responseMemory, seq: sceneSeq + 1 };
      const scene = {
        seq: sceneSeq, type: "scene.changed" as const, causedBy: "evt_map_travel_scene",
        actorId: base.playerId, roomId: base.roomId, ts: responseMemory.ts,
        payload: { locId: LOC, presentIds: [base.playerId, T3_TARGET_ID, "npc_closed_jin"] },
      };
      const events = base.events
        .filter((event) => event.seq !== playerMemory.seq && event.seq !== responseMemory.seq && event.seq !== sceneSeq + 1)
        .concat([playerMemory, scene, movedResponse] as typeof base.events)
        .sort((a, b) => a.seq - b.seq);
      const withScene: T3BridgeInput = { ...base, currentSeq: movedResponse.seq, events };
      const result = bridge(withScene);
      expect(result.history).toEqual([]);
      expect(result.barrier?.code).toBe("latest_scene");
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("R1-2b 对话区间缺 seq 不能静默通过；正常末尾 sim_lease 不要求末项是 memory", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2a-r1-seq-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installModel(f);
      await chat(f, "你下午是不是用我的卡进了侧门？", "r1-seq");
      const base = await realInput(f);
      expect(bridge(base).barrier).toBeNull();
      expect(base.events.at(-1)?.type).not.toBe("memory.written");

      await chat(f, "先去吃饭吧。", "r1-seq-food");
      const food = await realInput(f);
      const rounds = food.session!.recent;
      const oldPlayer = rounds[0]!.deliveries.filter((delivery) => delivery.speaker === food.playerId);
      const foodRound = rounds.at(-1)!;
      const foodTarget = foodRound.deliveries.filter((delivery) => delivery.speaker === T3_TARGET_ID);
      const oldPlayerSeq = oldPlayer.find((delivery) => delivery.memoryId)!.memoryId!;
      const oldPlayerEvent = food.events.find((event) => (event.payload as Record<string, unknown>).memoryId === oldPlayerSeq)!;
      const targetMemoryId = foodTarget.find((delivery) => delivery.channels.includes("content"))!.memoryId!;
      const targetEvent = food.events.find((event) => (event.payload as Record<string, unknown>).memoryId === targetMemoryId)!;
      const fabricated: T3BridgeInput = {
        ...food,
        events: food.events.filter((event) => event.seq === oldPlayerEvent.seq || event.seq === targetEvent.seq),
        session: {
          ...food.session!,
          recent: [{ turn: foodRound.turn, deliveries: [...oldPlayer, ...foodTarget] }],
        },
      };
      const missing = fabricated;
      expect(bridge(missing).history).toEqual([]);
      expect(bridge(missing).barrier).not.toBeNull();
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("R1-3 T21 语义反序：先问进入目的再追问卡，latest=卡且 earlier 空", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2a-r1-order-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installModel(f);
      await chat(f, "你下午进去做什么？", "r1-purpose");
      await chat(f, "你下午是不是用我的卡进了侧门？", "r1-card");
      const result = bridge(await realInput(f));
      expect(result.barrier).toBeNull();
      expect(result.history).toHaveLength(2);
      expect(result.history[0]!.text).toBe("你下午是不是用我的卡进了侧门？");
      expect(result.history.some((line) => line.text === "你下午进去做什么？")).toBe(false);
      expect(result.history).toHaveLength(2);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("R1-4 同 ID 真实 HTTP 重放后 bridge 不变；C1 partial 为真实 apply + typed lookup，不冒充 HTTP", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c2a-r1-replay-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installModel(f);
      await chat(f, "你下午是不是用我的卡进了侧门？", "r1-replay-chat");
      f.deps.storyJudge = {
        decide: async (_context: Record<string, unknown>, questions: Record<string, unknown>) =>
          isT3CandidateQuestions(questions)
            ? { answers: t3UnchangedAnswers() }
            : { answers: { verdict: { choice: "reject", probabilities: { accept: 0 } }, complete: 0 } },
      };
      const payload = { step: "t3", target: T3_TARGET_ID, text: "陈默，你下午到底做什么去了？", clientTurnId: "r1-replay-verify" };
      const first = await verify(f, payload);
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json()).toMatchObject({ result: "unchanged", accepted: false });
      const count = (await events(f)).length;
      expect(bridge(await realInput(f)).history).toEqual([]);
      expect(bridge(await realInput(f)).barrier?.code).toBe("latest_verify");
      const replay = await verify(f, payload);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json()).toMatchObject({ result: "unchanged", accepted: false, replay: true });
      expect((await events(f)).length).toBe(count);
      expect(bridge(await realInput(f)).barrier?.code).toBe("latest_verify");

      const partial = transitionCandidate("", answers(hit, miss, none, supportHit));
      expect(partial.result).toBe("partial");
      const prepared = await prepare(f, "", partial, "r1-replay-c1-partial");
      expect((await apply(f, prepared)).ok).toBe(true);
      // 这是 C1 的真实 apply + typed lookup 路径，不是 /story/verify 的 HTTP 接线。
      expect(bridge(await realInput(f)).barrier?.detail).toContain("v2_partial");
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 90_000);
});
