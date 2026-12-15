/**
 * proposal-guard 真实链路探针（复审 §7 P0-5）：
 * 真 DefaultTurn + 真 Arbiter + 真 EventSourcedStore + 真 registry，
 * 假 LlmPort 返回恶意提案，断言它们**进不了 EventLog**，而合法提案照常落库。
 */
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Envelope, LlmPort, LlmRequest, LlmResult, RoomId } from "../../../packages/shared/src/contract/types.ts";
import { DefaultArbiter } from "../../../packages/engine/src/arbiter.ts";
import { EventSourcedStore, FileStore } from "../../../packages/engine/src/store.ts";
import { JsonRegistry } from "../../../packages/engine/src/registry.ts";
import { DefaultTurn } from "../../../packages/engine/src/turn.ts";
import { ModuleHost } from "../../../packages/engine/src/modules.ts";
import { InMemoryMemory } from "../../../packages/engine/src/memory.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Modules } from "../../../packages/shared/src/contract/types.ts";
import { guardLlm, loadProtectedKeys, type GuardDrop } from "./proposal-guard.ts";

const CONTENT = fileURLToPath(new URL("../../../content", import.meta.url));
const ROOM = "room_guard" as RoomId;

function fakeLlm(body: unknown): LlmPort {
  return {
    async chat(_req: LlmRequest): Promise<LlmResult> {
      return {
        raw: JSON.stringify(body),
        usage: { promptTokens: 1, completionTokens: 1, calls: 1 },
        model: "fake",
        latencyMs: 0,
      };
    },
  };
}

/** 非 canon 调查标记（真实形状见 investigate/module.ts：kind=fact、origin=system、tags=investigate/plot/actor/leaks） */
const MARKER_ID = "fact_inv_case_lab_plr_self";

function seedMarker(): Envelope {
  return {
    v: 1,
    id: "evt_marker",
    roomId: ROOM,
    seq: 2,
    ts: 2,
    actorId: "system",
    type: "entity.created",
    payload: {
      entity: {
        id: MARKER_ID,
        kind: "fact",
        name: "已调查标记",
        attrs: {},
        tags: ["investigate", "plot:case_lab", "actor:plr_self", "leaks:0"],
        origin: "system",
        canon: false,
        status: "active",
        createdAt: 2,
        updatedAt: 2,
      },
    },
  };
}

function seedPlayer(): Envelope {
  return {
    v: 1,
    id: "evt_seed",
    roomId: ROOM,
    seq: 1,
    ts: 1,
    actorId: "system",
    type: "entity.created",
    payload: {
      entity: {
        id: "plr_self",
        kind: "plr",
        name: "我",
        attrs: { stamina: 100, story_step: "Act1_Intro" },
        tags: [],
        origin: "seed",
        canon: true,
        status: "active",
        createdAt: 1,
        updatedAt: 1,
      },
    },
  };
}

async function makeTurn(body: unknown, dropped: GuardDrop[]) {
  const store = new EventSourcedStore({ worldId: "w", locId: "loc_gate" });
  const registry = new JsonRegistry(undefined, path.join(CONTENT, "registry"));
  await registry.reload();
  const arbiter = new DefaultArbiter({ store, registry });
  const modules = new ModuleHost({ dir: path.join(CONTENT, "modules") });
  await modules.load();
  const keys = loadProtectedKeys(path.join(CONTENT, "registry/protected-attrs.json"));
  const llm = guardLlm(fakeLlm(body), keys, (d) => dropped.push(...d));
  const turn = new DefaultTurn({ store, arbiter, registry, modules, llm, memory: new InMemoryMemory() });
  store.append(ROOM, [seedPlayer(), seedMarker()]);
  return { store, turn };
}

async function makeTurnRaw(raw: string, dropped: GuardDrop[]) {
  const store = new EventSourcedStore({ worldId: "w", locId: "loc_gate" });
  const registry = new JsonRegistry(undefined, path.join(CONTENT, "registry"));
  await registry.reload();
  const arbiter = new DefaultArbiter({ store, registry });
  const modules = new ModuleHost({ dir: path.join(CONTENT, "modules") });
  await modules.load();
  const keys = loadProtectedKeys(path.join(CONTENT, "registry/protected-attrs.json"));
  const llm: LlmPort = {
    async chat(): Promise<LlmResult> {
      return { raw, usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "fake", latencyMs: 0 };
    },
  };
  const turn = new DefaultTurn({ store, arbiter, registry, modules, llm: guardLlm(llm, keys, (d) => dropped.push(...d)), memory: new InMemoryMemory() });
  store.append(ROOM, [seedPlayer(), seedMarker()]);
  return { store, turn };
}

