import { fileURLToPath } from "node:url";
/**
 * G1b 复审修复：
 * 1. 称呼按「接收者当时可知」生成并在投递上冻结——离场、改名、知识表变化都不会把真名或裸 id 带回来；
 * 2. 同一次发言在历史与记忆里只留一份——按身份（memoryId / 轮次+utteranceId）去重，不按正文去重。
 * 断言落在真实 ConversationHostV2 回合与 NpcAgent 实际收到的 prompt 上。
 */
import { describe, expect, it } from "vitest";
import type {
  ConversationEvent, Entity, Envelope, LlmRequest, MemoryHit, MemoryRecord, Utterance, WorldState,
} from "../../../shared/src/index.ts";
import { MockLlm } from "../../../llm/src/mock.ts";
import { DefaultArbiter } from "../arbiter.ts";
import { EventSourcedStore } from "../store.ts";
import { emptyRegistry } from "../registry.ts";
import { EventSourcedMemory } from "../memory.ts";
import { AuditGate } from "../audit.gate.ts";
import { DEFAULT_AUDIT_POLICY, NoopAudit } from "../audit.ts";
import { loadConversationPolicy, loadModes } from "./delivery.ts";
import { SceneManager, type SceneAgentPort } from "./scene.ts";
import { NpcAgent, type NpcStoryView } from "./npc-agent.ts";
import { ConversationAudit } from "./audit.ts";
import { ConversationHostV2 } from "./conversation.ts";
import { mergeMemoryEntries, ownSpeechEntries, recentOf } from "./conversation.step.ts";
import type { RecentRound } from "./conversation-snapshot.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const MODES = `${ROOT}content/v2/utterance-modes.json`;
const POLICY = `${ROOT}content/v2/conversation-policy.json`;
const ROOM = "room_chat";
const ROOM_B = "room_other";
const PLR = "plr_self";
const LIN = "npc_lin";
const MA = "npc_ma";
const GATE = "loc_library";

function entity(id: string, kind: Entity["kind"], name: string): Entity {
  return { id, kind, name, attrs: {}, tags: [], origin: "seed", canon: true, status: "active", createdAt: 0, updatedAt: 0 };
}
function env(seq: number, type: string, payload: unknown, roomId = ROOM): Envelope {
  return { v: 1, id: `evt_${seq}`, roomId, seq, ts: seq, actorId: "system", type, payload };
}
const sceneAgent: SceneAgentPort = {
  describe: async ({ locName }) => `开场：${locName}`,
  summarize: async ({ trigger }) => `场景更新（${trigger}）`,
};
const SILENT = JSON.stringify({ kind: "silent", reason: "这一轮不插话" });
const speak = (id: string, patch: Partial<Utterance> = {}): string =>
  JSON.stringify({ kind: "speak", utterance: { id, mode: "broadcast", ...patch } });

function seedRoom(store: EventSourcedStore, roomId = ROOM): void {
  store.append(roomId, [
    env(1, "entity.created", { entity: entity(GATE, "loc", "图书馆") }, roomId),
    env(2, "entity.created", { entity: entity(PLR, "plr", "林晓") }, roomId),
    env(3, "entity.created", { entity: entity(LIN, "npc", "林月") }, roomId),
    env(4, "entity.created", { entity: entity(MA, "npc", "马骁") }, roomId),
    env(5, "scene.changed", { locId: GATE, presentIds: [PLR, LIN, MA] }, roomId),
  ]);
}

/** 只给称呼表的剧情视图：其余分组留空，测试只关心称呼 */
function storyView(addresses: Record<string, string>): NpcStoryView {
  return { premise: [{ text: "案情基础" }], addresses, known: [], suspects: [], unknown: [], withheld: [], witnessed: [] };
}

interface HostOpts {
  handler?: (req: LlmRequest) => string;
  story?: (state: Readonly<WorldState>, npcId: string) => NpcStoryView | undefined;
}

