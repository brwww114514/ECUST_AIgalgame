import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type {
  ApplyOptions, ConversationEvent, Entity, Envelope, LlmRequest, Proposal, RoomId, Utterance,
} from "../../../shared/src/index.ts";
import { MockLlm } from "../../../llm/src/mock.ts";
import { DefaultArbiter } from "../arbiter.ts";
import { EventSourcedStore } from "../store.ts";
import { emptyRegistry } from "../registry.ts";
import { EventSourcedMemory } from "../memory.ts";
import { AuditGate } from "../audit.gate.ts";
import {
  DEFAULT_AUDIT_POLICY, NoopAudit, type AuditInput, type AuditPort, type AuditVerdict,
} from "../audit.ts";
import { loadConversationPolicy, loadModes } from "./delivery.ts";
import { SceneManager, type SceneAgentPort } from "./scene.ts";
import { NpcAgent } from "./npc-agent.ts";
import { ConversationAudit } from "./audit.ts";
import { ConversationHostV2 } from "./conversation.ts";
import { TalkBudget } from "./talk-budget.ts";
import type {
  AutoStoryFinalizeInput, AutoStoryFinalizeResult, AutoStoryPlan, AutoStoryPort,
  AutoStoryPrepareInput, AutoStoryPrepareResult,
} from "./auto-story.ts";
import type { NpcStoryView } from "./npc-view.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const ROOM = "room_g4a";
const PLR = "plr_g4a";
const MA = "npc_g4a_ma";
const JIN = "npc_g4a_jin";
const GATE = "loc_g4a";
const MARK = "AUTO_STORY_MARK";
const CANDIDATE_MARK = "AUTO_STORY_CANDIDATE";
const ASK: Utterance = { id: "utt_p", speaker: PLR, mode: "addressed", target: MA, content: "你下午去哪了？" };

function entity(id: string, kind: Entity["kind"], name: string): Entity {
  return { id, kind, name, attrs: {}, tags: [], origin: "seed", canon: true, status: "active", createdAt: 0, updatedAt: 0 };
}
function env(seq: number, type: string, payload: unknown): Envelope {
  return { v: 1, id: `evt_${seq}`, roomId: ROOM, seq, ts: seq, actorId: "system", type, payload };
}
const speak = (id: string, patch: Record<string, unknown> = {}): string =>
  JSON.stringify({ kind: "speak", utterance: { id, mode: "addressed", target: PLR, content: "目标发言", ...patch } });
const rawSpeak = (patch: Record<string, unknown>): string =>
  JSON.stringify({ kind: "speak", utterance: { id: "raw", speaker: MA, mode: "addressed", target: PLR, content: "目标发言", ...patch } });
const think = (): string => JSON.stringify({ kind: "think", mental: { thought: "先观察", salience: 3 } });
const STORY: NpcStoryView = {
  premise: [{ text: MARK }], known: [], suspects: [], unknown: [], withheld: [], witnessed: [],
};
const CANDIDATE_STORY: NpcStoryView = { ...STORY, premise: [{ text: CANDIDATE_MARK }] };
const PERMIT_STORY: NpcStoryView = { ...STORY, permitCandidate: CANDIDATE_STORY };
const PLAN = (targetId = MA, story = STORY): AutoStoryPlan => ({ targetId, plan: { kind: "test" }, story });

class TestArbiter extends DefaultArbiter {
  failOnce?: "E_STORE_FAULT" | "E_PRECONDITION";
  applies = 0;
  override async apply(roomId: RoomId, ops: Proposal[], cause: Envelope, opts: ApplyOptions = {}) {
    this.applies += 1;
    if (this.failOnce) {
      const code = this.failOnce;
      this.failOnce = undefined;
      return { ok: false, mode: "atomic" as const, seq: 0, applied: [], rejected: [], events: [], error: { code, message: "forced" } };
    }
    return super.apply(roomId, ops, cause, opts);
  }
}

class TestAudit implements AuditPort {
  readonly blocked = new Set<string>();
  readonly offline = new Set<string>();
  async review(input: AuditInput): Promise<AuditVerdict> {
    if (this.offline.has(input.actorId)) throw new Error("audit offline");
    if (this.blocked.has(input.actorId)) return { allow: false, categories: ["violence"], severity: 3, reason: "blocked" };
    return { allow: true, categories: [], severity: 0, reason: "ok" };
  }
}