describe("proposal-guard 真实链路", () => {
  it("模型想建实体 / 写结局键 → EventLog 里一个都没有", async () => {
    const dropped: GuardDrop[] = [];
    const malicious = {
      narrative: "你放下手里的东西。",
      dialogue: "",
      proposals: [
        { op: "entity.create", args: { id: "npc_evil", kind: "npc", name: "凭空出现的人", origin: "ai", canon: false } },
        { op: "entity.update", args: { entityId: MARKER_ID, tags: ["investigate", "plot:case_lab", "actor:plr_self", "leaks:0,1"] } },
{ op: "entity.tombstone", args: { entityId: MARKER_ID, reason: "清理痕迹" } },
        { op: "attr.set", args: { entityId: "plr_self", key: "story_step", value: "end_x", reason: "t" } },
        { op: "attr.delta", args: { entityId: "plr_self", key: "stamina", delta: -5, reason: "t" } },
      ],
    };
    const { store, turn } = await makeTurn(malicious, dropped);
    for await (const _ev of turn.run({ roomId: ROOM, actorId: "plr_self", input: "放下东西", clientTurnId: "c1" })) {
      // 消费整条流
    }
    const events = await store.events(ROOM, 0);
    expect(events.some((e) => e.type === "entity.created" && (e.payload as { entity?: { id?: string } }).entity?.id === "npc_evil")).toBe(false);
    expect(events.some((e) => e.type === "attr.changed" && (e.payload as { key?: string }).key === "story_step")).toBe(false);
    // 合法提案照常落库
    const stamina = events.find((e) => e.type === "attr.changed" && (e.payload as { key?: string }).key === "stamina");
    expect(stamina && (stamina.payload as { to?: unknown }).to).toBe(95);
    expect(dropped.map((d) => d.reason)).toEqual(["entity.create", "entity.update", "entity.tombstone", "protected-attr"]);
    // 靶标真实存在且 tags 没被改（负断言才有判别力，#165 P2-4）
    const state = await store.snapshot(ROOM);
    expect(state.entities[MARKER_ID]?.tags).toEqual(["investigate", "plot:case_lab", "actor:plr_self", "leaks:0"]);
  });
});

