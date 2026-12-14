import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AttrDef, ConversationEvent, Entity, Envelope, Proposal, RoomId, Utterance,
} from "../../../shared/src/index.ts";
import { MockLlm } from "../../../llm/src/mock.ts";
import { DefaultArbiter, type ArbiterApplyOptions } from "../arbiter.ts";
import { FileStore } from "../store.ts";
import { JsonRegistry } from "../registry.ts";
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
import { createRestrictedWriteAuthority } from "../restricted-writes.ts";
import type {
  AutoStoryFinalizeInput, AutoStoryFinalizeResult, AutoStoryPort, AutoStoryPrepareInput,
  AutoStoryPrepareResult, AutoStorySettleInput, AutoStorySettleResult,
} from "./auto-story.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const ROOM = "room_g4c2a";
const ROOM2 = "room_g4c2a_other";
const PLR = "plr_g4c2a";
const MA = "npc_g4c2a_ma";
const JIN = "npc_g4c2a_jin";
const GATE = "loc_g4c2a";
const ASK: Utterance = { id: "utt_g4c2a", speaker: PLR, mode: "addressed", target: MA, content: "你下午去哪了？" };

const ATTRS: AttrDef[] = [
  { key: "test_pending", type: "string", scope: ["plr"], visibility: "secret", display: { label: "pending" }, writableBy: "dialogue.speak" },
  { key: "test_restricted", type: "string", scope: ["plr", "npc"], visibility: "secret", display: { label: "restricted" }, writableBy: "other.cause" },
  { key: "test_restricted_num", type: "number", scope: ["plr", "npc"], visibility: "secret", display: { label: "restrictedNum" }, writableBy: "other.cause" },
  { key: "test_receipt", type: "string", scope: ["plr"], visibility: "secret", display: { label: "receipt" }, writableBy: "dialogue.speak" },
];

function entity(id: string, kind: Entity["kind"], name: string): Entity {
  return {
    id, kind, name, attrs: {}, tags: [], origin: "seed", canon: true, status: "active", createdAt: 0, updatedAt: 0,
  };
}

function env(roomId: string, seq: number, type: string, payload: unknown): Envelope {
  return { v: 1, id: `evt_${roomId}_${seq}`, roomId, seq, ts: seq, actorId: "system", type, payload };
}

async function seedRoom(store: FileStore, roomId: string): Promise<void> {
  await store.append(roomId, [
    env(roomId, 1, "entity.created", { entity: entity(GATE, "loc", "食堂") }),
    env(roomId, 2, "entity.created", { entity: entity(PLR, "plr", "我") }),
    env(roomId, 3, "entity.created", { entity: entity(MA, "npc", "陈默") }),
    env(roomId, 4, "entity.created", { entity: entity(JIN, "npc", "林静") }),
    env(roomId, 5, "scene.changed", { locId: GATE, presentIds: [PLR, MA, JIN] }),
  ]);
}

const sceneAgent: SceneAgentPort = {
  describe: async ({ locName }) => `开场：${locName}`,
  summarize: async ({ trigger }) => `场景更新（${trigger}）`,
};

