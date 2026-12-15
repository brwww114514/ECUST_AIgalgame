import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  answers, boot, closeAndRemove, events, get, hit, miss, none, post, setupT3, supportHit, supportMiss,
  T3_TASK, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_STEP, T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";
import { StoryT3AutoAttemptPort } from "./story-t3-auto-attempt.adapter.ts";
import {
  checkT3CompleteDelivery, type T3AutoPlan, type T3DeliveryCheck,
} from "./story-t3-auto-plan.ts";
import type {
  AutoStoryFinalizeInput, AutoStoryFinalizeResult, AutoStoryPlan, AutoStoryPort,
  AutoStoryPrepareInput, AutoStoryPrepareResult, AutoStorySettleInput, AutoStorySettleResult,
} from "../../../packages/engine/src/v2/auto-story.ts";
import type { ConversationPolicy, UtteranceModeDef } from "../../../packages/shared/src/index.ts";
import { sessionSnapshotPath } from "../../../packages/engine/src/v2/conversation-snapshot.ts";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";

const CONTENT = "你借我的卡进侧门做什么？";
const MEAL = "先去吃饭吧。";
const TESTIMONY = T3_TASK.testimony!.text;
const OLD_ZHAO = "npc_closed_jin";
let dataDir = "";
let f: Fx;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
});

type Reply = { kind: "speak"; content: string; action?: string } | { kind: "silent" };
interface ModelControl {
  prompts: Array<{ actor: string; text: string }>;
  reply: Reply;
}

function installModel(initial: Reply): ModelControl {
  const control: ModelControl = { prompts: [], reply: initial };
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const messages = (req as { messages?: Array<{ role: string; content: string }> }).messages ?? [];
    const text = messages.map((message) => `${message.role}:\n${message.content}`).join("\n\n");
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    f.llmCalls.push(text);
    control.prompts.push({ actor, text });
    const reply = control.reply;
    const speak = actor === T3_TARGET_ID && reply.kind === "speak";
    const utterance = speak ? {
      mode: "addressed", speaker: actor, target: "林晓", content: reply.kind === "speak" ? reply.content : "",
      ...(reply.kind === "speak" && reply.action ? { action: reply.action } : {}),
    } : undefined;
    const raw = JSON.stringify({ kind: speak ? "speak" : "silent", ...(utterance ? { utterance } : {}) });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
  return control;
}

interface JudgeControl {
  calls: () => number;
  states: () => Array<Record<string, unknown>>;
  set: (next: ReturnType<typeof answers>) => void;
}

function installJudge(initial: ReturnType<typeof answers>): JudgeControl {
  let current = initial;
  let calls = 0;
  const states: Array<Record<string, unknown>> = [];
  f.deps.storyJudge = {
    decide: async (state: Record<string, unknown>) => {
      calls += 1;
      states.push(structuredClone(state));
      return { answers: current };
    },
  };
  return { calls: () => calls, states: () => states, set: (next) => { current = next; } };
}

class FormalProbePort implements AutoStoryPort {
  readonly typedPlans: T3AutoPlan[] = [];
  readonly finalizeChecks: T3DeliveryCheck[] = [];
  readonly finalizeInputs: AutoStoryFinalizeInput[] = [];
  private readonly plans = new WeakMap<AutoStoryPlan, { inner: AutoStoryPlan; typed: T3AutoPlan }>();

  constructor(private readonly inner: StoryT3AutoAttemptPort) {}

  async prepare(input: AutoStoryPrepareInput): Promise<AutoStoryPrepareResult> {
    const result = await this.inner.prepare(input);
    if (result.kind !== "plan") return result;
    const typed = result.plan.plan as T3AutoPlan;
    this.typedPlans.push(typed);
    const story = typed.formal.kind === "candidate" ? typed.formal.story : undefined;
    const outer: AutoStoryPlan = {
      targetId: result.plan.targetId,
      plan: typed,
      ...(story ? { story } : {}),
      ...(result.plan.reservation ? { reservation: result.plan.reservation } : {}),
    };
    this.plans.set(outer, { inner: result.plan, typed });
    return { kind: "plan", plan: outer };
  }