async function makeHost(store: EventSourcedStore, opts: HostOpts = {}) {
  const registry = emptyRegistry();
  const memory = new EventSourcedMemory();
  const arbiter = new DefaultArbiter({ store, registry, memories: memory });
  const modes = await loadModes(MODES);
  const policy = await loadConversationPolicy(POLICY);
  const llm = new MockLlm({ handler: opts.handler ?? (() => SILENT) });
  const gate = new AuditGate({ arbiter, store, registry, audit: new NoopAudit(), policy: DEFAULT_AUDIT_POLICY });
  const host = new ConversationHostV2({
    store, arbiter, registry, memory, modes, policy,
    scene: new SceneManager(sceneAgent, () => 1000),
    npc: new NpcAgent({ llm, modes, policy, ...(opts.story ? { story: opts.story } : {}) }),
    audit: new ConversationAudit(new NoopAudit(), DEFAULT_AUDIT_POLICY, gate),
    now: () => 1000,
  });
  return { host, llm, memory };
}

async function collect(it: AsyncIterable<ConversationEvent>): Promise<ConversationEvent[]> {
  const out: ConversationEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

function promptsOf(llm: MockLlm, npcId: string, from = 0): string[] {
  return llm.requests.slice(from).filter((r) => r.actorId === npcId).map((r) => r.messages.map((m) => `${m.role}:\n${m.content}`).join("\n\n")); // 与生产请求同源：分层消息按 role 拼成一段
}
function lastPrompt(llm: MockLlm, npcId: string): string {
  const list = promptsOf(llm, npcId);
  expect(list.length, `${npcId} 应有调用`).toBeGreaterThan(0);
  return list[list.length - 1]!;
}
function historySection(prompt: string): string {
  const start = prompt.lastIndexOf("【更早的对话｜");
  const end = prompt.lastIndexOf("【这一轮｜");
  expect(start, prompt).toBeGreaterThanOrEqual(0);
  expect(end, prompt).toBeGreaterThan(start);
  return prompt.slice(start, end);
}
function thisRound(prompt: string): string {
  const start = prompt.lastIndexOf("【这一轮｜");
  expect(start, prompt).toBeGreaterThanOrEqual(0);
  return prompt.slice(start);
}
function memoryLines(prompt: string): string[] {
  const start = prompt.lastIndexOf("【记忆｜");
  const end = prompt.lastIndexOf("【更早的对话｜");
  expect(start, prompt).toBeGreaterThanOrEqual(0);
  expect(end, prompt).toBeGreaterThan(start);
  return prompt.slice(start, end).split("\n").filter((l) => l.startsWith("- ["));
}
function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function delivery(over: Partial<RecentRound["deliveries"][number]>): RecentRound["deliveries"][number] {
  return { to: LIN, speaker: LIN, utteranceId: "u", mode: "broadcast", channels: ["content"], ...over };
}
function hit(id: string, content: string, tags: string[] = ["dialogue", "broadcast"]): MemoryHit {
  const record: MemoryRecord = {
    id, roomId: ROOM, ownerId: LIN, content, tags, salience: 3, about: [], visibility: "private",
    tier: "short", turn: 100, createdAt: 0,
  };
  return { record, score: 1 };
}

describe("G1b 称呼：接收者当时可知的称呼，生成时冻结", () => {
  it("剧情视角：当轮只给各自知识表里的称呼；后续轮、离场、改名都不改写已发生的行", async () => {
    const store = new EventSourcedStore({ worldId: "w1", locId: GATE });
    seedRoom(store);
    // 林月一开始不知道马骁的名字；马骁认识林月。
    let linKnowsMa = false;
    const { host, llm } = await makeHost(store, {
      story: (_state, npcId) => npcId === LIN
        ? storyView({ [PLR]: "新同学", [LIN]: "你", [MA]: linKnowsMa ? "马骁" : "那位同学" })
        : npcId === MA
          ? storyView({ [PLR]: "新同学", [LIN]: "林馆员", [MA]: "你" })
          : undefined,
      handler: (req) => (req.actorId === MA ? speak("m1", { mode: "addressed", target: "新同学", content: "回你一句" }) : SILENT),
    });
    const s = await host.open({ roomId: ROOM, participants: [PLR, LIN, MA] });

    // 第 1 轮：玩家点名马骁。
    await collect(host.run(s.id, {
      clientTurnId: "t1",
      utterance: { id: "p1", speaker: PLR, mode: "addressed", target: MA, content: "只对你说" },
    }));
    const lin1 = lastPrompt(llm, LIN);
    expect(thisRound(lin1)).toContain("玩家 → 那位同学（你是旁听");
    expect(thisRound(lin1)).toContain("提示：这句话是对 那位同学 说的");
    expect(lin1).not.toContain("马骁");
    const ma1 = lastPrompt(llm, MA);
    expect(thisRound(ma1)).toContain("玩家 → 你（");
    expect(ma1).not.toContain("林晓");

    // 第 2 轮：林月现在知道马骁的名字了，但第 1 轮的行必须保持"当时可知"的称呼。
    linKnowsMa = true;
    await collect(host.run(s.id, {
      clientTurnId: "t2",
      utterance: { id: "p2", speaker: PLR, mode: "broadcast", content: "继续" },
    }));
    const lin2 = lastPrompt(llm, LIN);
    const linHistory = historySection(lin2);
    expect(linHistory).toContain("第1轮 玩家 → 那位同学（你是旁听");
    expect(linHistory).toContain("提示：这句话是对 那位同学 说的");
    expect(linHistory).not.toContain("第1轮 玩家 → 马骁");
    expect(lin2).toContain("- 马骁（NPC）"); // 当前在场者用新称呼
    expect(lin2).not.toContain("林晓");
    // 马骁自己的历史：自己说的话指向玩家，用的是马骁对玩家的称呼。
    const maHistory = historySection(lastPrompt(llm, MA));
    expect(maHistory).toContain("第1轮 玩家 → 你（");
    expect(JSON.parse(maHistory.split("\n").find((line) => line.startsWith("{"))!)).toMatchObject({
      turn: 1, kind: "speak", utterance: { target: "新同学", content: "回你一句" },
    }); // G2：本人已提交的那句是 assistant

    // 第 3 轮：马骁离场——历史不能退化成裸 id。
    store.append(ROOM, [env(store.seq(ROOM) + 1, "scene.changed", { locId: GATE, presentIds: [PLR, LIN] })]);
    await collect(host.run(s.id, {
      clientTurnId: "t3",
      utterance: { id: "p3", speaker: PLR, mode: "broadcast", content: "他走了" },
    }));
    const lin3 = lastPrompt(llm, LIN);
    expect(historySection(lin3)).toContain("第1轮 玩家 → 那位同学（你是旁听");
    expect(historySection(lin3)).not.toContain(MA);

    // 第 4 轮：马骁改名——已发生的行仍用当时的名字。
    store.append(ROOM, [env(store.seq(ROOM) + 1, "entity.updated", { entity: entity(MA, "npc", "马小骁") })]);
    await collect(host.run(s.id, {
      clientTurnId: "t4",
      utterance: { id: "p4", speaker: PLR, mode: "broadcast", content: "还有吗" },
    }));
    const lin4 = lastPrompt(llm, LIN);
    expect(historySection(lin4)).toContain("第1轮 玩家 → 那位同学（你是旁听");
    expect(historySection(lin4)).not.toContain("马小骁");
  });

  it("普通房间：投递时冻结真名，离场与改名后历史不退回裸 id、不跟随后来的改名", async () => {
    const store = new EventSourcedStore({ worldId: "w1", locId: GATE });
    seedRoom(store);
    const { host, llm } = await makeHost(store);
    const s = await host.open({ roomId: ROOM, participants: [PLR, LIN, MA] });

    await collect(host.run(s.id, {
      clientTurnId: "g1",
      utterance: { id: "p1", speaker: PLR, mode: "addressed", target: MA, content: "只对你说" },
    }));
    const lin1 = lastPrompt(llm, LIN);
    expect(thisRound(lin1)).toContain("玩家 → 马骁（你是旁听");
    expect(thisRound(lin1)).toContain("提示：这句话是对 马骁 说的");

    store.append(ROOM, [env(store.seq(ROOM) + 1, "scene.changed", { locId: GATE, presentIds: [PLR, LIN] })]);
    store.append(ROOM, [env(store.seq(ROOM) + 1, "entity.updated", { entity: entity(MA, "npc", "马小骁") })]);
    await collect(host.run(s.id, {
      clientTurnId: "g2",
      utterance: { id: "p2", speaker: PLR, mode: "broadcast", content: "他走了" },
    }));
    const history = historySection(lastPrompt(llm, LIN));
    expect(history).toContain("第1轮 玩家 → 马骁（你是旁听");
    expect(history).toContain("提示：这句话是对 马骁 说的");
    expect(history).not.toContain(MA);
    expect(history).not.toContain("马小骁");
  });

  it("落盘失败后重试成功：标签与记忆身份都在（不靠重试时的在场名单）", async () => {
    class FailOnceStore extends EventSourcedStore {
      fail = true;
      override async flush(roomId: string): Promise<void> {
        if (this.fail) {
          this.fail = false;
          throw new Error("disk temporarily unavailable");
        }
        await super.flush(roomId);
      }
    }
    const store = new FailOnceStore({ worldId: "w1", locId: GATE });
    seedRoom(store);
    const { host, llm } = await makeHost(store, {
      story: (_state, npcId) => npcId === LIN
        ? storyView({ [PLR]: "新同学", [LIN]: "你", [MA]: "那位同学" })
        : npcId === MA ? storyView({ [PLR]: "新同学", [LIN]: "林馆员", [MA]: "你" }) : undefined,
    });
    const s = await host.open({ roomId: ROOM, participants: [PLR, LIN, MA] });
    const input = {
      clientTurnId: "retry-1",
      utterance: { id: "p1", speaker: PLR, mode: "addressed" as const, target: MA, content: "只对你说" },
    };
    const first = await collect(host.run(s.id, input));
    expect(first.some((e) => e.type === "conversation.error" && e.code === "E_STORE_FAULT")).toBe(true);
    expect(recentOf(s)).toHaveLength(0); // 未提交的历史不进上下文

    const callsBeforeRetry = llm.calls;
    const retry = await collect(host.run(s.id, input));
    expect(retry.some((e) => e.type === "conversation.committed")).toBe(true);
    expect(llm.calls).toBe(callsBeforeRetry); // 重试只补落盘，不再调模型
    const round = recentOf(s);
    expect(round).toHaveLength(1);
    expect(round[0]!.deliveries.every((d) => typeof d.memoryId === "string" && d.memoryId.startsWith("mem_"))).toBe(true);
    expect(round[0]!.deliveries.find((d) => d.to === LIN)).toMatchObject({ speakerLabel: "新同学", targetLabel: "那位同学" });

    await collect(host.run(s.id, {
      clientTurnId: "retry-2",
      utterance: { id: "p2", speaker: PLR, mode: "broadcast", content: "继续" },
    }));
    const linHistory = historySection(lastPrompt(llm, LIN));
    expect(linHistory).toContain("第1轮 玩家 → 那位同学（你是旁听");
    expect(linHistory).toContain("提示：这句话是对 那位同学 说的");
  });
});

describe("G1b 去重：同一次发言只留一份，独立同文都保留", () => {
  it("ownSpeechEntries：同一次的多份副本算一条；不同轮的同文各算一条；别人的话不算", () => {
    const rounds: RecentRound[] = [
      { turn: 1, deliveries: [
        delivery({ to: LIN, memoryId: "m1", content: "收到。" }),
        delivery({ to: MA, memoryId: "m1", content: "收到。" }),
        delivery({ to: PLR, memoryId: "m1", content: "收到。" }),
        delivery({ to: LIN, speaker: MA, utteranceId: "x", memoryId: "m_other", content: "收到。" }),
      ] },
      { turn: 2, deliveries: [delivery({ to: LIN, utteranceId: "u2", memoryId: "m2", content: "收到。" })] },
    ];
    const entries = ownSpeechEntries(rounds, LIN);
    expect(entries.map((e) => e.id)).toEqual(["m1", "m2"]);
    expect(entries.map((e) => e.content)).toEqual(["收到。", "收到。"]);

    // 旧副本没有 memoryId：同一轮里的副本按「轮次+utteranceId」合并，不同轮的同文不合并。
    const legacy: RecentRound[] = [
      { turn: 1, deliveries: [
        delivery({ to: LIN, utteranceId: "u1", content: "收到。" }),
        delivery({ to: MA, utteranceId: "u1", content: "收到。" }),
      ] },
      { turn: 2, deliveries: [delivery({ to: LIN, utteranceId: "u2", content: "收到。" })] },
    ];
    expect(ownSpeechEntries(legacy, LIN).map((e) => e.content)).toEqual(["收到。", "收到。"]);
  });

  it("mergeMemoryEntries：只按记录 id 去重；正文相同但不是同一条的召回一律保留", () => {
    const own = [{ id: "m1", content: "收到。", line: "- [第1天] 你说过：收到。", tags: ["dialogue"] }];
    const recalled = [
      { id: "m1", content: "收到。", line: "- [第1天] 你说过：收到。", tags: ["dialogue"] },
      { id: "m2", content: "收到。", line: "- [第1天] 你说过：收到。", tags: ["dialogue"] },
      { id: "m3", content: "收到。", line: "- [第1天] 收到。", tags: ["story", "核对"] },
    ];
    expect(mergeMemoryEntries(own, recalled).map((e) => e.id)).toEqual(["m1", "m2", "m3"]);

    // 旧副本没有 id：无法证明是同一条，就都留着。
    const legacyOwn = [{ content: "收到。", line: "- [第1天] 你说过：收到。", tags: [] }];
    expect(mergeMemoryEntries(legacyOwn, recalled).map((e) => e.id)).toEqual([undefined, "m1", "m2", "m3"]);
  });

  it("宿主：同一句台词在第 1、2、7、8 轮各说一次，窗口外的两轮各自作为独立记忆保留（不因同文被删）", async () => {
    const store = new EventSourcedStore({ worldId: "w1", locId: GATE });
    seedRoom(store);
    let current = 0;
    const { host, llm } = await makeHost(store, {
      handler: (req) => (req.actorId === MA && [1, 2, 7, 8].includes(current) ? speak("m", { mode: "addressed", target: PLR, content: "收到。" }) : SILENT),
    });
    const s = await host.open({ roomId: ROOM, participants: [PLR, LIN, MA] });
    // 第 9 轮发问时，历史窗口是第 3–8 轮（最近 6 个已提交回合）：第 7、8 轮在历史里，第 1、2 轮已经掉出窗口。
    for (let i = 1; i <= 9; i++) {
      current = i;
      await collect(host.run(s.id, {
        clientTurnId: `same-${i}`,
        utterance: { id: `p${i}`, speaker: PLR, mode: "broadcast", content: `第${i}轮` },
      }));
    }
    const ma9 = lastPrompt(llm, MA);
    expect(count(historySection(ma9), "收到。")).toBe(2); // 第 7、8 轮在窗口里
    expect(memoryLines(ma9).filter((l) => l.includes("收到。"))).toHaveLength(2); // 第 1、2 轮
    expect(count(ma9, "收到。")).toBe(4);
  });

  it("宿主：两个房间同 id 同文互不串（记忆身份带房间）", async () => {
    const store = new EventSourcedStore({ worldId: "w1", locId: GATE });
    seedRoom(store);
    seedRoom(store, ROOM_B);
    const { host, llm } = await makeHost(store, {
      handler: (req) => (req.actorId === MA ? speak("m", { content: "收到。" }) : SILENT),
    });
    const a = await host.open({ roomId: ROOM, participants: [PLR, LIN, MA] });
    const b = await host.open({ roomId: ROOM_B, participants: [PLR, LIN, MA] });
    const input = (content: string) => ({ clientTurnId: "same-turn", utterance: { id: "p1", speaker: PLR, mode: "broadcast" as const, content } });
    await collect(host.run(a.id, input("甲房间的话")));
    await collect(host.run(b.id, input("乙房间的话")));

    const from = llm.calls;
    await collect(host.run(a.id, { clientTurnId: "same-turn-2", utterance: { id: "p2", speaker: PLR, mode: "broadcast", content: "甲房间第二句" } }));
    const maA = lastPrompt(llm, MA);
    expect(promptsOf(llm, MA, from)).toHaveLength(1);
    expect(historySection(maA)).toContain("甲房间的话");
    expect(maA).not.toContain("乙房间的话");
    const ids = new Set(recentOf(a).flatMap((r) => r.deliveries.map((d) => d.memoryId)));
    const idsB = new Set(recentOf(b).flatMap((r) => r.deliveries.map((d) => d.memoryId)));
    expect(ids.size).toBeGreaterThan(0);
    for (const id of ids) expect(idsB.has(id)).toBe(false);
  });
});