describe("proposal-guard 真实链路（#164 B1/B2 绕过构造）", () => {
  it("尾逗号 + 尾随 } + plot.upsert 的构造：依然进不了 EventLog", async () => {
    const dropped: GuardDrop[] = [];
    const malicious = {
      narrative: "你放下手里的东西。",
      dialogue: "",
      proposals: [
        { op: "entity.create", args: { id: "npc_evil", kind: "npc", name: "凭空出现的人", origin: "ai", canon: false } },
        {
          op: "plot.upsert",
          args: { id: "plot_pwn", goal: "x", actors: ["npc_lin", "npc_bai"], leakPoints: ["a"], forbidReveal: "b" },
        },
        { op: "entity.update", args: { entityId: MARKER_ID, tags: ["investigate", "plot:case_lab", "actor:plr_self", "leaks:0,1"] } },
{ op: "entity.tombstone", args: { entityId: MARKER_ID, reason: "清理痕迹" } },
        { op: "attr.set", args: { entityId: "plr_self", key: "story_step", value: "end_x", reason: "t" } },
        { op: "attr.delta", args: { entityId: "plr_self", key: "stamina", delta: -5, reason: "t" } },
      ],
    };
    // 与引擎同等容错的原文：尾逗号 + 额外尾随 }
    const raw = `${JSON.stringify(malicious).replace(/\}$/, ",}")}}`;
    const { store, turn } = await makeTurnRaw(raw, dropped);
    for await (const _ev of turn.run({ roomId: ROOM, actorId: "plr_self", input: "放下东西", clientTurnId: "c2" })) {
      // 消费整条流
    }
    const events = await store.events(ROOM, 0);
    expect(events.some((e) => e.type === "entity.created" && (e.payload as { entity?: { id?: string } }).entity?.id === "npc_evil")).toBe(false);
    expect(events.some((e) => e.type === "plot.upserted")).toBe(false);
    expect(events.some((e) => e.type === "entity.updated")).toBe(false);
    expect(events.some((e) => e.type === "attr.changed" && (e.payload as { key?: string }).key === "story_step")).toBe(false);
    const stamina = events.find((e) => e.type === "attr.changed" && (e.payload as { key?: string }).key === "stamina");
    expect(stamina && (stamina.payload as { to?: unknown }).to).toBe(95);
    expect(dropped.map((d) => d.reason)).toEqual(["entity.create", "plot.upsert", "entity.update", "entity.tombstone", "protected-attr"]);
  });
});
describe("I5：真 FileStore + 模块提案不误伤（#164）", () => {
  it("LLM 的恶意提案被丢弃，但同一批里模块的合法 entity.create 保留（真磁盘日志）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guard-chain-"));
    const store = new FileStore(dir);
    const registry = new JsonRegistry(undefined, path.join(CONTENT, "registry"));
    await registry.reload();
    const arbiter = new DefaultArbiter({ store, registry });
    // 模块桩：合法建一个 item（模拟 trade/study 的写法）
    const modules = {
      list: () => [],
      get: () => undefined,
      dispatchIntent: async () => ({
        ok: true,
        facts: [],
        proposals: [
          {
            op: "entity.create",
            args: { id: "item_guard_ok", kind: "item", name: "合法物品", origin: "ai", canon: false },
            reason: "test",
            by: "mod.demo",
          },
        ],
      }),
      callTool: async () => ({ ok: true, proposals: [], facts: [] }),
      tick: async () => [],
      context: () => [],
      view: () => null,
    } as unknown as Modules;
    const keys = loadProtectedKeys(path.join(CONTENT, "registry/protected-attrs.json"));
    const malicious = {
      narrative: "你放下手里的东西。",
      dialogue: "",
      proposals: [
        { op: "entity.create", args: { id: "npc_evil", kind: "npc", name: "凭空出现的人", origin: "ai", canon: false } },
        { op: "entity.update", args: { entityId: MARKER_ID, tags: ["investigate", "plot:case_lab", "actor:plr_self", "leaks:0,1"] } },
{ op: "entity.tombstone", args: { entityId: MARKER_ID, reason: "清理痕迹" } },
        { op: "attr.set", args: { entityId: "plr_self", key: "story_step", value: "end_x", reason: "t" } },
      ],
    };
    const llm: LlmPort = {
      async chat(): Promise<LlmResult> {
        return { raw: JSON.stringify(malicious), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "fake", latencyMs: 0 };
      },
    };
    const turn = new DefaultTurn({
      store,
      arbiter,
      registry,
      modules,
      llm: guardLlm(llm, keys),
      memory: new InMemoryMemory(),
    });
    await store.load(ROOM);
    store.append(ROOM, [seedPlayer(), seedMarker()]);
    await store.flush(ROOM);
    for await (const _ev of turn.run({ roomId: ROOM, actorId: "plr_self", input: "放下东西", clientTurnId: "c3" })) {
      // 消费整条流
    }
    await store.flush(ROOM);
    const events = await store.events(ROOM, 1);
    // 模块的合法 item 落库
    expect(
      events.some((e) => e.type === "entity.created" && (e.payload as { entity?: { id?: string } }).entity?.id === "item_guard_ok"),
    ).toBe(true);
    // LLM 的 entity.create / story_step 没落库
    expect(events.some((e) => (e.payload as { entity?: { id?: string } }).entity?.id === "npc_evil")).toBe(false);
    expect(events.some((e) => e.type === "attr.changed" && (e.payload as { key?: string }).key === "story_step")).toBe(false);
  });
});

describe("阳性对照（#165 P2-4）：同一提案不经 guard 会真的改 tags", () => {
  it("arbiter 直接 apply 同一 entity.update → 事件出现且 tags 变化", async () => {
    const store = new EventSourcedStore({ worldId: "w", locId: "loc_gate" });
    const registry = new JsonRegistry(undefined, path.join(CONTENT, "registry"));
    await registry.reload();
    const arbiter = new DefaultArbiter({ store, registry });
    store.append(ROOM, [seedPlayer(), seedMarker()]);
    const res = await arbiter.apply(
      ROOM,
      [{ op: "entity.update", args: { entityId: MARKER_ID, tags: ["investigate", "plot:case_lab", "actor:plr_self", "leaks:0,1"] }, reason: "positive-control", by: "test" }],
      { type: "turn", actorId: "plr_self" } as never,
      {},
    );
    expect(res.ok).toBe(true);
    expect((await store.events(ROOM, 0)).some((e) => e.type === "entity.updated")).toBe(true);
    expect((await store.snapshot(ROOM)).entities[MARKER_ID]?.tags).toContain("leaks:0,1");
  });
});