  async finalize(input: AutoStoryFinalizeInput): Promise<AutoStoryFinalizeResult> {
    const bound = this.plans.get(input.plan);
    if (!bound) return { kind: "veto" };
    const check = checkT3CompleteDelivery(input, bound.typed);
    this.finalizeChecks.push(check);
    this.finalizeInputs.push(input);
    // C1 专用测量 port：识别完真实交付后仍明确 veto 截断，授权台词不进入 SSE/快照/记忆。
    if (bound.typed.formal.kind === "candidate") return { kind: "veto" };
    return { kind: "none" };
  }

  async settle(input: AutoStorySettleInput): Promise<AutoStorySettleResult> {
    const bound = this.plans.get(input.plan);
    if (!bound) return { kind: "none" };
    return this.inner.settle({ ...input, plan: bound.inner });
  }
}

function installProbe(): FormalProbePort {
  const probe = new FormalProbePort(new StoryT3AutoAttemptPort(f.deps));
  f.deps.conversation!.host.setAutoStory(probe);
  return probe;
}

function chat(content: string, clientTurnId: string, target = T3_TARGET_ID) {
  return post(f, `${f.path}/conversation`, {
    actorId: f.actorId,
    clientTurnId,
    utterance: { id: `utt_${clientTurnId}`, mode: "addressed", target, content },
  });
}

function alias(content: string, clientTurnId: string, targetNpcId = T3_TARGET_ID) {
  return post(f, `${f.path}/conversation/turns`, {
    actorId: f.actorId, clientTurnId, targetNpcId, input: content,
  });
}

function modesAndPolicy(): { modes: Map<string, UtteranceModeDef>; policy: ConversationPolicy } {
  return {
    modes: f.deps.conversation!.modes!,
    policy: (f.deps.conversation!.host as unknown as { deps: { policy: ConversationPolicy } }).deps.policy,
  };
}

async function assertNoLeak(resultBody: string, expectedPoints: string): Promise<void> {
  expect(resultBody).not.toContain(TESTIMONY);
  const state = await f.deps.store.snapshot(f.roomId);
  expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe(expectedPoints);
  expect(state.entities[T3_TARGET_ID]!.attrs["story_testimony"] ?? "").toBe("");
  expect(state.entities[f.actorId]!.attrs[closedStacks.keys.step]).toBe(T3_STEP);
  expect(JSON.stringify(state)).not.toContain(TESTIMONY);
  const allEvents = await events(f);
  expect(JSON.stringify(allEvents)).not.toContain(TESTIMONY);
  expect(allEvents.some((event) => event.type === "memory.written"
    && String((event.payload as { content?: unknown }).content ?? "").includes(TESTIMONY))).toBe(false);
  const snapshotRaw = await readFile(sessionSnapshotPath(dataDir, f.roomId), "utf8");
  expect(snapshotRaw).not.toContain(TESTIMONY);
}

async function bootAtT3(prefix: string): Promise<void> {
  dataDir = await mkdtemp(join(tmpdir(), prefix));
  f = await boot(dataDir, undefined, { g4B2: true });
  await setupT3(f);
}

async function priorViaExplicitVerify(prior: "A" | "B", judge: JudgeControl): Promise<void> {
  judge.set(prior === "A"
    ? answers(hit, miss, none, supportHit)
    : answers(miss, hit, none, supportHit));
  const result = await post(f, `${f.path}/story/verify`, {
    step: T3_STEP, target: T3_TARGET_ID, clientTurnId: `prior-${prior}`,
    text: "17:25 刷我卡的是陈默，我想问清他借卡进侧门的过程。",
  });
  expect(result.statusCode, result.body).toBe(200);
  const body = result.json() as { result?: string; accepted?: boolean };
  expect(body.result).toBe("partial");
  const state = await f.deps.store.snapshot(f.roomId);
  expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe(prior);
}