class TestArbiter extends DefaultArbiter {
  failCommitOnce?: "E_PRECONDITION" | "E_STORE_FAULT";
  applies = 0;
  lastCommit?: { ops: Proposal[]; cause: Envelope; opts: ArbiterApplyOptions };
  override async apply(roomId: RoomId, ops: Proposal[], cause: Envelope, opts: ArbiterApplyOptions = {}) {
    this.applies += 1;
    if (this.failCommitOnce && cause.id.startsWith("evt_conv_")) {
      this.lastCommit = { ops: [...ops], cause, opts };
      const code = this.failCommitOnce;
      this.failCommitOnce = undefined;
      return {
        ok: false, mode: "atomic" as const, seq: 0, applied: [], rejected: [], events: [],
        error: { code, message: "forced" },
      };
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

type SettleMode =
  | "ok" | "throw" | "none" | "proposals" | "wrong_token" | "clone_token" | "stale_token"
  | "empty_receipt" | "extra" | "multi_receipt" | "restricted_receipt" | "mutate"
  | "wrong_receipt_value" | "wrong_receipt_key" | "wrong_receipt_entity" | "wrong_receipt_op";

interface PortControl {
  finalizeResult?: AutoStoryFinalizeResult;
  finalizeMode?: "atomic" | "none" | "veto" | "throw";
  settleMode?: SettleMode;
  staleToken?: object;
  reserve?: boolean;
  noSettle?: boolean;
  omitExpectedReceipt?: boolean;
  mutateReservation?: "replace" | "delete" | "state" | "state-inplace" | "seq";
  settleMutate?: "utterance" | "reservation";
}

class AtomicPort implements AutoStoryPort {
  prepares = 0;
  readonly finalizes: AutoStoryFinalizeInput[] = [];
  readonly settles: AutoStorySettleInput[] = [];
  lastToken?: object;
  businessRef?: Proposal[];
  constructor(
    private readonly deps: { store: FileStore; arbiter: TestArbiter },
    readonly control: PortControl,
  ) {}

  private receipt(): Proposal {
    return {
      op: "attr.set", args: { entityId: PLR, key: "test_receipt", value: "receipt" },
      by: "test.auto", reason: "receipt",
    };
  }

  private async prepareWithReservation(input: AutoStoryPrepareInput): Promise<AutoStoryPrepareResult> {
    const expectedSeq = await this.deps.store.load(input.roomId);
    const cause: Envelope = {
      v: 1, id: `evt_pending_${input.clientTurnId}`, roomId: input.roomId, seq: expectedSeq + 1,
      ts: 1000 + expectedSeq, actorId: PLR, type: "dialogue.speak", payload: {},
    };
    const applied = await this.deps.arbiter.apply(input.roomId, [
      { op: "attr.set", args: { entityId: PLR, key: "test_pending", value: "p" } },
    ], cause, { expectedSeq });
    if (!applied.ok) return { kind: "skip" };
    const after = await this.deps.store.snapshot(input.roomId);
    return {
      kind: "plan",
      plan: {
        targetId: MA, plan: { test: true },
        reservation: { expectedSeq, state: after, advance: 1 },
      },
    };
  }

  async prepare(input: AutoStoryPrepareInput): Promise<AutoStoryPrepareResult> {
    this.prepares += 1;
    if (this.control.reserve === false) return { kind: "plan", plan: { targetId: MA, plan: { test: true } } };
    return this.prepareWithReservation(input);
  }

  async finalize(input: AutoStoryFinalizeInput): Promise<AutoStoryFinalizeResult> {
    this.finalizes.push(input);
    if (this.control.mutateReservation && input.plan.reservation) {
      if (this.control.mutateReservation === "delete") {
        delete (input.plan as { reservation?: unknown }).reservation;
      } else if (this.control.mutateReservation === "replace") {
        (input.plan as { reservation?: unknown }).reservation = { ...input.plan.reservation };
      } else if (this.control.mutateReservation === "state") {
        (input.plan.reservation as { state: unknown }).state = structuredClone(input.plan.reservation.state);
      } else if (this.control.mutateReservation === "state-inplace") {
        ((input.plan.reservation.state as unknown as { clock: { tick: number } }).clock).tick += 1;
      } else {
        (input.plan.reservation as { expectedSeq: number }).expectedSeq += 1;
      }
    }
    const mode = this.control.finalizeMode ?? "atomic";
    if (mode === "throw") throw new Error("finalize down");
    if (mode === "none") return { kind: "none" };
    if (mode === "veto") return { kind: "veto" };
    const result = this.control.finalizeResult ?? {
      kind: "atomic" as const,
      proposals: [
        { op: "attr.set", args: { entityId: PLR, key: "test_restricted", value: "business" }, by: "test.auto", reason: "business" },
        {
          op: "memory.write",
          args: { ownerId: MA, content: "auto private fact", tags: ["auto"], salience: 80, visibility: "private", about: [PLR] },
          by: "test.auto", reason: "npc private",
        },
      ],
      expectedReceipt: this.receipt(),
    };
    if (result.kind === "atomic" && this.control.omitExpectedReceipt) {
      const { expectedReceipt: _drop, ...withoutReceipt } = result;
      return withoutReceipt as AutoStoryFinalizeResult;
    }
    if (result.kind === "atomic" && result.expectedReceipt === undefined) {
      return { ...result, expectedReceipt: this.receipt() } as AutoStoryFinalizeResult;
    }
    if (result.kind === "atomic") this.businessRef = result.proposals as Proposal[];
    return result;
  }

  async settle(input: AutoStorySettleInput): Promise<AutoStorySettleResult> {
    this.settles.push(input);
    if (!input.atomic) return { kind: "none" };
    const token = input.atomic.token;
    this.lastToken = token;
    if (this.control.settleMutate === "utterance") {
      input.utterance.content += "（异步改）";
    } else if (this.control.settleMutate === "reservation" && input.plan.reservation) {
      (input.plan.reservation as { expectedSeq: number }).expectedSeq += 1;
    }
    const mode = this.control.settleMode ?? "ok";
    const receipt = this.receipt();
    if (mode === "throw") throw new Error("settle down");
    if (mode === "none") return { kind: "none" };
    if (mode === "proposals") return { kind: "proposals", proposals: [receipt] };
    if (mode === "wrong_token") return { kind: "atomic_receipt", token: {}, receipt };
    if (mode === "clone_token") return { kind: "atomic_receipt", token: structuredClone(token!), receipt };
    if (mode === "stale_token") return { kind: "atomic_receipt", token: this.control.staleToken ?? {}, receipt };
    if (mode === "empty_receipt") return { kind: "atomic_receipt", token: token!, receipt: null as never };
    if (mode === "extra") {
      return { kind: "atomic_receipt", token: token!, receipt, proposals: [receipt] } as AutoStorySettleResult;
    }
    if (mode === "multi_receipt") {
      return { kind: "atomic_receipt", token: token!, receipt: [receipt, receipt] as never };
    }
    if (mode === "restricted_receipt") {
      return {
        kind: "atomic_receipt", token: token!,
        receipt: { op: "attr.set", args: { entityId: PLR, key: "test_restricted", value: "forged" } },
      };
    }
    if (mode === "wrong_receipt_value") {
      return {
        kind: "atomic_receipt", token: token!,
        receipt: { op: "attr.set", args: { entityId: PLR, key: "test_receipt", value: "wrong" }, by: "test.auto", reason: "receipt" },
      };
    }
    if (mode === "wrong_receipt_key") {
      return {
        kind: "atomic_receipt", token: token!,
        receipt: { op: "attr.set", args: { entityId: PLR, key: "test_restricted", value: "receipt" }, by: "test.auto", reason: "receipt" },
      };
    }
    if (mode === "wrong_receipt_entity") {
      return {
        kind: "atomic_receipt", token: token!,
        receipt: { op: "attr.set", args: { entityId: MA, key: "test_receipt", value: "receipt" }, by: "test.auto", reason: "receipt" },
      };
    }
    if (mode === "wrong_receipt_op") {
      return {
        kind: "atomic_receipt", token: token!,
        receipt: { op: "entity.update", args: { entityId: PLR, key: "test_receipt", value: "receipt" }, by: "test.auto", reason: "receipt" },
      };
    }
    if (mode === "mutate" && this.businessRef) {
      (this.businessRef[0]!.args as { value?: unknown }).value = "FORGED";
    }
    return { kind: "atomic_receipt", token: token!, receipt };
  }
}

interface Fx {
  dataDir: string;
  store: FileStore;
  arbiter: TestArbiter;
  host: ConversationHostV2;
  session: Awaited<ReturnType<ConversationHostV2["open"]>>;
  memory: EventSourcedMemory;
  budget: TalkBudget;
  port: AtomicPort;
  llm: MockLlm;
  close: () => Promise<void>;
}

let fx: Fx | undefined;

afterEach(async () => {
  if (fx) await fx.close();
  fx = undefined;
});

async function setup(opts: {
  port?: PortControl;
  audit?: AuditPort;
  handler?: (req: { actorId?: string }) => string;
  twoRooms?: boolean;
} = {}): Promise<Fx> {
  const dataDir = await mkdtemp(join(tmpdir(), "g4-c2a-engine-"));
  const store = new FileStore(dataDir, { worldId: "w1", locId: GATE });
  await seedRoom(store, ROOM);
  if (opts.twoRooms) await seedRoom(store, ROOM2);
  const registry = new JsonRegistry({ attrs: ATTRS });
  const memory = new EventSourcedMemory();
  const arbiter = new TestArbiter({ store, registry, memories: memory });
  const modes = await loadModes(`${ROOT}content/v2/utterance-modes.json`);
  const policy = await loadConversationPolicy(`${ROOT}content/v2/conversation-policy.json`);
  const auditPort = opts.audit ?? new NoopAudit();
  const llm = new MockLlm({
    handler: opts.handler ?? ((req: { actorId?: string }) => req.actorId === MA
      ? JSON.stringify({ kind: "speak", utterance: { id: "auto", mode: "addressed", target: PLR, content: "目标发言", action: "点头" } })
      : JSON.stringify({ kind: "think", mental: { thought: "先观察", salience: 3 } })),
  });
  const gate = new AuditGate({ arbiter, store, registry, audit: auditPort, policy: DEFAULT_AUDIT_POLICY });
  const budget = new TalkBudget(policy, () => 1000);
  const port = new AtomicPort({ store, arbiter }, opts.port ?? {});
  if (opts.port?.noSettle) (port as unknown as { settle?: unknown }).settle = undefined;
  const host = new ConversationHostV2({
    store, arbiter, registry, memory, modes, policy,
    scene: new SceneManager(sceneAgent, () => 1000),
    npc: new NpcAgent({ llm, modes, policy }),
    audit: new ConversationAudit(auditPort, DEFAULT_AUDIT_POLICY, gate),
    budget,
    autoStory: port,
    now: () => 1000,
  });
  const session = await host.open({ roomId: ROOM, participants: [PLR, MA, JIN] });
  const opened = {
    dataDir, store, arbiter, host, session, memory, budget, port, llm,
    close: async () => {
      await rm(dataDir, { recursive: true, force: true });
    },
  };
  fx = opened;
  return opened;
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

describe("G4-C2a 引擎：受限授权与原子终批", () => {
  it("成功：目标台词、业务与最后回执一次 apply；pending 独立保留；NPC 私有记忆可写", async () => {
    const f = await setup();
    const sent = vi.spyOn(f.budget, "recordSent");
    const events = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-ok", utterance: ASK }));
    expect(committed(events)).toBeDefined();
    expect(utterances(events).some((d) => d.speaker === MA && d.content === "目标发言")).toBe(true);
    expect(f.port.prepares).toBe(1);
    expect(f.port.finalizes).toHaveLength(1);
    expect(f.port.settles).toHaveLength(1);
    expect(f.port.settles[0]!.atomic?.token).toBe(f.port.lastToken);
    expect(f.arbiter.applies).toBe(2);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledWith(ROOM, MA, "scene");

    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_pending).toBe("p");
    expect(state.entities[PLR]!.attrs.test_restricted).toBe("business");
    expect(state.entities[PLR]!.attrs.test_receipt).toBe("receipt");
    expect(f.memory.all(ROOM).some((m) => m.ownerId === MA && m.content === "auto private fact")).toBe(true);
    expect(f.memory.all(ROOM).some((m) => m.ownerId === MA && m.content.includes("目标发言"))).toBe(true);
    const roomEvents = await f.store.events(ROOM, 0);
    const pending = roomEvents.find((e) => e.causedBy === "evt_pending_atomic-ok");
    const final = roomEvents.filter((e) => e.causedBy === "evt_conv_atomic-ok");
    expect(pending).toBeDefined();
    expect(final.length).toBeGreaterThan(3);
    expect(final.every((e) => e.seq > pending!.seq)).toBe(true);
    expect(final[final.length - 1]!.type).toBe("attr.changed");
    expect((final[final.length - 1]!.payload as { key?: string }).key).toBe("test_receipt");
    expect(final.filter((e) => (e.payload as { key?: string }).key === "test_restricted")).toHaveLength(1);
    const recent = (f.session as unknown as { recent?: { deliveries: { speaker: string; content?: string }[] }[] }).recent ?? [];
    expect(recent.some((round) => round.deliveries.some((d) => d.speaker === MA && d.content === "目标发言"))).toBe(true);
  });

  it.each([
    "throw", "none", "proposals", "wrong_token", "clone_token", "empty_receipt", "extra", "multi_receipt",
  ] as const)("settle %s：否决目标与原业务，只提交普通对话", async (mode) => {
    const f = await setup({ port: { settleMode: mode } });
    const sent = vi.spyOn(f.budget, "recordSent");
    const events = await collect(f.host.run(f.session.id, { clientTurnId: `atomic-bad-${mode}`, utterance: ASK }));
    expect(f.port.finalizes).toHaveLength(1);
    expect(f.port.settles).toHaveLength(1);
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    expect(sent).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_pending).toBe("p");
    expect(state.entities[PLR]!.attrs.test_restricted).toBeUndefined();
    expect(state.entities[PLR]!.attrs.test_receipt).toBeUndefined();
    expect(f.memory.all(ROOM).some((m) => m.ownerId === MA && m.content === "auto private fact")).toBe(false);
    expect(f.memory.all(ROOM).some((m) => m.ownerId === MA && m.content.includes("目标发言"))).toBe(false);
    const recent = (f.session as unknown as { recent?: { deliveries: { speaker: string; content?: string }[] }[] }).recent ?? [];
    expect(recent.some((round) => round.deliveries.some((d) => d.speaker === MA))).toBe(false);
    const final = (await f.store.events(ROOM, 0)).filter((e) => e.causedBy === `evt_conv_atomic-bad-${mode}`);
    expect(final.some((e) => (e.payload as { key?: string }).key === "test_restricted")).toBe(false);
    expect(final.some((e) => (e.payload as { key?: string }).key === "test_receipt")).toBe(false);
  });

  it("终回执不等于 finalize 预绑定的 expectedReceipt：simulate 前整批拒绝", async () => {
    const f = await setup({ port: { settleMode: "restricted_receipt" } });
    const sent = vi.spyOn(f.budget, "recordSent");
    const events = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-forged-receipt", utterance: ASK }));
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    expect(sent).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_pending).toBe("p");
    expect(state.entities[PLR]!.attrs.test_restricted).toBeUndefined();
    expect(state.entities[PLR]!.attrs.test_receipt).toBeUndefined();
    const final = (await f.store.events(ROOM, 0)).filter((e) => e.causedBy === "evt_conv_atomic-forged-receipt");
    expect(final.some((e) => (e.payload as { key?: string }).key === "test_restricted")).toBe(false);
    expect(final.some((e) => (e.payload as { key?: string }).key === "test_receipt")).toBe(false);
    expect(f.memory.all(ROOM).some((m) => m.ownerId === MA)).toBe(false);
  });

  it("无 prepare reservation：atomic finalize 不得授权，目标和业务都不落", async () => {
    const f = await setup({ port: { reserve: false } });
    const sent = vi.spyOn(f.budget, "recordSent");
    const events = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-no-reservation", utterance: ASK }));
    expect(committed(events)).toBeDefined();
    expect(f.port.finalizes).toHaveLength(1);
    expect(f.port.settles).toHaveLength(0);
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    expect(sent).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_restricted).toBeUndefined();
    expect(state.entities[PLR]!.attrs.test_receipt).toBeUndefined();
    expect(f.memory.all(ROOM).some((m) => m.ownerId === MA)).toBe(false);
  });

  it.each([
    "replace", "delete", "state", "state-inplace", "seq",
  ] as const)("prepare 后改写/替换/删除 reservation（%s）：proof 失配，不授权", async (mode) => {
    const f = await setup({ port: { mutateReservation: mode } });
    const events = await collect(f.host.run(f.session.id, { clientTurnId: `atomic-reservation-${mode}`, utterance: ASK }));
    expect(committed(events)).toBeDefined();
    expect(f.port.finalizes).toHaveLength(1);
    expect(f.port.settles).toHaveLength(0);
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_restricted).toBeUndefined();
    expect(state.entities[PLR]!.attrs.test_receipt).toBeUndefined();
  });