class TestPort implements AutoStoryPort {
  readonly prepares: AutoStoryPrepareInput[] = [];
  readonly finalizes: AutoStoryFinalizeInput[] = [];
  prepareResult: AutoStoryPrepareResult = { kind: "plan", plan: PLAN() };
  finalizeResult: AutoStoryFinalizeResult = { kind: "none" };
  prepareError?: Error;
  finalizeError?: Error;
  async prepare(input: AutoStoryPrepareInput): Promise<AutoStoryPrepareResult> {
    this.prepares.push(input);
    if (this.prepareError) throw this.prepareError;
    return this.prepareResult;
  }
  async finalize(input: AutoStoryFinalizeInput): Promise<AutoStoryFinalizeResult> {
    this.finalizes.push(input);
    if (this.finalizeError) throw this.finalizeError;
    return this.finalizeResult;
  }
}

const sceneAgent: SceneAgentPort = {
  describe: async ({ locName }) => `开场：${locName}`,
  summarize: async ({ trigger }) => `场景更新（${trigger}）`,
};

async function setup(opts: { port?: TestPort; audit?: AuditPort; handler?: (req: LlmRequest) => string; failOnce?: TestArbiter["failOnce"] } = {}) {
  const store = new EventSourcedStore({ worldId: "w1", locId: GATE });
  store.append(ROOM, [
    env(1, "entity.created", { entity: entity(GATE, "loc", "食堂") }),
    env(2, "entity.created", { entity: entity(PLR, "plr", "我") }),
    env(3, "entity.created", { entity: entity(MA, "npc", "陈默") }),
    env(4, "entity.created", { entity: entity(JIN, "npc", "林静") }),
    env(5, "scene.changed", { locId: GATE, presentIds: [PLR, MA, JIN] }),
  ]);
  const registry = emptyRegistry();
  const memory = new EventSourcedMemory();
  const arbiter = new TestArbiter({ store, registry, memories: memory });
  if (opts.failOnce) arbiter.failOnce = opts.failOnce;
  const modes = await loadModes(`${ROOT}content/v2/utterance-modes.json`);
  const policy = await loadConversationPolicy(`${ROOT}content/v2/conversation-policy.json`);
  const auditPort = opts.audit ?? new NoopAudit();
  const llm = new MockLlm({ handler: opts.handler ?? ((req) => req.actorId === MA ? speak("auto", { action: "点头" }) : think()) });
  const gate = new AuditGate({ arbiter, store, registry, audit: auditPort, policy: DEFAULT_AUDIT_POLICY });
  const budget = new TalkBudget(policy, () => 1000);
  const host = new ConversationHostV2({
    store, arbiter, registry, memory, modes, policy,
    scene: new SceneManager(sceneAgent, () => 1000),
    npc: new NpcAgent({ llm, modes, policy }),
    audit: new ConversationAudit(auditPort, DEFAULT_AUDIT_POLICY, gate),
    budget,
    ...(opts.port ? { autoStory: opts.port } : {}),
  });
  const session = await host.open({ roomId: ROOM, participants: [PLR, MA, JIN] });
  return { host, session, arbiter, budget, llm, memory, port: opts.port };
}

