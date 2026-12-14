/**
 * G3.2b-C1：t3 单次原子批次构造。
 *
 * 这里只把一次已经完成的 t3 判定落成 Proposal[]，不调用模型、不读 HTTP、
 * 不写库。C1 路由还不消费它；C3 才接生产。批次始终“业务提案在前、回执最后”。
 */
import type { Entity, Proposal, WorldState } from "../../../packages/shared/src/contract/types.ts";
import { closedEvidence, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { proposeAccepted } from "../../../content/story/closed-stacks/closed-stacks-verify.ts";
import {
  canShowEvidence, closedProgress, hasClosedStacks, heldEvidence,
} from "../../../content/story/closed-stacks/closed-stacks.ts";
import type { CandidateTransition } from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import {
  readT3Points, T3_POINTS_ATTR, writeT3PointsProposal, type T3Point, type T3Points,
} from "./story-t3-points.ts";
import {
  T3_STEP, T3_TARGET_ID, verifyReceiptV2Proposal, type T3Receipt, type T3VerifyFeedback,
  type T3VerifyResult,
} from "./story-verify-receipt-v2.ts";
import { isVerifyCauseForRoom, VERIFY_RECEIPT_ATTR, type VerifyExpectation } from "./story-verify-receipt.ts";

export class T3BatchError extends Error {
  readonly code = "E_PRECONDITION" as const;
  constructor(message: string) {
    super(message);
    this.name = "T3BatchError";
  }
}

export interface BuildT3BatchInput {
  expectation: VerifyExpectation;
  player: Entity;
  state: Readonly<WorldState>;
  task: (typeof closedTasks)[number];
  target: Entity;
  prior: T3Points;
  transition: CandidateTransition;
  cause: string;
}

export interface T3Batch {
  proposals: Proposal[];
  receipt: T3Receipt;
  receiptValue: string;
  result: T3VerifyResult;
  feedback: T3VerifyFeedback;
  added: T3Point[];
}

/** 显式核对与自动推进共用的纯业务输入；不含回执、cause 或调用方自由文本。 */
export interface BuildT3BusinessInput {
  player: Entity;
  state: Readonly<WorldState>;
  task: (typeof closedTasks)[number];
  target: Entity;
  prior: T3Points;
  transition: CandidateTransition;
}

export interface T3BusinessBatch {
  /** 只含真实业务提案；非推进结果为空数组，绝不生成显式核对回执。 */
  proposals: Proposal[];
  result: T3VerifyResult;
  added: T3Point[];
}

/** 自动分支使用自己的报告来源，不沿用显式 story.verify 标注；显式默认保持不变。 */
export interface BuildT3BusinessOptions {
  by?: string;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new T3BatchError(message);
}

function requirePoint(value: string): T3Point {
  assert(value === "A" || value === "B", "t3 进度只能是 A 或 B");
  return value;
}

function validateTransition(prior: T3Points, transition: CandidateTransition): T3Point[] {
  const added = transition.added;
  assert(new Set(added).size === added.length, "t3 本轮新增单点不能重复");
  for (const point of added) assert(point === "A" || point === "B", "t3 本轮新增单点越界");
  if (transition.result === "partial") {
    assert(prior === "", "partial 只能从本人空进度开始");
    assert(added.length === 1, "partial 必须恰好新增一个单点");
    assert(transition.points === requirePoint(added[0]!), "partial 回执的进度与新增单点不一致");
    return added;
  }
  if (transition.result === "complete") {
    assert(transition.points === "", "complete 必须清空单点进度");
    assert(added.length > 0 && added.length <= 2, "complete 必须新增至少一个单点");
    const all = new Set<string>([...(prior ? [prior] : []), ...added]);
    assert(all.size === 2 && all.has("A") && all.has("B"), "complete 必须合齐 A+B");
    assert(added.every((point) => !prior.includes(point)), "complete 的新增单点不能与 prior 重复");
    return added;
  }
  assert(transition.points === prior, "非推进结果必须保留原单点");
  assert(added.length === 0, "非推进结果不能新增单点");
  return [];
}

/**
 * 显式核对与自动推进共用的纯业务批次：只读权威状态并产出业务 Proposal。
 *
 * 校验同房 active 本人、当前任务/目标在场、证据与 prior/transition 一致；
 * partial 只新增一个点，complete 复用 proposeAccepted 的 step/证据/双方记忆等，
 * 非推进结果零业务提案。这里绝不生成显式 v2 回执，也不接收 cause。
 */
export function buildT3Business(input: BuildT3BusinessInput, options: BuildT3BusinessOptions = {}): T3BusinessBatch {
  const { player, state, task, target, prior, transition } = input;
  assert(player.kind === "plr", "t3 批次的主体必须是玩家");
  const actualPlayer = state.entities[player.id];
  assert(actualPlayer?.id === player.id && actualPlayer.kind === "plr" &&
    actualPlayer.status === "active" && !actualPlayer.tombstonedAt, "t3 玩家不在当前房间或不是 active 本人");
  assert(state.room.members.some((member) => member.actorId === actualPlayer.id && member.role === "player"),
    "t3 玩家不在当前房间成员中");
  assert(hasClosedStacks(actualPlayer), "t3 批次属于《闭架》调查");
  const { step, index, ending } = closedProgress(actualPlayer);
  assert(!ending && step === T3_STEP, `t3 批次只处理当前 ${T3_STEP}`);
  const currentTask = closedTasks[index];
  assert(currentTask?.id === T3_STEP, "t3 批次拿到的任务不是当前任务");
  assert(task.id === currentTask.id, "t3 批次的任务与当前任务不一致");
  assert(currentTask.doneOnTalk === T3_TARGET_ID && target.id === T3_TARGET_ID,
    "t3 批次的目标必须是剧本指定的陈默");
  const actualTarget = state.entities[target.id];
  assert(actualTarget?.id === target.id && actualTarget.kind === "npc" &&
    actualTarget.status === "active" && !actualTarget.tombstonedAt, "t3 目标不在场");
  assert(state.room.scene.locId === currentTask.doneAtLoc, "t3 批次不在指定场景");
  assert(state.room.scene.presentIds.includes(actualPlayer.id), "玩家不在 t3 场景");
  assert(state.room.scene.presentIds.includes(actualTarget.id), "陈默不在 t3 场景");

  const held = heldEvidence(actualPlayer);
  const evidence = currentTask.requires.map((id) => {
    const entry = closedEvidence.get(id);
    assert(entry && held.has(id), "t3 批次缺少当前任务所需的已持有证据");
    assert(canShowEvidence(id, actualTarget.id), "t3 批次的证据不能出示给当前目标");
    return { id: entry.id, name: entry.name, text: entry.text };
  });
  const actual = readT3Points(actualPlayer.attrs[T3_POINTS_ATTR]);
  if (!actual.ok) throw new T3BatchError(actual.message);
  assert(actual.points === prior, "传入的 prior 与真实玩家进度不一致");

  const added = validateTransition(prior, transition);
  const proposals: Proposal[] = [];
  if (transition.result === "partial") {
    const point = requirePoint(added[0]!);
    proposals.push(writeT3PointsProposal(actualPlayer.id, point, "t3 取得单个要点"));
  } else if (transition.result === "complete") {
    proposals.push(...proposeAccepted(actualPlayer, state, currentTask, actualTarget, evidence));
    if (prior !== "") {
      proposals.push(writeT3PointsProposal(actualPlayer.id, "", "t3 合齐后清空单点"));
    }
  }
  const labelled = options.by
    ? proposals.map((proposal) => ({ ...proposal, by: options.by }))
    : proposals;
  return { proposals: labelled, result: transition.result, added };
}

/**
 * 构造一次真实显式裁决批次。调用方必须已经在锁内完成房间/玩家/步骤/场景/目标
 * 与回执未命中检查；这里再核对批次自身的形状与目标，避免拼错。
 */
export function buildT3Batch(input: BuildT3BatchInput): T3Batch {
  const { expectation, player, state, task, target, prior, transition, cause } = input;
  assert(expectation.step === T3_STEP, `t3 批次只处理 ${T3_STEP}`);
  assert(task.id === T3_STEP, "t3 批次拿到的任务不是 t3");
  assert(task.doneOnTalk === T3_TARGET_ID && target.id === T3_TARGET_ID,
    "t3 批次的目标必须是剧本指定的陈默");
  assert(target.kind === "npc" && target.status === "active", "t3 目标不在场");
  assert(state.room.scene.locId === task.doneAtLoc, "t3 批次不在指定场景");
  assert(state.room.scene.presentIds.includes(player.id), "玩家不在 t3 场景");
  assert(state.room.scene.presentIds.includes(target.id), "陈默不在 t3 场景");
  assert(isVerifyCauseForRoom(cause, expectation.roomId), "t3 批次 cause 形状不合法");

  const business = buildT3Business({ player, state, task, target, prior, transition });
  const receipt = verifyReceiptV2Proposal(expectation, business.result, business.added);
  return {
    proposals: [...business.proposals, receipt.proposal],
    receipt: receipt.receipt,
    receiptValue: receipt.value,
    result: business.result,
    feedback: receipt.receipt.fb,
    added: business.added,
  };
}

/** 供 C1 测试/后续 C3 使用：批次中最后一个提案必须是回执。 */
export function isT3ReceiptLast(batch: T3Batch): boolean {
  const last = batch.proposals.at(-1);
  return last?.op === "attr.set" &&
    (last.args as { key?: unknown }).key === VERIFY_RECEIPT_ATTR;
}