  it("atomic finalize 缺 expectedReceipt：整批否决", async () => {
    const f = await setup({ port: { omitExpectedReceipt: true } });
    const events = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-missing-expected", utterance: ASK }));
    expect(committed(events)).toBeDefined();
    expect(f.port.settles).toHaveLength(0);
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_restricted).toBeUndefined();
    expect(state.entities[PLR]!.attrs.test_receipt).toBeUndefined();
  });

  it("atomic finalize 空业务提案：即使带 expectedReceipt 也整批否决", async () => {
    const f = await setup({
      port: {
        finalizeResult: {
          kind: "atomic", proposals: [],
          expectedReceipt: { op: "attr.set", args: { entityId: PLR, key: "test_receipt", value: "receipt" } },
        },
      },
    });
    const events = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-empty", utterance: ASK }));
    expect(committed(events)).toBeDefined();
    expect(f.port.settles).toHaveLength(0);
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_restricted).toBeUndefined();
    expect(state.entities[PLR]!.attrs.test_receipt).toBeUndefined();
  });

  it.each([
    ["attr.set", { op: "attr.set", args: { entityId: PLR, key: "test_receipt", value: "other" }, by: "x", reason: "y" }],
    ["attr.delta", { op: "attr.delta", args: { entityId: PLR, key: "test_receipt", delta: 1 } }],
  ] as const)("业务段夹带回执同键的 %s（不同值/原因）：整批否决，不发布台词/剧情", async (_name, bad) => {
    const f = await setup({
      port: {
        finalizeResult: {
          kind: "atomic", proposals: [bad as Proposal],
          expectedReceipt: {
            op: "attr.set", args: { entityId: PLR, key: "test_receipt", value: "receipt" },
            by: "test.auto", reason: "receipt",
          },
        },
      },
    });
    const events = await collect(f.host.run(f.session.id, { clientTurnId: `atomic-same-key-${_name}`, utterance: ASK }));
    expect(f.port.settles).toHaveLength(0);
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_receipt).toBeUndefined();
    expect(state.entities[PLR]!.attrs.test_restricted).toBeUndefined();
  });

  it("业务段写不同键仍正常提交，最后回执精确匹配", async () => {
    const f = await setup({
      port: {
        finalizeResult: {
          kind: "atomic",
          proposals: [{ op: "attr.set", args: { entityId: PLR, key: "test_restricted", value: "business" }, by: "test.auto", reason: "business" }],
          expectedReceipt: {
            op: "attr.set", args: { entityId: PLR, key: "test_receipt", value: "receipt" },
            by: "test.auto", reason: "receipt",
          },
        },
      },
    });
    const events = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-different-key", utterance: ASK }));
    expect(committed(events)).toBeDefined();
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(true);
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_restricted).toBe("business");
    expect(state.entities[PLR]!.attrs.test_receipt).toBe("receipt");
  });

  it("独立 authority 签发的 grant 不被真实 Arbiter 认可；随后正常回合仍成功", async () => {
    const f = await setup();
    const seq = await f.store.load(ROOM);
    const rogueGrant = createRestrictedWriteAuthority().seal({
      roomId: ROOM, causeId: "evt_conv_rogue", actorId: PLR, expectedSeq: seq,
      plan: {}, playerId: PLR, targetId: MA, clientTurnId: "rogue", requestFingerprint: "rogue",
      batch: [
        { op: "attr.set", args: { entityId: PLR, key: "test_restricted", value: "rogue" } },
        { op: "attr.set", args: { entityId: PLR, key: "test_receipt", value: "rogue" } },
      ],
      businessStart: 0, businessEnd: 0,
    });
    expect(rogueGrant).toBeDefined();
    const cause: Envelope = {
      v: 1, id: "evt_conv_rogue", roomId: ROOM, seq: seq + 1, ts: 1000,
      actorId: PLR, type: "dialogue.speak", payload: {},
    };
    const rejected = await f.arbiter.apply(ROOM, [
      { op: "attr.set", args: { entityId: PLR, key: "test_restricted", value: "rogue" } },
      { op: "attr.set", args: { entityId: PLR, key: "test_receipt", value: "rogue" } },
    ], cause, { expectedSeq: seq, restrictedWrites: rogueGrant });
    expect(rejected.ok).toBe(false);
    expect(rejected.error?.code).toBe("E_FORBIDDEN");
    expect((await f.store.load(ROOM))).toBe(seq);

    const normal = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-after-rogue", utterance: ASK }));
    expect(committed(normal)).toBeDefined();
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_restricted).toBe("business");
    expect(state.entities[PLR]!.attrs.test_receipt).toBe("receipt");
  });

  it.each([
    "wrong_receipt_value", "wrong_receipt_key", "wrong_receipt_entity", "wrong_receipt_op",
  ] as const)("终回执 %s：预期回执精确比对失败，整批不 simulate", async (mode) => {
    const f = await setup({ port: { settleMode: mode } });
    const events = await collect(f.host.run(f.session.id, { clientTurnId: `atomic-${mode}`, utterance: ASK }));
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_restricted).toBeUndefined();
    expect(state.entities[PLR]!.attrs.test_receipt).toBeUndefined();
    const final = (await f.store.events(ROOM, 0)).filter((e) => e.causedBy === `evt_conv_atomic-${mode}`);
    expect(final.some((e) => (e.payload as { key?: string }).key === "test_restricted")).toBe(false);
    expect(final.some((e) => (e.payload as { key?: string }).key === "test_receipt")).toBe(false);
  });

  it("业务提案在 finalize 后改 payload 不被采用（快照绑定）", async () => {
    const f = await setup({ port: { settleMode: "mutate" } });
    const events = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-mutate", utterance: ASK }));
    expect(committed(events)).toBeDefined();
    expect((await f.store.snapshot(ROOM)).entities[PLR]!.attrs.test_restricted).toBe("business");
    const roomEvents = await f.store.events(ROOM, 0);
    expect(JSON.stringify(roomEvents)).not.toContain("FORGED");
  });

  it.each(["utterance", "reservation"] as const)(
    "settle await 期间端口改写 %s：签发前复验失败，台词/业务/回执都不落",
    async (mode) => {
      const f = await setup({ port: { settleMutate: mode } });
      const events = await collect(f.host.run(f.session.id, { clientTurnId: `atomic-settle-mutate-${mode}`, utterance: ASK }));
      expect(f.port.settles).toHaveLength(1);
      expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
      const state = await f.store.snapshot(ROOM);
      expect(state.entities[PLR]!.attrs.test_restricted).toBeUndefined();
      expect(state.entities[PLR]!.attrs.test_receipt).toBeUndefined();
    },
  );

  it.each([
    ["blocked", { port: {} as PortControl, audit: (() => { const a = new TestAudit(); a.blocked.add(MA); return a; })() }],
    ["no-reply", { port: {}, handler: (req: { actorId?: string }) => req.actorId === MA
      ? JSON.stringify({ kind: "think", mental: { thought: "先观察", salience: 3 } })
      : JSON.stringify({ kind: "think", mental: { thought: "旁听", salience: 3 } }) }],
  ] as const)("目标 %s：不 finalize/settle，无目标/业务/回执，pending 独立保留", async (name, opts) => {
    const f = await setup(opts);
    const sent = vi.spyOn(f.budget, "recordSent");
    const events = await collect(f.host.run(f.session.id, { clientTurnId: `atomic-${name}`, utterance: ASK }));
    expect(f.port.finalizes).toHaveLength(0);
    expect(f.port.settles).toHaveLength(1);
    expect(f.port.settles[0]!.atomic).toBeUndefined();
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    expect(sent).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_pending).toBe("p");
    expect(state.entities[PLR]!.attrs.test_restricted).toBeUndefined();
    expect(state.entities[PLR]!.attrs.test_receipt).toBeUndefined();
    expect((await f.store.events(ROOM, 0)).some((e) => e.causedBy === `evt_pending_atomic-${name}`)).toBe(true);
    expect((await f.store.events(ROOM, 0)).some((e) => (e.payload as { key?: string }).key === "test_receipt")).toBe(false);
  });

  it("atomic finalize 但 port 缺 settle：目标/业务全部丢弃，pending 独立保留", async () => {
    const f = await setup({ port: { noSettle: true } });
    const sent = vi.spyOn(f.budget, "recordSent");
    const events = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-missing-settle", utterance: ASK }));
    expect(committed(events)).toBeDefined();
    expect(f.port.finalizes).toHaveLength(1);
    expect(f.port.settles).toHaveLength(0);
    expect(utterances(events).some((d) => d.speaker === MA)).toBe(false);
    expect(sent).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_pending).toBe("p");
    expect(state.entities[PLR]!.attrs.test_restricted).toBeUndefined();
    expect(state.entities[PLR]!.attrs.test_receipt).toBeUndefined();
    expect(f.memory.all(ROOM).some((m) => m.ownerId === MA && m.content === "auto private fact")).toBe(false);
  });

  it("apply 拒绝不可重试：同 ID 只返回原错误，零重判/零写入/零冷却", async () => {
    const f = await setup();
    f.arbiter.failCommitOnce = "E_PRECONDITION";
    const sent = vi.spyOn(f.budget, "recordSent");
    const first = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-reject", utterance: ASK }));
    expect(committed(first)).toBeUndefined();
    expect(utterances(first).some((d) => d.speaker === MA)).toBe(false);
    expect(sent).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    const applies = f.arbiter.applies;
    const roomEvents = await f.store.events(ROOM, 0);
    const second = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-reject", utterance: ASK }));
    expect(committed(second)).toBeUndefined();
    expect(utterances(second).some((d) => d.speaker === MA)).toBe(false);
    expect(f.arbiter.applies).toBe(applies);
    expect(f.port.prepares).toBe(1);
    expect(f.port.finalizes).toHaveLength(1);
    expect(f.port.settles).toHaveLength(1);
    expect(sent).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    expect((await f.store.events(ROOM, 0)).length).toBe(roomEvents.length);
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_restricted).toBeUndefined();
    expect(state.entities[PLR]!.attrs.test_receipt).toBeUndefined();
  });

  it("apply 拒绝后同 ID 重试：一次成功写入与一次冷却，不重判", async () => {
    const f = await setup();
    f.arbiter.failCommitOnce = "E_STORE_FAULT";
    const sent = vi.spyOn(f.budget, "recordSent");
    const first = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-retry-apply", utterance: ASK }));
    expect(committed(first)).toBeUndefined();
    expect(utterances(first).some((d) => d.speaker === MA)).toBe(false);
    expect(sent).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    expect(f.port.prepares).toBe(1);
    expect(f.port.finalizes).toHaveLength(1);
    expect(f.port.settles).toHaveLength(1);
    expect((await f.store.snapshot(ROOM)).entities[PLR]!.attrs.test_restricted).toBeUndefined();

    const second = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-retry-apply", utterance: ASK }));
    expect(committed(second)).toBeDefined();
    expect(utterances(second).filter((d) => d.speaker === MA && d.to === PLR)).toHaveLength(1);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(f.port.prepares).toBe(1);
    expect(f.port.finalizes).toHaveLength(1);
    expect(f.port.settles).toHaveLength(1);
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_restricted).toBe("business");
    expect(state.entities[PLR]!.attrs.test_receipt).toBe("receipt");
    const roomEvents = await f.store.events(ROOM, 0);
    expect(roomEvents.filter((e) => (e.payload as { key?: string }).key === "test_receipt")).toHaveLength(1);
    expect(roomEvents.filter((e) => (e.payload as { key?: string }).key === "test_restricted")).toHaveLength(1);
    const applies = f.arbiter.applies;
    const third = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-retry-apply", utterance: ASK }));
    expect(committed(third)).toBeDefined();
    expect(f.arbiter.applies).toBe(applies);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(utterances(third).filter((d) => d.speaker === MA && d.to === PLR)).toHaveLength(1);
  });

  it("封存后删回执/换序/追加/改 cause/模式/序号：simulate 前整批拒绝，原批重试仍有效", async () => {
    const f = await setup();
    f.arbiter.failCommitOnce = "E_STORE_FAULT";
    const first = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-batch-tamper", utterance: ASK }));
    expect(committed(first)).toBeUndefined();
    expect(f.port.settles).toHaveLength(1);
    const captured = f.arbiter.lastCommit!;
    const grant = captured.opts.restrictedWrites!;
    const expectedSeq = captured.opts.expectedSeq!;
    const before = (await f.store.events(ROOM, 0)).length;
    const base = captured.ops;
    const extra = { op: "attr.set", args: { entityId: PLR, key: "test_restricted", value: "extra" } } as Proposal;
    const variants: Array<{
      name: string; ops: Proposal[]; cause: Envelope; opts: ArbiterApplyOptions;
    }> = [
      { name: "drop-receipt", ops: base.slice(0, -1), cause: captured.cause, opts: { expectedSeq } },
      { name: "reorder", ops: [...base].reverse(), cause: captured.cause, opts: { expectedSeq } },
      { name: "append", ops: [...base, extra], cause: captured.cause, opts: { expectedSeq } },
      { name: "cause-type", ops: base, cause: { ...captured.cause, type: "story.verify" }, opts: { expectedSeq } },
      { name: "mode", ops: base, cause: captured.cause, opts: { expectedSeq, mode: "partial" } },
      { name: "cause-seq", ops: base, cause: { ...captured.cause, seq: captured.cause.seq + 1 }, opts: { expectedSeq } },
      { name: "expected-seq", ops: base, cause: captured.cause, opts: { expectedSeq: expectedSeq + 1 } },
    ];
    for (const variant of variants) {
      const result = await f.arbiter.apply(ROOM, variant.ops, variant.cause, {
        ...variant.opts, restrictedWrites: grant,
      });
      expect(result.ok, variant.name).toBe(false);
    }
    expect((await f.store.events(ROOM, 0)).length).toBe(before);
    expect((await f.store.snapshot(ROOM)).entities[PLR]!.attrs.test_restricted).toBeUndefined();

    const retry = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-batch-tamper", utterance: ASK }));
    expect(committed(retry)).toBeDefined();
    expect(utterances(retry).filter((d) => d.speaker === MA && d.to === PLR)).toHaveLength(1);
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_restricted).toBe("business");
    expect(state.entities[PLR]!.attrs.test_receipt).toBe("receipt");
  });

  it("flush 中断后同 ID 重试：已应用批次不重写，冷却只记一次", async () => {
    const f = await setup();
    const sent = vi.spyOn(f.budget, "recordSent");
    vi.spyOn(f.store, "flush").mockRejectedValueOnce(new Error("flush down"));
    const first = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-retry-flush", utterance: ASK }));
    expect(committed(first)).toBeUndefined();
    expect(utterances(first).some((d) => d.speaker === MA)).toBe(false);
    expect(sent).not.toHaveBeenCalledWith(ROOM, MA, "scene");
    const applies = f.arbiter.applies;
    const second = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-retry-flush", utterance: ASK }));
    expect(committed(second)).toBeDefined();
    expect(utterances(second).filter((d) => d.speaker === MA && d.to === PLR)).toHaveLength(1);
    expect(f.arbiter.applies).toBe(applies);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(f.port.prepares).toBe(1);
    expect(f.port.finalizes).toHaveLength(1);
    expect(f.port.settles).toHaveLength(1);
    const roomEvents = await f.store.events(ROOM, 0);
    expect(roomEvents.filter((e) => (e.payload as { key?: string }).key === "test_receipt")).toHaveLength(1);
    expect(roomEvents.filter((e) => (e.payload as { key?: string }).key === "test_restricted")).toHaveLength(1);
    const third = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-retry-flush", utterance: ASK }));
    expect(committed(third)).toBeDefined();
    expect(f.arbiter.applies).toBe(applies);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("过期/跨房 token 不能复用；旧 token 不发布新目标/业务", async () => {
    const f = await setup({ twoRooms: true });
    const first = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-before", utterance: ASK }));
    expect(committed(first)).toBeDefined();
    const oldToken = f.port.lastToken!;
    f.port.control.staleToken = oldToken;
    f.port.control.settleMode = "stale_token";
    const second = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-stale", utterance: ASK }));
    expect(utterances(second).some((d) => d.speaker === MA)).toBe(false);
    const finalOld = (await f.store.events(ROOM, 0)).filter((e) => e.causedBy === "evt_conv_atomic-stale");
    expect(finalOld.some((e) => (e.payload as { key?: string }).key === "test_restricted")).toBe(false);
    expect(finalOld.some((e) => (e.payload as { key?: string }).key === "test_receipt")).toBe(false);

    const other = await f.host.open({ roomId: ROOM2, participants: [PLR, MA, JIN] });
    const cross = await collect(f.host.run(other.id, { clientTurnId: "atomic-cross", utterance: ASK }));
    expect(utterances(cross).some((d) => d.speaker === MA)).toBe(false);
    const state2 = await f.store.snapshot(ROOM2);
    expect(state2.entities[PLR]!.attrs.test_pending).toBe("p");
    expect(state2.entities[PLR]!.attrs.test_restricted).toBeUndefined();
    expect(state2.entities[PLR]!.attrs.test_receipt).toBeUndefined();
    const finalCross = (await f.store.events(ROOM2, 0)).filter((e) => e.causedBy === "evt_conv_atomic-cross");
    expect(finalCross.some((e) => (e.payload as { key?: string }).key === "test_restricted")).toBe(false);
    expect(finalCross.some((e) => (e.payload as { key?: string }).key === "test_receipt")).toBe(false);
  });

  it("普通 dialogue.speak 或伪造能力对象不能写受限键", async () => {
    const f = await setup();
    const seq = await f.store.load(ROOM);
    const cause: Envelope = {
      v: 1, id: "evt_conv_fake-grant", roomId: ROOM, seq: seq + 1, ts: 1000,
      actorId: PLR, type: "dialogue.speak", payload: {},
    };
    const proposal: Proposal = { op: "attr.set", args: { entityId: PLR, key: "test_restricted", value: "forged" } };
    const ordinary = await f.arbiter.apply(ROOM, [proposal], cause, { expectedSeq: seq });
    expect(ordinary.ok).toBe(false);
    expect(JSON.stringify(ordinary.rejected)).toContain("E_FORBIDDEN");
    const forged = await f.arbiter.apply(ROOM, [proposal], cause, {
      expectedSeq: seq, restrictedWrites: {} as never,
    });
    expect(forged.ok).toBe(false);
    expect(forged.error?.code).toBe("E_FORBIDDEN");
    expect((await f.store.snapshot(ROOM)).entities[PLR]!.attrs.test_restricted).toBeUndefined();
  });

  it.each([
    ["attr.delta 旁路", { op: "attr.delta", args: { entityId: PLR, key: "test_restricted_num", delta: 1 } }],
    ["entity.create 旁路", {
      op: "entity.create", args: { id: "npc_new_auto", kind: "npc", name: "新角色", attrs: { test_restricted: "x" } },
    }],
  ] as const)("%s：受限能力只允许准确 attr.set 业务段", async (_name, badProposal) => {
    const f = await setup({
      port: {
        finalizeResult: {
          kind: "atomic", proposals: [badProposal as Proposal],
          expectedReceipt: {
            op: "attr.set", args: { entityId: PLR, key: "test_receipt", value: "receipt" },
            by: "test.auto", reason: "receipt",
          },
        },
      },
    });
    const events = await collect(f.host.run(f.session.id, { clientTurnId: "atomic-bypass", utterance: ASK }));
    expect(events.some((e) => e.type === "conversation.committed")).toBe(false);
    const state = await f.store.snapshot(ROOM);
    expect(state.entities[PLR]!.attrs.test_restricted).toBeUndefined();
    expect(state.entities[PLR]!.attrs.test_restricted_num).toBeUndefined();
    expect(state.entities.npc_new_auto).toBeUndefined();
    expect(state.entities[PLR]!.attrs.test_pending).toBe("p");
    expect((await f.store.events(ROOM, 0)).some((e) => (e.payload as { key?: string }).key === "test_receipt")).toBe(false);
  });
});