async function collect(it: AsyncIterable<ConversationEvent>): Promise<ConversationEvent[]> {
  const out: ConversationEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

const utterances = (events: readonly ConversationEvent[]) =>
  events.flatMap((e) => e.type === "conversation.utterance" ? [e.delivery] : []);
const committed = (events: readonly ConversationEvent[]) =>
  events.find((e) => e.type === "conversation.committed");

describe("G4-A AutoStoryPort：真实 Host/NpcAgent/审核/Arbiter", () => {
  it("先审后判：玩家审核被拒时 prepare/finalize 0 次", async () => {
    const audit = new TestAudit();
    audit.blocked.add(PLR);
    const port = new TestPort();
    const { host, session } = await setup({ port, audit });
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-audit-player", utterance: ASK }));
    expect(port.prepares).toHaveLength(0);
    expect(port.finalizes).toHaveLength(0);
    expect(committed(events)).toBeUndefined();
  });

  it("多 NPC 只 prepare 一次；目标 prompt 有候选，旁听没有", async () => {
    const port = new TestPort();
    const { host, session, llm, arbiter } = await setup({ port });
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-once", utterance: ASK }));
    expect(port.prepares).toHaveLength(1);
    expect(port.prepares[0]!.utterance.content).toBe(ASK.content);
    expect(port.prepares[0]!.deliveries.some((d) => d.speaker === PLR && d.to === MA)).toBe(true);
    expect(port.finalizes).toHaveLength(1);
    expect(arbiter.applies).toBe(1);
    const prompt = (id: string) => (llm.requests.find((r) => r.actorId === id)?.messages ?? []).map((m) => m.content).join("\n");
    expect(prompt(MA)).toContain(MARK);
    expect(prompt(JIN)).not.toContain(MARK);
    expect(utterances(events).some((d) => d.speaker === MA && d.to === PLR && d.content === "目标发言")).toBe(true);
  });

  it("plan.targetId 与实际直问对象不一致：不注入、不 finalize", async () => {
    const port = new TestPort();
    port.prepareResult = { kind: "plan", plan: PLAN(JIN) };
    port.finalizeResult = { kind: "commit", proposals: [{ op: "attr.set", args: { entityId: PLR, key: "x.g4a", value: 1 } }] };
    const { host, session, llm } = await setup({ port });
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-mismatch", utterance: ASK }));
    expect(port.prepares).toHaveLength(1);
    expect(port.finalizes).toHaveLength(0);
    const prompt = (llm.requests.find((r) => r.actorId === MA)?.messages ?? []).map((m) => m.content).join("\n");
    expect(prompt).not.toContain(MARK);
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(true);
    expect((committed(events) as { proposals?: Proposal[] }).proposals ?? []).not.toContainEqual(expect.objectContaining({ op: "attr.set" }));
  });

  it("finalize commit：目标回复与剧情 Proposal 同一次 apply 提交", async () => {
    const port = new TestPort();
    port.finalizeResult = {
      kind: "commit",
      proposals: [{ op: "attr.set", args: { entityId: PLR, key: "x.g4a", value: 1 }, by: "story.test", reason: "g4a" }],
    };
    const { host, session, arbiter, memory } = await setup({ port });
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-commit", utterance: ASK }));
    const hit = committed(events);
    expect(hit?.type).toBe("conversation.committed");
    if (hit?.type !== "conversation.committed") return;
    expect(hit.proposals).toContainEqual(expect.objectContaining({ op: "attr.set" }));
    expect(utterances(events).some((d) => d.speaker === MA && d.content === "目标发言")).toBe(true);
    expect(arbiter.applies).toBe(1);
    expect(port.finalizes[0]!.deliveries.every((d) => d.to === PLR)).toBe(true);
    expect(port.finalizes[0]!.deliveries.some((d) => d.speaker === MA && d.content === "目标发言")).toBe(true);
    expect(port.finalizes[0]!.deliveries.some((d) => d.action === "点头")).toBe(true);
    expect(memory.all(ROOM).some((r) => r.content.includes("目标发言"))).toBe(true);
    const recent = (session as unknown as { recent?: { deliveries: { speaker: string; to: string; content?: string }[] }[] }).recent ?? [];
    expect(recent.some((round) => round.deliveries.some((d) => d.speaker === MA && d.to === PLR && d.content === "目标发言"))).toBe(true);
  });

  it("目标回复不是公开单一回玩家（dm/换人/广播/action-only）时整段 veto，不 finalize/不发布", async () => {
    const cases: [string, string][] = [
      ["dm", rawSpeak({ mode: "dm", target: JIN, content: "只给林静的秘密" })],
      ["换人", rawSpeak({ mode: "addressed", target: JIN, content: "对林静说" })],
      ["广播", rawSpeak({ mode: "broadcast", target: undefined, content: "对所有人说" })],
      ["action-only", rawSpeak({ mode: "signal", target: PLR, content: undefined, action: "微微偏了下头" })],
    ];
    for (const [name, raw] of cases) {
      const port = new TestPort();
      port.finalizeResult = { kind: "commit", proposals: [{ op: "attr.set", args: { entityId: PLR, key: "x.g4a", value: 1 } }] };
      const { host, session } = await setup({ port, handler: (req) => req.actorId === MA ? raw : think() });
      const events = await collect(host.run(session.id, { clientTurnId: `g4a-invalid-${name}`, utterance: ASK }));
      expect(port.prepares, name).toHaveLength(1);
      expect(port.finalizes, name).toHaveLength(0);
      expect(utterances(events).some((d) => d.speaker === MA), name).toBe(false);
      expect((committed(events) as { proposals?: Proposal[] }).proposals ?? [], name)
        .not.toContainEqual(expect.objectContaining({ op: "attr.set" }));
    }
  });

  it("permitCandidate 走 permitGate；none/空 commit 不发布授权台词，非许可 none 可发布", async () => {
    const run = async (finalizeResult: AutoStoryFinalizeResult, story: NpcStoryView) => {
      const port = new TestPort();
      port.prepareResult = { kind: "plan", plan: PLAN(MA, story) };
      port.finalizeResult = finalizeResult;
      const result = await setup({ port, handler: (req) => req.actorId === MA ? speak("ma", { content: "正式台词" }) : think() });
      const events = await collect(result.host.run(result.session.id, { clientTurnId: `g4a-permit-${Math.random()}`, utterance: ASK }));
      return { ...result, events, port };
    };
    const proposal: Proposal = { op: "attr.set", args: { entityId: PLR, key: "x.g4a", value: 1 } };
    const permitted = await run({ kind: "commit", proposals: [proposal] }, PERMIT_STORY);
    const prompt = (permitted.llm.requests.find((r) => r.actorId === MA)?.messages ?? []).map((m) => m.content).join("\n");
    expect(prompt).toContain(CANDIDATE_MARK);
    expect(utterances(permitted.events).some((d) => d.speaker === MA && d.content === "正式台词")).toBe(true);
    expect(permitted.port.finalizes[0]!.deliveries.every((d) => d.to === PLR)).toBe(true);
    expect((committed(permitted.events) as { proposals?: Proposal[] }).proposals ?? []).toContainEqual(proposal);

    const noProposal = await run({ kind: "none" }, PERMIT_STORY);
    expect(utterances(noProposal.events).some((d) => d.speaker === MA)).toBe(false);
    expect((committed(noProposal.events) as { proposals?: Proposal[] }).proposals ?? []).not.toContainEqual(expect.objectContaining({ op: "attr.set" }));

    const emptyCommit = await run({ kind: "commit", proposals: [] }, PERMIT_STORY);
    expect(utterances(emptyCommit.events).some((d) => d.speaker === MA)).toBe(false);

    const nonPermitNone = await run({ kind: "none" }, STORY);
    expect(utterances(nonPermitNone.events).some((d) => d.speaker === MA && d.content === "正式台词")).toBe(true);
  });

  it("目标 think：不发布心理/不推进，finalize 0 次", async () => {
    const port = new TestPort();
    port.finalizeResult = { kind: "commit", proposals: [{ op: "attr.set", args: { entityId: PLR, key: "x.g4a", value: 1 } }] };
    const { host, session, arbiter } = await setup({
      port,
      handler: (req) => req.actorId === MA ? think() : speak("other"),
    });
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-think", utterance: ASK }));
    expect(port.finalizes).toHaveLength(0);
    expect(events.some((e) => e.type === "conversation.mental" && e.actorId === MA)).toBe(false);
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    expect(committed(events)?.type).toBe("conversation.committed");
    expect((committed(events) as { proposals?: Proposal[] }).proposals ?? []).not.toContainEqual(expect.objectContaining({ op: "attr.set" }));
    expect(arbiter.applies).toBe(1);
  });

  it("目标审核拒绝：不发布目标、不推进", async () => {
    const port = new TestPort();
    port.finalizeResult = { kind: "commit", proposals: [{ op: "attr.set", args: { entityId: PLR, key: "x.g4a", value: 1 } }] };
    const audit = new TestAudit();
    audit.blocked.add(MA);
    const { host, session } = await setup({ port, audit });
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-audit-target", utterance: ASK }));
    expect(port.finalizes).toHaveLength(0);
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    expect((committed(events) as { proposals?: Proposal[] }).proposals ?? []).not.toContainEqual(expect.objectContaining({ op: "attr.set" }));
  });

  it("finalize veto：已审核通过的目标候选整段丢弃，不占冷却", async () => {
    const port = new TestPort();
    port.finalizeResult = { kind: "veto" };
    const { host, session, budget } = await setup({ port });
    const spy = vi.spyOn(budget, "recordSent");
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-veto", utterance: ASK }));
    expect(port.finalizes).toHaveLength(1);
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    expect(spy).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    expect(committed(events)?.type).toBe("conversation.committed");
  });

  it("finalize 抛错 fail closed：目标无输出；其他 NPC 正常提交", async () => {
    const port = new TestPort();
    port.finalizeError = new Error("finalize down");
    port.finalizeResult = { kind: "commit", proposals: [{ op: "attr.set", args: { entityId: PLR, key: "x.g4a", value: 1 } }] };
    const { host, session } = await setup({ port, handler: () => speak("other") });
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-finalize-error", utterance: ASK }));
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    expect(utterances(events).some((d) => d.speaker === JIN)).toBe(true);
    expect(committed(events)?.type).toBe("conversation.committed");
  });

  it("prepare 异常/不可用：安全普通对话，不 finalize", async () => {
    const port = new TestPort();
    port.prepareError = new Error("judge down");
    const { host, session } = await setup({ port });
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-prepare-error", utterance: ASK }));
    expect(port.prepares).toHaveLength(1);
    expect(port.finalizes).toHaveLength(0);
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(true);
  });

  it("广播/私聊/direct message 在 prepare 前被引擎资格门拒绝：0 判、0 剧情", async () => {
    const port = new TestPort();
    port.finalizeResult = { kind: "commit", proposals: [{ op: "attr.set", args: { entityId: PLR, key: "x.g4a", value: 1 } }] };
    const { host, session } = await setup({ port });
    const broadcast = await collect(host.run(session.id, {
      clientTurnId: "g4a-broadcast",
      utterance: { ...ASK, id: "utt_b", mode: "broadcast", target: undefined },
    }));
    const whisper = await collect(host.run(session.id, {
      clientTurnId: "g4a-whisper",
      utterance: { ...ASK, id: "utt_w", mode: "whisper", target: MA, action: "附耳说了几句" },
    }));
    const dm = await collect(host.run(session.id, {
      clientTurnId: "g4a-dm",
      utterance: { ...ASK, id: "utt_dm", mode: "dm", target: MA },
    }));
    expect(port.prepares).toHaveLength(0);
    expect(port.finalizes).toHaveLength(0);
    for (const events of [broadcast, whisper, dm]) {
      expect((committed(events) as { proposals?: Proposal[] }).proposals ?? []).not.toContainEqual(expect.objectContaining({ op: "attr.set" }));
    }
  });

  it("同 ID 成功重放：prepare/finalize 仍各 1 次，无重复目标回复", async () => {
    const port = new TestPort();
    const { host, session } = await setup({ port });
    const first = await collect(host.run(session.id, { clientTurnId: "g4a-replay", utterance: ASK }));
    const second = await collect(host.run(session.id, { clientTurnId: "g4a-replay", utterance: ASK }));
    expect(port.prepares).toHaveLength(1);
    expect(port.finalizes).toHaveLength(1);
    expect(utterances(second).filter((d) => d.speaker === MA && d.to === PLR)).toHaveLength(1);
    expect(committed(second)?.type).toBe("conversation.committed");
    expect(first.length).toBeGreaterThan(0);
  });

  it("提交冲突：无幽灵目标输出/奖励；同 ID 重放不重判", async () => {
    const port = new TestPort();
    port.finalizeResult = { kind: "commit", proposals: [{ op: "attr.set", args: { entityId: PLR, key: "x.g4a", value: 1 } }] };
    const { host, session, budget } = await setup({ port, failOnce: "E_PRECONDITION" });
    const spy = vi.spyOn(budget, "recordSent");
    const first = await collect(host.run(session.id, { clientTurnId: "g4a-conflict", utterance: ASK }));
    expect(committed(first)).toBeUndefined();
    expect(utterances(first).some((d) => d.speaker === MA)).toBe(false);
    expect(spy).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    const second = await collect(host.run(session.id, { clientTurnId: "g4a-conflict", utterance: ASK }));
    expect(port.prepares).toHaveLength(1);
    expect(port.finalizes).toHaveLength(1);
    expect(utterances(second).some((d) => d.speaker === MA)).toBe(false);
  });

  it("存储失败重试：复用已审核候选，不重新 prepare/finalize", async () => {
    const port = new TestPort();
    port.finalizeResult = { kind: "commit", proposals: [{ op: "attr.set", args: { entityId: PLR, key: "x.g4a", value: 1 } }] };
    const { host, session, budget } = await setup({ port, failOnce: "E_STORE_FAULT" });
    const spy = vi.spyOn(budget, "recordSent");
    const first = await collect(host.run(session.id, { clientTurnId: "g4a-store-retry", utterance: ASK }));
    expect(committed(first)).toBeUndefined();
    expect(utterances(first).some((d) => d.speaker === MA)).toBe(false);
    expect(spy).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    const second = await collect(host.run(session.id, { clientTurnId: "g4a-store-retry", utterance: ASK }));
    expect(port.prepares).toHaveLength(1);
    expect(port.finalizes).toHaveLength(1);
    expect(utterances(second).some((d) => d.speaker === MA)).toBe(true);
    expect(committed(second)?.type).toBe("conversation.committed");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(ROOM, MA, "scene");
    const third = await collect(host.run(session.id, { clientTurnId: "g4a-store-retry", utterance: ASK }));
    expect(committed(third)?.type).toBe("conversation.committed");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("无 port 旧路径不变", async () => {
    const { host, session } = await setup();
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-legacy", utterance: ASK }));
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(true);
    expect(committed(events)?.type).toBe("conversation.committed");
    expect(events.some((e) => e.type === "conversation.error")).toBe(false);
  });

  it("目标 mayCall 被拒：不 prepare/finalize，不记目标 call/sent", async () => {
    const port = new TestPort();
    const { host, session, budget, llm } = await setup({ port });
    vi.spyOn(budget, "mayCall").mockImplementation((_roomId, npcId) => npcId === MA ? "call-cap" : "ok");
    const recordCall = vi.spyOn(budget, "recordCall");
    const recordSent = vi.spyOn(budget, "recordSent");
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-maycall-denied", utterance: ASK }));
    expect(port.prepares).toHaveLength(0);
    expect(port.finalizes).toHaveLength(0);
    expect(llm.requests.some((r) => r.actorId === MA)).toBe(false);
    expect(recordCall).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    expect(recordSent).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    expect(committed(events)?.type).toBe("conversation.committed");
  });

  it("目标 canSpeak 被拒：不 prepare/finalize，不记目标 call/sent", async () => {
    const port = new TestPort();
    const { host, session, budget, llm } = await setup({ port });
    vi.spyOn(budget, "canSpeak").mockImplementation((_roomId, npcId) => npcId === MA ? "min-interval" : "ok");
    const recordCall = vi.spyOn(budget, "recordCall");
    const recordSent = vi.spyOn(budget, "recordSent");
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-canspeak-denied", utterance: ASK }));
    expect(port.prepares).toHaveLength(0);
    expect(port.finalizes).toHaveLength(0);
    expect(llm.requests.some((r) => r.actorId === MA)).toBe(false);
    expect(recordCall).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    expect(recordSent).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    expect(committed(events)?.type).toBe("conversation.committed");
  });

  it("仅旁人被拒不影响目标：目标照常 prepare/finalize 并只记一次", async () => {
    const port = new TestPort();
    const { host, session, budget, llm } = await setup({ port });
    vi.spyOn(budget, "canSpeak").mockImplementation((_roomId, npcId) => npcId === JIN ? "hour-cap" : "ok");
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-other-denied", utterance: ASK }));
    expect(port.prepares).toHaveLength(1);
    expect(port.finalizes).toHaveLength(1);
    expect(llm.requests.some((r) => r.actorId === JIN)).toBe(false);
    expect(llm.requests.some((r) => r.actorId === MA)).toBe(true);
    expect(utterances(events).some((d) => d.speaker === MA && d.to === PLR && d.content === "目标发言")).toBe(true);
    expect(committed(events)?.type).toBe("conversation.committed");
  });

  it("正常一轮只规划一次：目标 call/sent 各记一次", async () => {
    const port = new TestPort();
    const { host, session, budget } = await setup({ port });
    const mayCall = vi.spyOn(budget, "mayCall");
    const recordCall = vi.spyOn(budget, "recordCall");
    const recordSent = vi.spyOn(budget, "recordSent");
    const events = await collect(host.run(session.id, { clientTurnId: "g4a-metering", utterance: ASK }));
    expect(port.prepares).toHaveLength(1);
    expect(port.finalizes).toHaveLength(1);
    expect(mayCall.mock.calls.filter(([, npcId]) => npcId === MA)).toHaveLength(1);
    expect(recordCall).toHaveBeenCalledTimes(2);
    expect(recordCall).toHaveBeenCalledWith(ROOM, MA, "scene");
    expect(recordSent).toHaveBeenCalledTimes(1);
    expect(recordSent).toHaveBeenCalledWith(ROOM, MA, "scene");
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(true);
    expect(committed(events)?.type).toBe("conversation.committed");
  });
});