describe("G4-C1 真实 HTTP：正式许可只可披露、交付需逐字且默认不写", () => {
  it("canonical 与 alias：目标拿正式视图，老赵旁听无许可；veto 后 SSE/快照/记忆/下轮无授权台词", async () => {
    await bootAtT3("g4-c1-http-both-");
    const probe = installProbe();
    const judge = installJudge(answers(hit, hit, none, supportHit));
    const model = installModel({ kind: "speak", content: TESTIMONY });
    const before = (await events(f)).length;

    for (const [kind, id] of [["canonical", "c1-canonical"], ["alias", "c1-alias"]] as const) {
      const res = kind === "canonical" ? await chat(CONTENT, id) : await alias(CONTENT, id);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).toContain("conversation.committed");
      expect(res.body).not.toContain(TESTIMONY);
    }
    expect(judge.calls()).toBe(2);
    expect(probe.typedPlans).toHaveLength(2);
    for (const typed of probe.typedPlans) {
      expect(typed.formal.kind).toBe("candidate");
      expect(typed.decision).toMatchObject({
        kind: "decided", transition: { result: "complete", added: ["A", "B"] },
      });
    }
    expect(probe.finalizeChecks).toHaveLength(2);
    expect(probe.finalizeChecks.every((check) => check.ok)).toBe(true);

    const targetPrompts = model.prompts.filter((entry) => entry.actor === T3_TARGET_ID);
    const zhaoPrompts = model.prompts.filter((entry) => entry.actor === OLD_ZHAO);
    expect(targetPrompts.length).toBeGreaterThanOrEqual(2);
    expect(zhaoPrompts.length).toBeGreaterThanOrEqual(2);
    for (const entry of targetPrompts) expect(entry.text).toContain(TESTIMONY);
    for (const entry of zhaoPrompts) expect(entry.text).not.toContain(TESTIMONY);
    for (const entry of zhaoPrompts) expect(entry.text).not.toContain("本轮许可（脚本真源）");

    judge.set(answers(miss, miss, none, supportMiss));
    model.reply = { kind: "speak", content: "我下午只是去还书。" };
    await assertNoLeak(String((await chat("那你下午做什么？", "c1-next")).body), "");
    const newEvents = (await events(f)).slice(before);
    expect(JSON.stringify(newEvents)).not.toContain(TESTIMONY);
    const lastTargetPrompt = [...model.prompts].reverse().find((entry) => entry.actor === T3_TARGET_ID)!.text;
    expect(lastTargetPrompt).not.toContain(TESTIMONY);

    // 第二次（alias 之后）state 仍为空；上面 assertNoLeak 已核对，此处补核对无额外剧情推进。
    expect(probe.finalizeInputs.length).toBeGreaterThanOrEqual(2);
    for (const input of probe.finalizeInputs.slice(0, 2)) expect(input.deliveries).toHaveLength(1);
    expect(probe.typedPlans.slice(0, 2).every((typed) => typed.formal.kind === "candidate")).toBe(true);
    expect(probe.typedPlans.at(-1)!.formal).toEqual({ kind: "none", reason: "not_complete" });
  });

  it("真实 /story/verify partial 构造 prior 后自动 A→B：计划 complete，但 C1 不自动写证词/推进", async () => {
    await bootAtT3("g4-c1-http-ab-");
    const probe = installProbe();
    const judge = installJudge(answers(hit, miss, none, supportHit));
    await priorViaExplicitVerify("A", judge);
    const model = installModel({ kind: "speak", content: TESTIMONY });
    judge.set(answers(miss, hit, none, supportHit));

    const res = await chat(CONTENT, "c1-ab");
    expect(res.statusCode, res.body).toBe(200);
    const typed = probe.typedPlans[0]!;
    expect(typed.formal.kind).toBe("candidate");
    expect(typed.decision).toMatchObject({
      kind: "decided", transition: { result: "complete", added: ["B"], points: "" },
    });
    expect(probe.finalizeChecks).toHaveLength(1);
    expect(probe.finalizeChecks[0]!.ok).toBe(true);
    const targetPrompt = model.prompts.filter((entry) => entry.actor === T3_TARGET_ID).at(-1)!;
    expect(targetPrompt.text).toContain(TESTIMONY);
    await assertNoLeak(res.body, "A");
    expect((await f.deps.store.snapshot(f.roomId)).entities[f.actorId]!.attrs["story_evidence"])
      .not.toContain("ev_chen_statement");
  });

  it("真实 /story/verify partial 构造 prior 后自动 B→A：计划 complete，但 C1 不自动写证词/推进", async () => {
    await bootAtT3("g4-c1-http-ba-");
    const probe = installProbe();
    const judge = installJudge(answers(miss, hit, none, supportHit));
    await priorViaExplicitVerify("B", judge);
    installModel({ kind: "speak", content: TESTIMONY });
    judge.set(answers(hit, miss, none, supportHit));

    const res = await chat(CONTENT, "c1-ba");
    expect(res.statusCode, res.body).toBe(200);
    const typed = probe.typedPlans[0]!;
    expect(typed.formal.kind).toBe("candidate");
    expect(typed.decision).toMatchObject({
      kind: "decided", transition: { result: "complete", added: ["A"], points: "" },
    });
    expect(probe.finalizeChecks[0]!.ok).toBe(true);
    await assertNoLeak(res.body, "B");
  });

  it("重复、冲突、B 缺 support、话题切换均不产生正式许可；切换后 judge 只见最近一回合", async () => {
    await bootAtT3("g4-c1-http-topics-");
    const probe = installProbe();
    const judge = installJudge(answers(hit, hit, none, supportMiss));
    const model = installModel({ kind: "speak", content: "我下午只是去还书。" });

    // B 无 support：不增长，A 仍是 partial，formal 无许可。
    const supportMissRes = await chat("你进去做什么？", "c1-support-miss");
    expect(supportMissRes.statusCode, supportMissRes.body).toBe(200);
    expect(probe.typedPlans.at(-1)!.formal).toEqual({ kind: "none", reason: "not_complete" });
    expect(probe.typedPlans.at(-1)!.decision).toMatchObject({
      kind: "decided", transition: { result: "partial", points: "A", added: ["A"] },
    });

    // 用真实显式核对写入 prior A，再验证重复与冲突不覆盖。
    await priorViaExplicitVerify("A", judge);
    judge.set(answers(hit, miss, none, supportHit));
    await chat("你是不是借了我的卡？", "c1-duplicate");
    expect(probe.typedPlans.at(-1)!.decision).toMatchObject({
      kind: "decided", transition: { result: "unchanged", points: "A" },
    });
    expect(probe.typedPlans.at(-1)!.formal).toEqual({ kind: "none", reason: "not_complete" });

    judge.set(answers(hit, hit, { choice: "reverse", probabilities: { none: 0.05, reverse: 0.9, deny: 0.05 } }, supportHit));
    await chat("侧门是别人开的？", "c1-conflict");
    expect(probe.typedPlans.at(-1)!.decision).toMatchObject({
      kind: "decided", transition: { result: "conflict", points: "A" },
    });
    expect(probe.typedPlans.at(-1)!.formal).toEqual({ kind: "none", reason: "not_complete" });

    // 话题切换：meal 仍保留 prior A（不写入自动点）；随后追问 B 才 complete。
    judge.set(answers(miss, miss, none, supportMiss));
    const meal = await chat(MEAL, "c1-meal");
    expect(meal.statusCode, meal.body).toBe(200);
    expect(probe.typedPlans.at(-1)!.formal).toEqual({ kind: "none", reason: "not_complete" });

    judge.set(answers(miss, hit, none, supportHit));
    model.reply = { kind: "speak", content: TESTIMONY };
    const follow = await chat("那你进侧门做什么？", "c1-meal-follow");
    expect(follow.statusCode, follow.body).toBe(200);
    const followPlan = probe.typedPlans.at(-1)!;
    expect(followPlan.decision).toMatchObject({
      kind: "decided", transition: { result: "complete", added: ["B"] },
    });
    expect(followPlan.formal.kind).toBe("candidate");
    expect(probe.finalizeChecks.at(-1)).toEqual({ ok: true });

    const judgeStates = judge.states();
    const followState = [...judgeStates].reverse().find((state) => state.utterance === "那你进侧门做什么？") as {
      latest?: { lines?: Array<{ speaker: string; text: string }> } | null;
      earlier?: unknown;
    };
    expect(followState.earlier).toEqual([]);
    expect(followState.latest?.lines).toEqual([
      { speaker: "林晓", text: MEAL },
      { speaker: "陈默", text: "我下午只是去还书。" },
    ]);
    expect(JSON.stringify(followState.latest)).not.toContain(CONTENT);
    await assertNoLeak(follow.body, "A");
  });

  it("错误目标不进入自动判定；沉默与审核拒绝均无正式交付外泄", async () => {
    await bootAtT3("g4-c1-http-negative-");
    const probe = installProbe();
    const judge = installJudge(answers(hit, hit, none, supportHit));
    installModel({ kind: "silent" });

    const wrongTarget = await chat(CONTENT, "c1-wrong-target", OLD_ZHAO);
    expect(wrongTarget.statusCode, wrongTarget.body).toBe(200);
    expect(judge.calls()).toBe(0);
    expect(probe.typedPlans).toHaveLength(0);
    expect(wrongTarget.body).not.toContain(TESTIMONY);

    // 目标沉默：计划仍可选 formal，但无 finalize/正式交付。
    const silentModel = installModel({ kind: "silent" });
    const silence = await chat(CONTENT, "c1-silent");
    expect(silence.statusCode, silence.body).toBe(200);
    expect(probe.typedPlans.at(-1)!.formal.kind).toBe("candidate");
    expect(probe.finalizeInputs).toHaveLength(0);
    expect(silence.body).not.toContain(TESTIMONY);
    expect(silentModel.prompts.some((entry) => entry.actor === T3_TARGET_ID && entry.text.includes(TESTIMONY))).toBe(true);

    // 审核拒绝：目标已生成正确台词，但 auditStep 丢弃，finalize 不调用，不落投递/记忆。
    const auditModel = installModel({ kind: "speak", content: TESTIMONY });
    const audit = (f.deps.conversation!.host as unknown as {
      deps: { audit: { review: (args: { actorId?: string }) => Promise<unknown> } };
    }).deps.audit;
    const originalReview = audit.review;
    try {
      for (const [outcome, id] of [["blocked", "c1-audit-blocked"], ["unavailable", "c1-audit-unavailable"]] as const) {
        audit.review = async (args) => args.actorId === T3_TARGET_ID
          ? (outcome === "blocked"
            ? { kind: "blocked", verdict: { allow: false, severity: 10 } }
            : { kind: "unavailable" })
          : { kind: "ok" };
        const result = await chat(CONTENT, id);
        expect(result.statusCode, result.body).toBe(200);
        expect(probe.finalizeInputs).toHaveLength(0);
        expect(result.body).not.toContain(TESTIMONY);
      }
      expect(auditModel.prompts.filter((entry) => entry.actor === T3_TARGET_ID && entry.text.includes(TESTIMONY)).length).toBeGreaterThanOrEqual(2);
    } finally {
      audit.review = originalReview;
    }

    const state = await f.deps.store.snapshot(f.roomId);
    expect(state.entities[T3_TARGET_ID]!.attrs["story_testimony"] ?? "").toBe("");
    expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");
  });

  it("非 t3 时序的直问不进入自动判定、不写占位；显式 /story/verify 现状保持不变", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c1-http-timing-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    const probe = installProbe();
    installModel({ kind: "silent" });
    const early = await chat(CONTENT, "c1-early-before-t3");
    expect(early.statusCode, early.body).toBe(200);
    expect(probe.typedPlans).toHaveLength(0);
    expect(early.body).not.toContain(TESTIMONY);

    await setupT3(f);
    const judge = installJudge(answers(hit, hit, none, supportHit));
    const explicit = await post(f, `${f.path}/story/verify`, {
      step: T3_STEP, target: T3_TARGET_ID, clientTurnId: "c1-explicit-still",
      text: "17:25 刷我卡的是陈默，我想问清过程。",
    });
    expect(explicit.statusCode, explicit.body).toBe(200);
    expect((explicit.json() as { accepted?: boolean }).accepted).toBe(true);
    expect(judge.calls()).toBe(1);
  });

  it("同 ID 带快照重启回放：零新判定、零新 LLM、零新写入，授权台词仍不出现在重放响应", async () => {
    await bootAtT3("g4-c1-http-restart-");
    const probe = installProbe();
    installJudge(answers(hit, hit, none, supportHit));
    installModel({ kind: "speak", content: TESTIMONY });
    const first = await chat(CONTENT, "c1-restart");
    expect(first.statusCode, first.body).toBe(200);
    expect(probe.finalizeChecks[0]!.ok).toBe(true);
    const roomId = f.roomId;
    const actorId = f.actorId;
    const eventCount = (await events(f)).length;
    await f.close();
    f = await boot(dataDir, { roomId, actorId }, { g4B2: true });
    const replayJudge = installJudge(answers(hit, hit, none, supportHit));
    installModel({ kind: "speak", content: TESTIMONY });
    const replay = await chat(CONTENT, "c1-restart");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.body).toContain("conversation.committed");
    expect(replay.body).not.toContain(TESTIMONY);
    expect(replayJudge.calls()).toBe(0);
    expect(f.llmCalls).toHaveLength(0);
    expect((await events(f)).length).toBe(eventCount);
  });
});
