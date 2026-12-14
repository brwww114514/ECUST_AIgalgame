import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  answers, boot, closeAndRemove, events, hit, miss, none, post, setupT3, snapshot,
  supportHit, T3_TASK, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_STEP, T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { AUTO_ATTEMPT_ATTR } from "./story-t3-auto-attempt.ts";
import { StoryT3AutoAttemptPort } from "./story-t3-auto-attempt.adapter.ts";
import { buildT3Business } from "./story-t3-batch.ts";
import { readT3Points, T3_POINTS_ATTR } from "./story-t3-points.ts";
import {
  checkT3CompleteDelivery, type T3AutoPlan,
} from "./story-t3-auto-plan.ts";
import type {
  AutoStoryFinalizeInput, AutoStoryFinalizeResult, AutoStoryPlan, AutoStoryPort,
  AutoStoryPrepareInput, AutoStoryPrepareResult, AutoStorySettleInput, AutoStorySettleResult,
} from "../../../packages/engine/src/v2/auto-story.ts";

const TESTIMONY = T3_TASK.testimony!.text;
const PARTIAL_REPLY = "我下午只是去还书。";
const CONTENT = "你借我的卡进侧门做什么？";
let dataDir = "";
let f: Fx;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
});

type Reply = { kind: "speak"; content: string } | { kind: "silent" };

interface ModelControl {
  prompts: Array<{ actor: string; text: string }>;
  reply: Reply;
}

function installModel(reply: Reply): ModelControl {
  const control: ModelControl = { prompts: [], reply };
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const messages = (req as { messages?: Array<{ role: string; content: string }> }).messages ?? [];
    const text = messages.map((message) => `${message.role}:\n${message.content}`).join("\n\n");
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    control.prompts.push({ actor, text });
    const speak = actor === T3_TARGET_ID && control.reply.kind === "speak";
    const utterance = speak && control.reply.kind === "speak" ? {
      mode: "addressed", speaker: actor, target: "林晓", content: control.reply.content,
    } : undefined;
    const raw = JSON.stringify({ kind: speak ? "speak" : "silent", ...(utterance ? { utterance } : {}) });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
  return control;
}

interface JudgeControl {
  set: (next: ReturnType<typeof answers>) => void;
}

function installJudge(initial: ReturnType<typeof answers>): JudgeControl {
  let current = initial;
  f.deps.storyJudge = { decide: async () => ({ answers: current }) };
  return { set: (next) => { current = next; } };
}

/** C2a 测试装配：复用生产 typed plan/B1 prepare/settle，只把终批改成 atomic 协议。 */
class AtomicT3ProbePort implements AutoStoryPort {
  readonly typedPlans: T3AutoPlan[] = [];
  readonly finalizeChecks: Array<ReturnType<typeof checkT3CompleteDelivery>> = [];
  forgedReceipt = false;
  reserve = true;
  emptyAtomic = false;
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
      ...(this.reserve && result.plan.reservation ? { reservation: result.plan.reservation } : {}),
    };
    this.plans.set(outer, { inner: result.plan, typed });
    return { kind: "plan", plan: outer };
  }

  async finalize(input: AutoStoryFinalizeInput): Promise<AutoStoryFinalizeResult> {
    const bound = this.plans.get(input.plan);
    if (!bound) return { kind: "veto" };
    const typed = bound.typed;
    const completeCheck = checkT3CompleteDelivery(input, typed);
    this.finalizeChecks.push(completeCheck);
    if (typed.decision.kind !== "decided") return { kind: "none" };
    const transition = typed.decision.transition;
    if (transition.result !== "partial" && transition.result !== "complete") return { kind: "none" };
    if (transition.result === "complete" && (!completeCheck.ok || typed.formal.kind !== "candidate")) {
      return { kind: "veto" };
    }
    const player = input.state.entities[typed.binding.playerId];
    const target = input.state.entities[T3_TARGET_ID];
    if (!player || !target) return { kind: "veto" };
    const points = readT3Points(player.attrs[T3_POINTS_ATTR]);
    if (!points.ok) return { kind: "veto" };
    const expectedReceipt = this.inner.committedReceiptFor(bound.inner);
    if (!expectedReceipt) return { kind: "veto" };
    if (this.emptyAtomic) return { kind: "atomic", proposals: [], expectedReceipt };
    try {
      const business = buildT3Business({
        player, state: input.state, task: T3_TASK, target, prior: points.points, transition,
      }, { by: "story.auto" });
      if (business.proposals.length === 0) return { kind: "none" };
      return { kind: "atomic", proposals: business.proposals, expectedReceipt };
    } catch {
      return { kind: "veto" };
    }
  }

  async settle(input: AutoStorySettleInput): Promise<AutoStorySettleResult> {
    const bound = this.plans.get(input.plan);
    if (!bound) return { kind: "none" };
    if (!input.atomic) return this.inner.settle({ ...input, plan: bound.inner });
    if (this.forgedReceipt) {
      return {
        kind: "atomic_receipt", token: input.atomic.token,
        receipt: {
          op: "attr.set",
          args: { entityId: bound.typed.binding.playerId, key: "story_verify_receipt", value: "{}" },
          by: "story.verify", reason: "伪造显式回执",
        },
      };
    }
    const result = await this.inner.settle({ ...input, plan: bound.inner });
    if (result.kind !== "proposals" || result.proposals.length !== 1) return { kind: "none" };
    return { kind: "atomic_receipt", token: input.atomic.token, receipt: result.proposals[0]! };
  }
}

