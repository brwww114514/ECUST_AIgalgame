/**
 * V2 会话的原始请求保存、结局分类与重试选择。
 *
 * 不是按台词/错误文案猜：服务端明确标记 retryable 的错误（当前是最终落盘
 * flush 失败的 E_STORE_FAULT）与流中断的 unconfirmed 才允许用同一份原始请求
 * （尤其同一个 clientTurnId 与完整 payload）手动重试；终态/已提交/等待中
 * 一律不可重放。App 的 retry 按钮直接使用这里的 select 结果。
 */
import {
  runConversationAuto,
  runConversationTurn,
  runConversationUtterance,
  type ConversationStreamHandlers,
  type UtteranceDraft,
} from "./conversation-api.ts";

export type ConversationEntry = "utterance" | "turn" | "auto";

export interface ConversationRequestRecord {
  roomId: string;
  actorId: string;
  /** 当次实际使用的 clientTurnId；重试必须原样复用 */
  clientTurnId: string;
  entry: ConversationEntry;
  /** 去掉首尾空白后的原始玩家文本（展示/旧 lastTurn 口径） */
  text: string;
  /** 入口实际发送的 input：turns 别名路径的精确文本（含对某人的前缀） */
  input: string;
  target: { id: string; name: string } | null;
  utterance?: UtteranceDraft;
  auto: boolean;
}

export function makeConversationRequest(args: {
  roomId: string;
  actorId: string;
  clientTurnId: string;
  entry: ConversationEntry;
  text: string;
  input: string;
  target: { id: string; name: string } | null;
  utterance?: UtteranceDraft;
  auto?: boolean;
}): ConversationRequestRecord {
  const utterance = args.utterance ? { ...args.utterance } : undefined;
  return {
    roomId: args.roomId,
    actorId: args.actorId,
    clientTurnId: args.clientTurnId,
    entry: args.entry,
    text: args.text,
    input: args.input,
    target: args.target ? { ...args.target } : null,
    ...(utterance ? { utterance } : {}),
    auto: args.auto === true || args.entry === "auto",
  };
}

/** 使用原始记录重发：入口、ID、target、mode/content/action、auto 全部不改。 */
export async function sendConversationRequest(
  request: ConversationRequestRecord,
  handlers: ConversationStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  if (request.entry === "auto") {
    return runConversationAuto(request.roomId, request.actorId, request.clientTurnId, handlers, signal);
  }
  if (request.entry === "utterance") {
    if (!request.utterance) throw new Error("缺少 V2 utterance 原始记录，不能重发");
    return runConversationUtterance(
      request.roomId,
      request.actorId,
      request.utterance,
      request.clientTurnId,
      handlers,
      signal,
    );
  }
  return runConversationTurn(
    request.roomId,
    request.actorId,
    request.input,
    request.clientTurnId,
    handlers,
    signal,
    request.target?.id,
  );
}

export type ConversationOutcomeKind = "retryable" | "unconfirmed" | "terminal" | "settled";

export interface ConversationOutcome {
  kind: ConversationOutcomeKind;
  retryable: boolean;
}

export type ConversationOutcomeInput =
  | { type: "error"; code: string; retryable?: boolean }
  | { type: "unconfirmed" }
  | { type: "committed" };

export function classifyConversationOutcome(input: ConversationOutcomeInput): ConversationOutcome {
  if (input.type === "committed") return { kind: "settled", retryable: false };
  if (input.type === "unconfirmed") return { kind: "unconfirmed", retryable: true };
  if (input.retryable === true) return { kind: "retryable", retryable: true };
  return { kind: "terminal", retryable: false };
}

export function classifyConversationError(input: { code: string; retryable?: boolean }): ConversationOutcome {
  return classifyConversationOutcome({ type: "error", ...input });
}

export type ConversationRequestStatus = "pending" | ConversationOutcomeKind;

export interface SavedConversationRequest {
  request: ConversationRequestRecord;
  status: ConversationRequestStatus;
}

/**
 * 只有当前保存的仍是这一次请求时才更新；切房/清空后迟到回调不能重建，
 * 也绝不让旧请求覆盖新请求的状态。
 */
export function updateConversationOutcome(
  saved: SavedConversationRequest | null,
  request: ConversationRequestRecord,
  outcome: ConversationOutcome,
): SavedConversationRequest | null {
  if (!saved) return null;
  if (
    saved.request.clientTurnId !== request.clientTurnId
    || saved.request.roomId !== request.roomId
    || saved.request.actorId !== request.actorId
  ) return saved;
  return { ...saved, status: outcome.kind };
}

/**
 * 真实 retry 按钮的唯一 V2 选择入口：只返回当前房间/角色下明确可重试或未确认的
 * 原始请求；终态、已提交、等待中或跨房间/角色的记录一律不重放。
 */
export function selectRetryableConversationRequest(
  saved: SavedConversationRequest | null | undefined,
  current: { roomId: string; actorId: string },
): ConversationRequestRecord | null {
  if (!saved) return null;
  if (saved.status !== "retryable" && saved.status !== "unconfirmed") return null;
  const request = saved.request;
  if (!request.clientTurnId) return null;
  if (request.roomId !== current.roomId || request.actorId !== current.actorId) return null;
  return request;
}
