import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ConversationPolicy, Utterance, UtteranceModeDef } from "../../../packages/shared/src/index.ts";
import type { AutoStoryFinalizeInput, AutoStoryPlan } from "../../../packages/engine/src/v2/auto-story.ts";
import type { InternalDelivery } from "../../../packages/engine/src/v2/delivery.ts";
import { deliver, validateUtterance } from "../../../packages/engine/src/v2/delivery.ts";
import { closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import {
  answers, boot, closeAndRemove, hit, miss, none, reverse, setupT3, supportHit, supportMiss, T3_TASK, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_STEP, T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";
import { StoryT3AutoAttemptPort } from "./story-t3-auto-attempt.adapter.ts";
import {
  buildT3AutoPlan, buildT3FormalPermit, checkT3AutoBinding, checkT3CompleteDelivery,
  transitionT3Candidate, type T3AutoPlan, type T3AutoDecision,
} from "./story-t3-auto-plan.ts";

const TESTIMONY = T3_TASK.testimony!.text;
let dataDir = "";
let f: Fx;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
});

interface PlanFixture {
  typed: T3AutoPlan;
  outer: AutoStoryPlan;
  state: Awaited<ReturnType<typeof f.deps.store.snapshot>>;
}

async function bootAtT3(prefix: string): Promise<Fx> {
  dataDir = await mkdtemp(join(tmpdir(), prefix));
  f = await boot(dataDir, undefined, { g4B2: true });
  await setupT3(f);
  return f;
}

function makePlan(
  state: PlanFixture["state"],
  prior: "" | "A" | "B",
  answerSet: ReturnType<typeof answers>,
  clientTurnId = "c1-pure-plan",
): PlanFixture {
  const expectation = {
    roomId: f.roomId,
    actorId: f.actorId,
    playerId: f.actorId,
    clientTurnId,
    request: { mode: "addressed", target: T3_TARGET_ID, content: "你进去做什么？" },
  };
  const before = { state: structuredClone(state), seq: 9 };
  const decision: T3AutoDecision = { kind: "decided", transition: transitionT3Candidate(prior, answerSet) };
  const typed = buildT3AutoPlan({
    expectation, before, bridgeHistory: [], step: T3_STEP, decision,
  });
  const reservation = { expectedSeq: 9, state: structuredClone(state), advance: 1 as const };
  const outer: AutoStoryPlan = { targetId: T3_TARGET_ID, plan: typed, reservation };
  return { typed, outer, state };
}

function modesAndPolicy(): { modes: Map<string, UtteranceModeDef>; policy: ConversationPolicy } {
  const modes = f.deps.conversation!.modes!;
  const policy = (f.deps.conversation!.host as unknown as {
    deps: { policy: ConversationPolicy };
  }).deps.policy;
  return { modes, policy };
}

function targetCopy(
  state: PlanFixture["state"],
  content: string,
  opts: { action?: string; mode?: string; speaker?: string; target?: string } = {},
): InternalDelivery[] {
  const { modes, policy } = modesAndPolicy();
  const speaker = opts.speaker ?? T3_TARGET_ID;
  const target = opts.target ?? f.actorId;
  const utterance: Utterance = {
    id: `utt_c1_${content.length}_${opts.action ? "a" : "n"}`,
    speaker,
    mode: opts.mode ?? "addressed",
    ...(opts.target === undefined ? { target } : opts.target === "" ? {} : { target: opts.target }),
    content,
    ...(opts.action ? { action: opts.action } : {}),
  };
  const validated = validateUtterance(utterance, modes, policy, state.room.scene.presentIds);
  expect(validated.ok, validated.message).toBe(true);
  const copies = deliver(validated.value!, {
    recipients: state.room.scene.presentIds,
    modes,
    nameOf: (id) => state.entities[id]?.name ?? id,
  });
  return copies.filter((copy) => copy.to === f.actorId);
}

