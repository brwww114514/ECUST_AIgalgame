/**
 * b4 影子门：上下文脱敏 + 服务层策略。
 * 用真实 EventSourcedStore / EventSourcedMemory 夹具，Jev 用注入 fake，不走网络。
 */
import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildStoryGateContext, contextHashOf, hardGateOf, type StoryGateStore } from "./story-gate.context.ts";
import {
  DEFAULT_JEV_MODEL,
  evaluateGatePolicy,
  JEV_ENDPOINT,
  OpenRouterDecisionsClient,
  parseGateAnswers,
  type GateAnswers,
  type JevClient,
} from "./story-gate.jev.ts";
import { StoryGateService, type GateArbiter } from "./story-gate.ts";
import { BAI, GUARD_MARKER, MA, PLR, ROOM, answerSet, fakeArbiter, fakeJev, fixture } from "./story-gate.testkit.ts";

describe("story gate · 上下文", () => {
  it("b4 上下文只带已发生信息：b1–b3、marks、present、公开档案", async () => {
    const { store, memory } = fixture();
    const bundle = await buildStoryGateContext({ store, memory, contentDir: "content" }, ROOM);
    expect(bundle.step).toBe("b4_rumor");
    expect(bundle.b4Id).toBe("b4_rumor");
    expect(bundle.presentTargets).toEqual([BAI]);
    expect(bundle.context.story.previous.map((entry) => entry.id)).toEqual(["b1_periodicals", "b2_seal", "b3_dorm"]);
    expect(bundle.context.story.marks).toEqual(["m1_register", "m2_choice"]);
    expect(bundle.context.scene.present.map((entry) => entry.id)).toEqual([PLR, BAI, MA]);
    expect(bundle.context.npcs.map((entry) => entry.id)).toEqual([BAI]);
    expect(bundle.context.npcs[0]).toMatchObject({ name: "白晓通", knowsName: true });
    expect(bundle.context.npcs[0]?.goal).toContain("校刊");
    expect(bundle.context.unknown).toHaveLength(1);
    expect(bundle.context.player.memories.map((entry) => entry.content)).toContain("白晓通记得：玩家给了一条真线索");
    expect(bundle.context.player.identity).toMatchObject({ id: PLR, name: "你", memberRole: "player" });
    expect(bundle.context.player.identity.identity).toBeUndefined();

    const serialized = JSON.stringify(bundle.context);
    // b3 的已发生简报本身会提到马骁；未知的名字只能以占位符出现在结构化字段里。
    expect(bundle.context.scene.present.find((entry) => entry.id === MA)?.name).not.toBe("马骁");
    expect(bundle.context.scene.present.find((entry) => entry.id === PLR)?.name).toBe("你");
    expect(serialized).not.toContain('"name":"马骁"');
    expect(serialized).not.toContain("b5_ledger");
    expect(serialized).not.toContain("SECRET_MEMORY_TEXT");
    expect(serialized).not.toContain("NPC_ONLY_PRIVATE_MEMORY");
    expect(serialized).not.toContain(String(GUARD_MARKER));
    expect(serialized).not.toContain("guard");
    expect(serialized).not.toContain("story_fate");
    expect(serialized).not.toContain("story_gate_b4");
  });

  it("记忆只保留玩家自己/关于玩家的；NPC 之间无关私忆不下发", async () => {
    const { store, memory } = fixture();
    const bundle = await buildStoryGateContext({ store, memory, contentDir: "content" }, ROOM);
    const contents = bundle.context.player.memories.map((entry) => entry.content);
    expect(contents).toContain("白晓通记得：玩家给了一条真线索");
    expect(contents).toContain("你记得自己给过一条线索");
    expect(contents).not.toContain("NPC_ONLY_PRIVATE_MEMORY");
    expect(JSON.stringify(bundle.context)).not.toContain("NPC_ONLY_PRIVATE_MEMORY");
  });

  it("identity 只来自 attrs.identity；memberRole 不冒充身份", async () => {
    const { store, memory } = fixture({ identity: "scholarship" });
    const bundle = await buildStoryGateContext({ store, memory, contentDir: "content" }, ROOM);
    expect(bundle.context.player.identity.identity).toBe("scholarship");
    expect(bundle.context.player.identity.memberRole).toBe("player");
  });

  it("硬门槛：story_step 不是 b4 / 目标都不认识", async () => {
    const later = fixture({ step: "b5_ledger" });
    const laterBundle = await buildStoryGateContext({ store: later.store, memory: later.memory, contentDir: "content" }, ROOM);
    expect(hardGateOf(laterBundle)).toBe("story_step");

    const unknown = fixture({ baiKnown: false, maKnown: false });
    const unknownBundle = await buildStoryGateContext({ store: unknown.store, memory: unknown.memory, contentDir: "content" }, ROOM);
    expect(unknownBundle.presentTargets).toEqual([]);
    expect(unknownBundle.context.npcs).toEqual([]);
    expect(hardGateOf(unknownBundle)).toBe("eligible_npc");
  });

  it("contextHash 对同一上下文稳定", async () => {
    const { store, memory } = fixture();
    const first = await buildStoryGateContext({ store, memory, contentDir: "content" }, ROOM);
    const second = await buildStoryGateContext({ store, memory, contentDir: "content" }, ROOM);
    expect(contextHashOf(first.context)).toBe(contextHashOf(second.context));
    expect(contextHashOf(first.context)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("story gate · Jev client", () => {
  it("从 keyFile 读 key；非 2xx 只暴露状态码，不回显响应体", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "galgame-jev-key-"));
    const saved = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    try {
      const keyFile = path.join(dir, "api_key");
      await writeFile(keyFile, "OPENROUTER_API_KEY=sk-test-123\n", "utf8");
      let captured: { url: string; body: Record<string, unknown>; authorization: string | undefined } | undefined;
      const client = new OpenRouterDecisionsClient({
        keyFile,
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          captured = {
            url: String(url),
            body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
            authorization: (init?.headers as Record<string, string> | undefined)?.Authorization,
          };
          return new Response("provider-internal-error", { status: 503 });
        }) as typeof fetch,
      });

      await expect(client.decide({} as never, {})).rejects.toMatchObject({ kind: "http_503", message: "HTTP 503" });
      expect(captured?.url).toBe(JEV_ENDPOINT);
      expect(captured?.authorization).toBe("Bearer sk-test-123");
      expect(captured?.body.model).toBe(DEFAULT_JEV_MODEL);
    } finally {
      if (saved !== undefined) process.env.OPENROUTER_API_KEY = saved;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("story gate · apply（Phase 4a）", () => {
  function applyService(jev: JevClient, arbiter: GateArbiter, data = fixture()) {
    return new StoryGateService({
      store: data.store,
      memory: data.memory,
      contentDir: "content",
      jev,
      arbiter,
      config: { applyCooldownMs: 0 },
    });
  }

  it("advance：只调用一次 attr.set(true)，cause=tick，带 expectedSeq", async () => {
    const data = fixture();
    const arbiter = fakeArbiter();
    const result = await applyService(fakeJev(answerSet()), arbiter, data).apply(ROOM);
    expect(result).toMatchObject({ ok: true, applied: true, decision: "advance" });
    expect(arbiter.calls).toHaveLength(1);
    const call = arbiter.calls[0]!;
    expect(call.ops).toHaveLength(1);
    expect(call.ops[0]).toMatchObject({
      op: "attr.set",
      by: "story.gate",
      args: { entityId: PLR, key: "story_gate_b4", value: true },
    });
    expect(call.cause.type).toBe("tick");
    expect(call.opts?.expectedSeq).toBe(data.store.seq(ROOM));
  });

  it("hold：不写", async () => {
    const arbiter = fakeArbiter();
    const jev = fakeJev(
      answerSet({ approach: { type: "choice", choice: "hold", confidence: 0.9, probabilities: { advance: 0.1, hold: 0.9 } } }),
    );
    const result = await applyService(jev, arbiter).apply(ROOM);
    expect(result).toMatchObject({ ok: true, applied: false, decision: "hold" });
    expect(arbiter.calls).toHaveLength(0);
  });

  it("already true：不写", async () => {
    const arbiter = fakeArbiter();
    const result = await applyService(fakeJev(answerSet()), arbiter, fixture({ gateApplied: true })).apply(ROOM);
    expect(result).toMatchObject({ ok: true, applied: false, reason: "already" });
    expect(arbiter.calls).toHaveLength(0);
  });

  it("stale story_step：不写", async () => {
    const base = fixture();
    let snapshots = 0;
    const store: StoryGateStore = {
      async snapshot(roomId) {
        snapshots += 1;
        const state = await base.store.snapshot(roomId);
        if (snapshots < 2) return state;
        const player = state.entities[PLR]!;
        return {
          ...state,
          entities: { ...state.entities, [PLR]: { ...player, attrs: { ...player.attrs, story_step: "b5_ledger" } } },
        };
      },
      events: (roomId, fromSeq, limit) => base.store.events(roomId, fromSeq, limit),
      load: (roomId) => base.store.load(roomId),
      seq: (roomId) => base.store.seq(roomId),
    };
    const arbiter = fakeArbiter();
    const service = new StoryGateService({
      store,
      memory: base.memory,
      contentDir: "content",
      jev: fakeJev(answerSet()),
      arbiter,
      config: { applyCooldownMs: 0 },
    });
    const result = await service.apply(ROOM);
    expect(result).toMatchObject({ ok: false, applied: false, reason: "stale" });
    expect(arbiter.calls).toHaveLength(0);
  });

  it("arbiter 拒绝：ok:false、applied:false", async () => {
    const arbiter = fakeArbiter({
      ok: false,
      applied: [],
      error: { code: "E_FORBIDDEN", message: "denied" },
    });
    const result = await applyService(fakeJev(answerSet()), arbiter).apply(ROOM);
    expect(result).toMatchObject({ ok: false, applied: false, reason: "arbiter_rejected", code: "E_FORBIDDEN" });
    expect(arbiter.calls).toHaveLength(1);
  });
});

describe("story gate · 服务层（shadow）", () => {
  function serviceWith(jev: JevClient, data = fixture()) {
    const service = new StoryGateService({ store: data.store, memory: data.memory, contentDir: "content", jev });
    return { service, data };
  }

  it("advance：返回置信度/usage/latency，且完全不写状态", async () => {
    const jev = fakeJev(answerSet(), { input_tokens: 1200, output_tokens: 90, cost: 0.002 });
    const { service, data } = serviceWith(jev);
    const seqBefore = data.store.seq(ROOM);
    const eventsBefore = (await data.store.events(ROOM, 0)).length;

    const result = await service.evaluate(ROOM);
    expect(result).toMatchObject({
      ok: true,
      eligible: true,
      decision: "advance",
      confidence: 0.9,
      model: "fake/jev",
      usage: { input_tokens: 1200, output_tokens: 90, cost: 0.002 },
    });
    expect(result.contextHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(jev.calls).toBe(1);

    // shadow：事件日志、seq、story_gate_b4 都不变（服务没有 arbiter 入口）
    expect(data.store.seq(ROOM)).toBe(seqBefore);
    expect((await data.store.events(ROOM, 0)).length).toBe(eventsBefore);
    const after = await data.store.snapshot(ROOM);
    expect(after.entities[PLR]?.attrs.story_gate_b4).toBeUndefined();
  });

  it("hold：模型选择 hold 时保留 blockers", async () => {
    const jev = fakeJev(answerSet({ approach: { type: "choice", choice: "hold", confidence: 0.9, probabilities: { advance: 0.1, hold: 0.9 } } }));
    const { service } = serviceWith(jev);
    const result = await service.evaluate(ROOM);
    expect(result).toMatchObject({ ok: true, eligible: true, decision: "hold" });
    expect(result.blockers).toContain("model_hold");
  });

  it("policy：无正向信号 / 明确负信都拦成 hold", () => {
    const parsed = parseGateAnswers(answerSet({ gave_real_lead: { type: "noul", noul: 0.1 }, rapport_bai: { type: "score", score: 0, confidence: 0.8, probabilities: { "0": 0.9, "1": 0.05, "2": 0.05 } } })) as GateAnswers;
    expect(evaluateGatePolicy(parsed, [BAI])).toEqual({ decision: "hold", blockers: ["no_positive_signal"] });

    const bad = parseGateAnswers(answerSet({ bad_faith: { type: "noul", noul: 0.8 } }));
    expect(evaluateGatePolicy(bad, [BAI]).blockers).toContain("bad_faith");
  });

  it("timeout / schema 失败：ok=false、decision=hold，不抛异常", async () => {
    const timeoutJev: JevClient = {
      async decide() {
        const error = new Error("timeout");
        error.name = "TimeoutError";
        throw error;
      },
    };
    const timeoutResult = await serviceWith(timeoutJev).service.evaluate(ROOM);
    expect(timeoutResult).toMatchObject({ ok: false, eligible: true, decision: "hold", reason: "timeout" });

    const schemaResult = await serviceWith(fakeJev({})).service.evaluate(ROOM);
    expect(schemaResult).toMatchObject({ ok: false, eligible: true, decision: "hold", reason: "schema" });
  });

  it("硬门槛不满足时不调 Jev", async () => {
    const jev = fakeJev(answerSet());
    const data = fixture({ step: "b5_ledger" });
    const service = new StoryGateService({ store: data.store, memory: data.memory, contentDir: "content", jev });
    const result = await service.evaluate(ROOM);
    expect(result).toMatchObject({ ok: true, eligible: false, decision: "hold", reason: "story_step" });
    expect(jev.calls).toBe(0);
  });
});