function installProbe(opts: { forgedReceipt?: boolean; reserve?: boolean; emptyAtomic?: boolean } = {}): AtomicT3ProbePort {
  const probe = new AtomicT3ProbePort(new StoryT3AutoAttemptPort(f.deps));
  probe.forgedReceipt = opts.forgedReceipt ?? false;
  probe.reserve = opts.reserve ?? true;
  probe.emptyAtomic = opts.emptyAtomic ?? false;
  f.deps.conversation!.host.setAutoStory(probe);
  return probe;
}

function chat(content: string, clientTurnId: string) {
  return post(f, `${f.path}/conversation`, {
    actorId: f.actorId, clientTurnId,
    utterance: { id: `utt_${clientTurnId}`, mode: "addressed", target: T3_TARGET_ID, content },
  });
}

function lastReceiptValue(allEvents: Awaited<ReturnType<typeof events>>): string | undefined {
  const event = allEvents.filter((entry) =>
    entry.type === "attr.changed" && (entry.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR,
  ).at(-1);
  return event ? String((event.payload as { to?: string }).to) : undefined;
}

describe("G4-C2a 测试装配：真实 HTTP/host/Arbiter/FileStore 原子终批", () => {
  it("自动 partial 写点、自动 complete 写全：同一批业务+最后 B1 回执，不伪造显式回执/cause", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2a-http-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    const probe = installProbe();
    const model = installModel({ kind: "speak", content: PARTIAL_REPLY });
    const judge = installJudge(answers(hit, miss, none, supportHit));
    const applySpy = vi.spyOn(f.deps.arbiter, "apply");
    const baselineEvents = (await events(f)).length;

    const partial = await chat(CONTENT, "auto-partial");
    expect(partial.statusCode, partial.body).toBe(200);
    expect(partial.body).toContain("conversation.committed");
    const partialState = await snapshot(f);
    expect(partialState.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
    expect(partialState.entities[f.actorId]!.attrs.story_step).toBe(T3_STEP);
    expect(partialState.entities[T3_TARGET_ID]!.attrs.story_testimony ?? "").toBe("");
    const afterPartial = await events(f);
    const partialNew = afterPartial.slice(baselineEvents);
    expect(partialNew.some((event) => (event.payload as { key?: string }).key === "story_verify_receipt")).toBe(false);
    const partialFinal = partialNew.filter((event) => event.causedBy === "evt_conv_auto-partial");
    expect(partialFinal.length).toBeGreaterThan(0);
    expect((partialFinal.at(-1)!.payload as { key?: string }).key).toBe(AUTO_ATTEMPT_ATTR);
    const partialPending = partialNew.filter((event) =>
      (event.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR &&
      event.causedBy !== "evt_conv_auto-partial",
    );
    expect(partialPending).toHaveLength(1);
    expect(partialFinal[0]!.seq).toBe(partialPending[0]!.seq + 1);
    const finalCall = applySpy.mock.calls.find(([, , cause]) => cause.id === "evt_conv_auto-partial");
    expect(finalCall).toBeDefined();
    expect(finalCall![2].type).toBe("dialogue.speak");
    expect(finalCall![2].actorId).toBe(f.actorId);
    expect((finalCall![1] as Array<{ by?: string; args?: { key?: string } }>).every((p) => p.by !== "story.verify")).toBe(true);
    expect((finalCall![1] as Array<{ args?: { key?: string } }>).some((p) => p.args?.key === "story_verify_receipt")).toBe(false);
    expect((partialFinal[partialFinal.length - 2]!.payload as { key?: string }).key).toBe(T3_POINTS_ATTR);

    model.reply = { kind: "speak", content: TESTIMONY };
    judge.set(answers(miss, hit, none, supportHit));
    const complete = await chat(CONTENT, "auto-complete");
    expect(complete.statusCode, complete.body).toBe(200);
    expect(complete.body).toContain("conversation.committed");
    const completeState = await snapshot(f);
    expect(completeState.entities[f.actorId]!.attrs.story_step).toBe("t4");
    expect(readT3Points(completeState.entities[f.actorId]!.attrs[T3_POINTS_ATTR])).toEqual({ ok: true, points: "" });
    expect(completeState.entities[T3_TARGET_ID]!.attrs.story_testimony).toContain(T3_TASK.testimony!.id);
    expect(completeState.entities[T3_TARGET_ID]!.attrs.story_known_evidence).toContain("ev_card_record");
    const afterComplete = await events(f);
    const completeFinal = afterComplete.filter((event) => event.causedBy === "evt_conv_auto-complete");
    expect(completeFinal.length).toBeGreaterThan(4);
    expect((completeFinal.at(-1)!.payload as { key?: string }).key).toBe(AUTO_ATTEMPT_ATTR);
    expect((completeFinal.at(-1)!.payload as { key?: string }).key).not.toBe("story_verify_receipt");
    expect(completeFinal.some((event) => (event.payload as { key?: string }).key === T3_POINTS_ATTR
      && (event.payload as { to?: string }).to === "")).toBe(true);
    expect(completeFinal.some((event) => (event.payload as { key?: string }).key === "story_step"
      && (event.payload as { to?: string }).to === "t4")).toBe(true);
    expect(completeFinal.some((event) => (event.payload as { key?: string }).key === "story_verify_receipt")).toBe(false);
    expect(completeFinal.some((event) => event.type === "memory.written"
      && (event.payload as { ownerId?: string }).ownerId === T3_TARGET_ID
      && String((event.payload as { content?: string }).content ?? "").includes(TESTIMONY))).toBe(true);
    const completeCall = applySpy.mock.calls.find(([, , cause]) => cause.id === "evt_conv_auto-complete");
    expect(completeCall?.[2].type).toBe("dialogue.speak");
    expect(lastReceiptValue(afterComplete)).toBeTruthy();
    expect(probe.typedPlans).toHaveLength(2);
    expect(probe.finalizeChecks[1]!.ok).toBe(true);
    expect(model.prompts.filter((entry) => entry.actor === T3_TARGET_ID).at(-1)!.text).toContain(TESTIMONY);
  }, 60_000);

  it("伪造终回执写 story_verify_receipt：受限授权不覆盖显式键，整批不落、目标台词不出现", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2a-http-forged-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    const probe = installProbe({ forgedReceipt: true });
    installModel({ kind: "speak", content: PARTIAL_REPLY });
    installJudge(answers(hit, miss, none, supportHit));
    const baselineEvents = (await events(f)).length;

    const res = await chat(CONTENT, "auto-forged-receipt");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain(PARTIAL_REPLY);
    expect(probe.typedPlans).toHaveLength(1);
    const state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBeUndefined();
    expect(state.entities[f.actorId]!.attrs.story_step).toBe(T3_STEP);
    const newEvents = (await events(f)).slice(baselineEvents);
    expect(newEvents.some((event) => (event.payload as { key?: string }).key === "story_verify_receipt")).toBe(false);
    expect(newEvents.some((event) => (event.payload as { key?: string }).key === T3_POINTS_ATTR)).toBe(false);
    expect(newEvents.filter((event) => (event.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR)).toHaveLength(1);
  }, 60_000);

  it("真实许可计划的 atomic 空提案也整批拒绝，不绕过 disclosure 门禁", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c2a-http-empty-"));
    f = await boot(dataDir, undefined, { g4B2: true });
    await setupT3(f);
    const probe = installProbe({ emptyAtomic: true });
    installModel({ kind: "speak", content: PARTIAL_REPLY });
    installJudge(answers(hit, miss, none, supportHit));
    const baselineEvents = (await events(f)).length;

    const res = await chat(CONTENT, "auto-empty-atomic");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain(PARTIAL_REPLY);
    expect(probe.typedPlans).toHaveLength(1);
    const state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBeUndefined();
    expect(state.entities[f.actorId]!.attrs.story_step).toBe(T3_STEP);
    expect(state.entities[T3_TARGET_ID]!.attrs.story_testimony ?? "").toBe("");
    const newEvents = (await events(f)).slice(baselineEvents);
    expect(newEvents.filter((event) => (event.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR)).toHaveLength(1);
    expect(newEvents.some((event) => (event.payload as { key?: string }).key === "story_verify_receipt")).toBe(false);
    expect(newEvents.some((event) => event.causedBy === "evt_conv_auto-empty-atomic")).toBe(true);
  }, 60_000);
});