async function finalizeInput(
  plan: PlanFixture,
  deliveries: readonly InternalDelivery[],
  overrides: Partial<AutoStoryFinalizeInput> = {},
): Promise<AutoStoryFinalizeInput> {
  const host = f.deps.conversation!.host;
  const session = await host.open({
    roomId: f.roomId,
    participants: plan.state.room.scene.presentIds,
  });
  const utterance: Utterance = {
    id: "utt_c1_player",
    speaker: f.actorId,
    mode: "addressed",
    target: T3_TARGET_ID,
    content: "你进去做什么？",
  };
  return {
    roomId: f.roomId,
    state: structuredClone(plan.state),
    session,
    clientTurnId: plan.typed.binding.clientTurnId,
    seq: plan.typed.binding.expectedSeq + 1,
    playerId: f.actorId,
    utterance,
    plan: plan.outer,
    deliveries,
    ...overrides,
  };
}

describe("G4-C1 纯计划与正式许可（不写库）", () => {
  it("共用 transition：X 优先、B 依赖 support、A/B 任意顺序、重复不增长、同时命中 complete", () => {
    expect(transitionT3Candidate("", answers(hit, hit, none, supportHit))).toMatchObject({
      result: "complete", points: "", added: ["A", "B"],
    });
    expect(transitionT3Candidate("A", answers(miss, hit, none, supportHit))).toMatchObject({
      result: "complete", points: "", added: ["B"],
    });
    expect(transitionT3Candidate("B", answers(hit, miss, none, supportHit))).toMatchObject({
      result: "complete", points: "", added: ["A"],
    });
    expect(transitionT3Candidate("A", answers(hit, miss, none, supportHit))).toMatchObject({
      result: "unchanged", points: "A", added: [],
    });
    expect(transitionT3Candidate("", answers(miss, hit, none, supportMiss))).toMatchObject({
      result: "unchanged", points: "", added: [],
    });
    expect(transitionT3Candidate("", answers(hit, hit, reverse, supportHit))).toMatchObject({
      result: "conflict", points: "", added: [],
    });
    expect(transitionT3Candidate("A", answers(hit, hit, reverse, supportHit))).toMatchObject({
      result: "conflict", points: "A", added: [],
    });
  });

  it("permit 只认当前 t3 本人/目标/证据/在场/未交付；partial 与未决无正式许可", async () => {
    await bootAtT3("g4-c1-permit-");
    const state = await f.deps.store.snapshot(f.roomId);

    const partial = makePlan(state, "A", answers(miss, hit, none, supportHit));
    expect(partial.typed.decision.kind === "decided" && partial.typed.decision.transition.result).toBe("complete");
    const partialOnly = makePlan(state, "", answers(hit, miss, none, supportHit));
    expect(partialOnly.typed.decision.kind === "decided" && partialOnly.typed.decision.transition).toMatchObject({
      result: "partial", added: ["A"],
    });
    expect(partialOnly.typed.formal).toEqual({ kind: "none", reason: "not_complete" });
    const unavailable = buildT3AutoPlan({
      expectation: {
        roomId: f.roomId, actorId: f.actorId, playerId: f.actorId,
        clientTurnId: "c1-unavailable",
        request: { mode: "addressed", target: T3_TARGET_ID, content: "你进去做什么？" },
      },
      before: { state: structuredClone(state), seq: 9 },
      bridgeHistory: [],
      step: T3_STEP,
      decision: { kind: "unavailable", code: "timeout" },
    });
    expect(unavailable.formal).toEqual({ kind: "none", reason: "no_decision" });

    expect(buildT3FormalPermit(state, f.actorId, T3_TARGET_ID)).toMatchObject({
      kind: "candidate", taskId: "t3", testimonyId: T3_TASK.testimony!.id, testimonyText: TESTIMONY,
    });
    expect(buildT3FormalPermit(state, f.actorId, "npc_closed_jin")).toEqual({ kind: "none", reason: "wrong_target" });
    expect(buildT3FormalPermit(state, f.actorId, "npc_closed_lin")).toEqual({ kind: "none", reason: "wrong_target" });

    const absent = structuredClone(state);
    absent.room.scene.presentIds = absent.room.scene.presentIds.filter((id) => id !== T3_TARGET_ID);
    expect(buildT3FormalPermit(absent, f.actorId, T3_TARGET_ID)).toEqual({ kind: "none", reason: "target_absent" });

    const delivered = structuredClone(state);
    delivered.entities[T3_TARGET_ID]!.attrs["story_testimony"] = T3_TASK.testimony!.id;
    expect(buildT3FormalPermit(delivered, f.actorId, T3_TARGET_ID)).toEqual({ kind: "none", reason: "already_delivered" });

    const wrongStep = structuredClone(state);
    wrongStep.entities[f.actorId]!.attrs[closedStacks.keys.step] = "t4";
    expect(buildT3FormalPermit(wrongStep, f.actorId, T3_TARGET_ID)).toEqual({ kind: "none", reason: "wrong_step" });
  });

  it("绑定校验拒绝异房/异玩家/异目标/异客户端ID/异步/异 reservation；非本端口计划 fail closed", async () => {
    await bootAtT3("g4-c1-binding-");
    const state = await f.deps.store.snapshot(f.roomId);
    const plan = makePlan(state, "", answers(hit, hit, none, supportHit));
    expect(checkT3AutoBinding({
      roomId: f.roomId, playerId: f.actorId, clientTurnId: plan.typed.binding.clientTurnId,
      seq: 10, plan: plan.outer, state,
    }, plan.typed)).toEqual({ ok: true });
    expect(checkT3AutoBinding({
      roomId: "other-room", playerId: f.actorId, clientTurnId: plan.typed.binding.clientTurnId,
      seq: 10, plan: plan.outer, state,
    }, plan.typed)).toEqual({ ok: false, reason: "room" });
    expect(checkT3AutoBinding({
      roomId: f.roomId, playerId: "someone", clientTurnId: plan.typed.binding.clientTurnId,
      seq: 10, plan: plan.outer, state,
    }, plan.typed)).toEqual({ ok: false, reason: "player" });
    expect(checkT3AutoBinding({
      roomId: f.roomId, playerId: f.actorId, clientTurnId: "other-turn",
      seq: 10, plan: plan.outer, state,
    }, plan.typed)).toEqual({ ok: false, reason: "clientTurnId" });
    expect(checkT3AutoBinding({
      roomId: f.roomId, playerId: f.actorId, clientTurnId: plan.typed.binding.clientTurnId,
      seq: 11, plan: plan.outer, state,
    }, plan.typed)).toEqual({ ok: false, reason: "seq" });

    const wrongReservation = { ...plan.outer, reservation: { ...plan.outer.reservation!, expectedSeq: 8 } };
    expect(checkT3AutoBinding({
      roomId: f.roomId, playerId: f.actorId, clientTurnId: plan.typed.binding.clientTurnId,
      seq: 10, plan: wrongReservation, state,
    }, plan.typed)).toEqual({ ok: false, reason: "reservation" });

    // 生产 adapter 不认外部构造的计划对象。
    const port = new StoryT3AutoAttemptPort(f.deps);
    const session = await f.deps.conversation!.host.open({
      roomId: f.roomId, participants: state.room.scene.presentIds,
    });
    const utterance: Utterance = {
      id: "utt_foreign", speaker: f.actorId, mode: "addressed", target: T3_TARGET_ID, content: "你进去做什么？",
    };
    expect(await port.finalize({
      roomId: f.roomId, state, session, clientTurnId: "foreign", seq: 10,
      playerId: f.actorId, utterance, plan: plan.outer, deliveries: [],
    })).toEqual({ kind: "veto" });
    expect(await port.settle({
      roomId: f.roomId, state, session, clientTurnId: "foreign", seq: 10,
      playerId: f.actorId, utterance, plan: plan.outer, targetPublished: true,
    })).toEqual({ kind: "none" });
  });

  it("真实 validateUtterance/deliver 副本：仅逐字正式证词通过；动作/cover/notice/改写/换人/私聊/多副本均拒绝", async () => {
    await bootAtT3("g4-c1-delivery-");
    const state = await f.deps.store.snapshot(f.roomId);
    const plan = makePlan(state, "", answers(hit, hit, none, supportHit));

    const exact = targetCopy(state, TESTIMONY);
    expect(exact).toHaveLength(1);
    expect(await checkT3CompleteDelivery(await finalizeInput(plan, exact), plan.typed)).toEqual({ ok: true });
    expect(await checkT3CompleteDelivery(
      await finalizeInput(plan, targetCopy(state, `  ${TESTIMONY}\n`)),
      plan.typed,
    )).toEqual({ ok: true });

    const action = targetCopy(state, TESTIMONY, { action: "点头" });
    expect(action[0]!.action).toBe("点头");
    expect(await checkT3CompleteDelivery(await finalizeInput(plan, action), plan.typed)).toEqual({
      ok: false, reason: "extra_action",
    });

    const withNotice = { ...exact[0]!, notice: "附带提示" };
    expect(await checkT3CompleteDelivery(await finalizeInput(plan, [withNotice]), plan.typed)).toEqual({
      ok: false, reason: "extra_notice",
    });
    const withCover = { ...exact[0]!, coverAction: "凑耳" };
    expect(await checkT3CompleteDelivery(await finalizeInput(plan, [withCover]), plan.typed)).toEqual({
      ok: false, reason: "extra_cover",
    });
    const duplicate = [exact[0]!, structuredClone(exact[0]!)];
    expect(await checkT3CompleteDelivery(await finalizeInput(plan, duplicate), plan.typed)).toEqual({
      ok: false, reason: "multiple_deliveries",
    });
    const changedSpeaker = targetCopy(state, TESTIMONY, { speaker: "npc_closed_jin" });
    expect(await checkT3CompleteDelivery(await finalizeInput(plan, changedSpeaker), plan.typed)).toEqual({
      ok: false, reason: "wrong_speaker",
    });
    const privateMode = targetCopy(state, TESTIMONY, { mode: "dm" });
    expect(await checkT3CompleteDelivery(await finalizeInput(plan, privateMode), plan.typed)).toEqual({
      ok: false, reason: "wrong_mode",
    });
    const wrongTarget = { ...exact[0]!, target: "npc_closed_jin" };
    expect(await checkT3CompleteDelivery(await finalizeInput(plan, [wrongTarget]), plan.typed)).toEqual({
      ok: false, reason: "wrong_target",
    });
    const wrongRecipient = { ...exact[0]!, to: "npc_closed_jin" };
    expect(await checkT3CompleteDelivery(await finalizeInput(plan, [wrongRecipient]), plan.typed)).toEqual({
      ok: false, reason: "wrong_recipient",
    });

    for (const content of [
      "我借你的卡进了侧门，只是去拿一本复本；正本还在架上。",
      `不是。${TESTIMONY}`,
      `${TESTIMONY}没有别的事。`,
      `“${TESTIMONY}”`,
      `${TESTIMONY}${TESTIMONY}`,
      "我借你的卡进了侧门。",
    ]) {
      const check = await checkT3CompleteDelivery(await finalizeInput(plan, targetCopy(state, content)), plan.typed);
      expect(check.ok, content).toBe(false);
    }
  });

  it("部分点计划与过期/已交付/离场状态都拒绝正式交付；校验无副作用", async () => {
    await bootAtT3("g4-c1-stale-");
    const state = await f.deps.store.snapshot(f.roomId);
    const complete = makePlan(state, "", answers(hit, hit, none, supportHit));
    const exact = targetCopy(state, TESTIMONY);
    const partial = makePlan(state, "", answers(hit, miss, none, supportHit));
    expect(await checkT3CompleteDelivery(await finalizeInput(partial, exact), partial.typed)).toEqual({
      ok: false, reason: "plan_not_complete",
    });

    const staleStep = await finalizeInput(complete, exact);
    staleStep.state.entities[f.actorId]!.attrs[closedStacks.keys.step] = "t4";
    expect(await checkT3CompleteDelivery(staleStep, complete.typed)).toEqual({
      ok: false, reason: "binding:state_step",
    });
    const delivered = await finalizeInput(complete, exact);
    delivered.state.entities[T3_TARGET_ID]!.attrs["story_testimony"] = T3_TASK.testimony!.id;
    expect(await checkT3CompleteDelivery(delivered, complete.typed)).toEqual({
      ok: false, reason: "stale_permit:already_delivered",
    });
    const absent = await finalizeInput(complete, exact);
    absent.state.room.scene.presentIds = absent.state.room.scene.presentIds.filter((id) => id !== T3_TARGET_ID);
    expect(await checkT3CompleteDelivery(absent, complete.typed)).toEqual({
      ok: false, reason: "stale_permit:target_absent",
    });
    expect(absent.state.entities[f.actorId]!.attrs[closedStacks.keys.step]).toBe("t3");
  });
});
