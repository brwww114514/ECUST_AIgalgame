/**
 * story-gate 测试夹具：真实 EventSourcedStore / EventSourcedMemory + fake Jev/Arbiter。
 * 文件名不含 .test，不会被 vitest 当用例收集。
 */
import { EventSourcedMemory } from "../../../packages/engine/src/memory.ts";
import { EventSourcedStore } from "../../../packages/engine/src/store.ts";
import type { ApplyOptions, ApplyResult, Entity, Envelope, Proposal } from "../../../packages/shared/src/contract/types.ts";
import type { GateArbiter } from "./story-gate.ts";
import type { JevClient, JevUsage } from "./story-gate.jev.ts";

export const ROOM = "room_gate";
export const PLR = "plr_gate";
export const BAI = "npc_bai";
export const MA = "npc_ma";
export const GUARD_MARKER = 9731;

export function env(seq: number, type: string, payload: unknown, actorId = "system"): Envelope {
  return { v: 1, id: `evt_gate_${seq}`, roomId: ROOM, seq, ts: seq * 10, actorId, type, payload };
}

export function entity(id: string, kind: Entity["kind"], name: string, attrs: Entity["attrs"] = {}): Entity {
  return { id, kind, name, attrs, tags: [], origin: "seed", canon: true, status: "active", createdAt: 0, updatedAt: 0 };
}

function memEvent(seq: number, memoryId: string, ownerId: string, content: string, extra: Record<string, unknown> = {}): Envelope {
  return env(seq, "memory.written", {
    memoryId, ownerId, content, tags: [], salience: 3, visibility: "private", tier: "long", turn: 6, ...extra,
  });
}

export interface FixtureOptions {
  step?: string;
  baiKnown?: boolean;
  maKnown?: boolean;
  marks?: string;
  identity?: string;
  gateApplied?: boolean;
  locId?: string;
}

export function fixture(overrides: FixtureOptions = {}) {
  const step = overrides.step ?? "b4_rumor";
  const baiKnown = overrides.baiKnown ?? true;
  const maKnown = overrides.maKnown ?? false;
  const events: Envelope[] = [
    env(1, "entity.created", { entity: entity("loc_library", "loc", "图书馆") }),
    env(2, "entity.created", {
      entity: entity(PLR, "plr", "你", {
        story_step: step,
        story_marks: overrides.marks ?? "m1_register,m2_choice",
        guard: GUARD_MARKER,
        story_fate: 0.42,
        ...(overrides.identity ? { identity: overrides.identity } : {}),
        ...(overrides.gateApplied ? { story_gate_b4: true } : {}),
      }),
    }),
    env(3, "entity.created", { entity: entity(BAI, "npc", "白晓通", { knows_name: baiKnown, guard: GUARD_MARKER, trust: 60 }) }),
    env(4, "entity.created", { entity: entity(MA, "npc", "马骁", { knows_name: maKnown, guard: GUARD_MARKER, trust: 50 }) }),
    env(5, "scene.changed", { locId: overrides.locId ?? "loc_library", presentIds: [PLR, BAI, MA] }),
    env(6, "turn.committed", { turnId: "turn_7", actorId: PLR, committedSeq: 6 }),
    memEvent(7, "mem_gate_1", BAI, "白晓通记得：玩家给了一条真线索", { tags: ["线索"], about: [PLR], salience: 4 }),
    memEvent(8, "mem_gate_secret", BAI, "SECRET_MEMORY_TEXT", { tags: ["秘密"], about: [PLR], salience: 5, visibility: "secret" }),
    memEvent(9, "mem_npc_only", MA, "NPC_ONLY_PRIVATE_MEMORY", { tags: ["私事"] }),
    memEvent(10, "mem_player_own", PLR, "你记得自己给过一条线索", { tags: ["行动"] }),
  ];
  const store = new EventSourcedStore();
  store.append(ROOM, events);
  const memory = new EventSourcedMemory();
  memory.rebuild(ROOM, events);
  return { store, memory, events };
}

export function answerSet(overrides: Record<string, unknown> = {}) {
  return {
    approach: { type: "choice", choice: "advance", confidence: 0.9, probabilities: { advance: 0.9, hold: 0.1 } },
    gave_real_lead: { type: "noul", noul: 0.9 },
    helped_ma: { type: "noul", noul: 0.1 },
    bad_faith: { type: "noul", noul: 0.05 },
    rapport_bai: { type: "score", score: 2, confidence: 0.8, probabilities: { "0": 0.05, "1": 0.2, "2": 0.75 } },
    rapport_ma: { type: "score", score: 0, confidence: 0.8, probabilities: { "0": 0.9, "1": 0.05, "2": 0.05 } },
    ...overrides,
  };
}

export interface FakeJev extends JevClient {
  calls: number;
}

export function fakeJev(answers: Record<string, unknown>, usage?: JevUsage): FakeJev {
  const client: FakeJev = {
    calls: 0,
    async decide() {
      client.calls += 1;
      return { answers, ...(usage ? { usage } : {}), model: "fake/jev" };
    },
  };
  return client;
}

export interface FakeArbiter extends GateArbiter {
  calls: Array<{ roomId: string; ops: Proposal[]; cause: Envelope; opts?: ApplyOptions }>;
}

export function fakeArbiter(overrides: Partial<ApplyResult> = {}): FakeArbiter {
  const calls: FakeArbiter["calls"] = [];
  const arbiter: FakeArbiter = {
    calls,
    async apply(roomId, ops, cause, opts) {
      calls.push({ roomId, ops, cause, opts });
      return { ok: true, mode: "atomic", seq: 11, applied: ops, rejected: [], events: [], ...overrides };
    },
  };
  return arbiter;
}
