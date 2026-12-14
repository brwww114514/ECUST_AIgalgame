/**
 * Web 显式核对的纯状态机与请求分类。
 *
 * 这一层只做三件事：把“逻辑提交快照”和当前草稿分开、校验服务端成功包、
 * 把 HTTP/网络错误分成可复用同一 payload 的技术失败与确定失败。
 * 不读 localStorage、不推导私有点、不自动调用 Jev。
 */
import { GameError, HttpError } from "./http.ts";
import { TimeoutError } from "./timeout.ts";
import {
  STORY_VERIFY_RESULTS,
  StoryApiError,
  type Investigation,
  type StorySubmit,
  type StoryVerifyResult,
} from "./story-api.ts";
import { validateStoryPayload } from "./story-view-validate.ts";

export { STORY_VERIFY_RESULTS };
export type { StoryVerifyResult };
export type VerifyResult = StoryVerifyResult;

export interface VerifyDraft {
  roomId: string;
  actorId: string;
  step: string;
  target?: string;
  text: string;
}

export interface VerifyRequest extends VerifyDraft {
  clientTurnId: string;
}

export interface VerifyAttempt {
  request: VerifyRequest;
  draftKey: string;
  phase: "unconfirmed" | "confirmed";
}

export type VerifyErrorKind = "technical" | "deterministic" | "bad-success";

export interface VerifyError {
  kind: VerifyErrorKind;
  code?: string;
  status?: number;
  retryable: boolean;
  message: string;
}

export type VerifyOutcome =
  | {
      phase: "confirmed";
      investigation: Investigation;
      facts: string[];
      accepted?: boolean;
      result?: StoryVerifyResult;
      replay: boolean;
    }
  | { phase: "unconfirmed"; error: VerifyError }
  | { phase: "failed"; error: VerifyError }
  | { phase: "inactive" };

export interface VerifyAttemptResult {
  request: VerifyRequest;
  attempt: VerifyAttempt;
}

const FIVE = new Set<string>(STORY_VERIFY_RESULTS);
const RETRY_CODES = new Set([
  "E_TURN_BUSY", "E_STORE_FAULT", "E_JEV_UNAVAILABLE", "E_JEV_TIMEOUT", "E_JEV_FORMAT", "E_UPSTREAM", "E_RATE_LIMITED",
]);
const DEFINITE_CODES = new Set([
  "E_PRECONDITION", "E_SCHEMA_INVALID", "E_ROOM_NOT_FOUND", "E_UNAUTHORIZED", "E_FORBIDDEN", "E_TARGET_NOT_PRESENT",
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** 读取序号：晚发出/写成功会让早先发出、晚返回的 GET 失效。 */
export class ViewSequence {
  private seq = 0;

  next(): number {
    this.seq += 1;
    return this.seq;
  }

  invalidate(): void {
    this.seq += 1;
  }

  isCurrent(token: number): boolean {
    return token === this.seq;
  }
}

/** 写操作所有权：同代本人 finally 必须释放；旧操作不能解新锁。 */
export class OperationOwnership {
  private seq = 0;
  private active: number | null = null;

  begin(): number | null {
    if (this.active !== null) return null;
    this.active = this.seq += 1;
    return this.active;
  }

  isHeld(): boolean {
    return this.active !== null;
  }

  owns(token: number): boolean {
    return this.active === token;
  }

  end(token: number): void {
    if (this.active === token) this.active = null;
  }

  reset(): void {
    this.active = null;
    this.seq += 1;
  }
}

export function normalizeTarget(target: string | undefined | null): string | undefined {
  return typeof target === "string" && target.length > 0 ? target : undefined;
}

/** 身份/房间/步骤/目标（缺省归一）/原文共同决定“是不是同一份草稿”。 */
export function draftKey(draft: VerifyDraft): string {
  return JSON.stringify([draft.roomId, draft.actorId, draft.step, normalizeTarget(draft.target) ?? null, draft.text]);
}

/**
 * 生成一次逻辑提交。只有“上一次技术未确认且草稿完全相同”才复用同一 clientTurnId；
 * 已确认（含拒绝）、确定失败、改文/改对象/换步/换房都生成新 ID。
 */
export function nextVerifyRequest(
  previous: VerifyAttempt | null,
  draft: VerifyDraft,
  idFactory: () => string,
): VerifyAttemptResult {
  const key = draftKey(draft);
  if (previous?.phase === "unconfirmed" && previous.draftKey === key) {
    return { request: previous.request, attempt: previous };
  }
  const request: VerifyRequest = {
    roomId: draft.roomId,
    actorId: draft.actorId,
    step: draft.step,
    ...(normalizeTarget(draft.target) ? { target: normalizeTarget(draft.target) } : {}),
    text: draft.text,
    clientTurnId: idFactory(),
  };
  return { request, attempt: { request, draftKey: key, phase: "unconfirmed" } };
}

export function isFiveResult(value: unknown): value is StoryVerifyResult {
  return typeof value === "string" && FIVE.has(value);
}

export type ValidStorySubmit =
  | {
      ok: true;
      investigation: Investigation;
      facts: string[];
      accepted?: boolean;
      result?: StoryVerifyResult;
      replay: boolean;
    }
  | { ok: false; error: VerifyError };

/**
 * 成功包必须自洽：有 result 时只有 complete 允许 accepted=true；
 * result 不是五态、accepted 缺失/矛盾、investigation/facts 缺失都按坏成功包拒绝。
 * 没有 result 的 v1 包仍按 accepted 消费，旧 t3 回执也走这条。
 */
export function validateStorySubmit(value: unknown): ValidStorySubmit {
  const body = record(value);
  const bad = (message: string): ValidStorySubmit => ({
    ok: false,
    error: { kind: "bad-success", retryable: false, message },
  });
  if (!body) return bad("核对返回为空。");
  if (!validateStoryPayload(body)) {
    return bad("核对返回的调查进度或事实结构不完整。");
  }
  if (typeof body.accepted !== "boolean") return bad("核对返回缺少 accepted。");
  if (body.replay !== undefined && typeof body.replay !== "boolean") return bad("核对返回的 replay 不合法。");
  let result: StoryVerifyResult | undefined;
  if (body.result !== undefined) {
    if (!isFiveResult(body.result)) return bad("核对返回了未知的五态结果。");
    result = body.result;
    const accepted = result === "complete";
    if (body.accepted !== accepted) return bad("核对返回的 accepted 与 result 矛盾。");
  }
  return {
    ok: true,
    investigation: body.investigation as Investigation,
    facts: body.facts as string[],
    ...(body.accepted === undefined ? {} : { accepted: body.accepted }),
    ...(result ? { result } : {}),
    replay: body.replay === true,
  };
}

export function classifyVerifyError(error: unknown): VerifyError {
  const e = record(error) ?? {};
  const code = typeof e.code === "string" ? e.code : undefined;
  const status = typeof e.status === "number" ? e.status : undefined;
  const retryableFlag = typeof e.retryable === "boolean" ? e.retryable : undefined;
  const message = error instanceof Error && error.message ? error.message : "核对暂时无法提交。";

  if (error instanceof TimeoutError || error instanceof TypeError) {
    return { kind: "technical", message, retryable: true };
  }
  if (code && RETRY_CODES.has(code)) {
    return { kind: "technical", code, status, message, retryable: true };
  }
  if (retryableFlag === true || (status !== undefined && (status >= 500 || status === 429))) {
    return { kind: "technical", code, status, message, retryable: true };
  }
  if (code && DEFINITE_CODES.has(code)) {
    return { kind: "deterministic", code, status, message, retryable: false };
  }
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 409) {
    // 409 不一定同类：只有上面的 E_TURN_BUSY/E_STORE_FAULT 等才允许复用同一请求；
    // 其余 409（含前置失败）不自动重发，避免死循环。
    return { kind: "deterministic", code, status, message, retryable: false };
  }
  if (error instanceof StoryApiError || error instanceof HttpError || error instanceof GameError) {
    return { kind: "deterministic", code, status, message, retryable: false };
  }
  return { kind: "technical", message, retryable: true };
}

export async function submitVerify(
  request: VerifyRequest,
  api: (request: VerifyRequest, signal: AbortSignal) => Promise<StorySubmit>,
  signal: AbortSignal,
): Promise<VerifyOutcome> {
  try {
    const raw = await api(request, signal);
    const checked = validateStorySubmit(raw);
    if (!checked.ok) return { phase: "failed", error: checked.error };
    return {
      phase: "confirmed",
      investigation: checked.investigation,
      facts: checked.facts,
      ...(checked.accepted === undefined ? {} : { accepted: checked.accepted }),
      ...(checked.result ? { result: checked.result } : {}),
      replay: checked.replay,
    };
  } catch (error) {
    if (signal.aborted) return { phase: "inactive" };
    const classified = classifyVerifyError(error);
    return { phase: classified.kind === "technical" ? "unconfirmed" : "failed", error: classified };
  }
}

/** 只有真正完成（或有 result 前的 v1 accepted）才清原稿；partial/unchanged/clarify/conflict 保留供继续核对。 */
export function clearDraftAfter(outcome: VerifyOutcome): boolean {
  if (outcome.phase !== "confirmed") return false;
  return outcome.result === "complete" || (outcome.result === undefined && outcome.accepted === true);
}

export interface DraftSnapshot {
  roomId: string;
  actorId: string;
  step: string;
  target?: string;
  text: string;
  talkingId: string | null;
}

export interface VerifyCompletion {
  result?: VerifyResult;
  accepted?: boolean;
  completedStep?: string;
}

function sameTarget(left: string | undefined, right: string | undefined): boolean {
  return normalizeTarget(left) === normalizeTarget(right);
}

/**
 * 首发与重试共用的清稿判定：原始 request 必须等于点击时快照，点击时快照必须等于
 * 完成时真实草稿；complete 推进步骤时只允许新步骤等于服务端返回步骤，target 随步骤变化，
 * 但房间/身份/原文/选中对象仍必须一致。重试旧请求时点击草稿是新内容，因此不会误清。
 */
export function shouldClearDraft(
  request: VerifyRequest,
  click: DraftSnapshot,
  completion: DraftSnapshot,
  done: VerifyCompletion,
): boolean {
  const clears = done.result === "complete" || (done.result === undefined && done.accepted === true);
  if (!clears) return false;
  if (request.roomId !== click.roomId || request.actorId !== click.actorId || request.step !== click.step) return false;
  if (request.text !== click.text || !sameTarget(request.target, click.target)) return false;
  if (request.roomId !== completion.roomId || request.actorId !== completion.actorId) return false;
  if (click.text !== completion.text || click.talkingId !== completion.talkingId) return false;
  if (click.step !== completion.step) {
    return Boolean(done.completedStep) && completion.step === done.completedStep;
  }
  return sameTarget(click.target, completion.target);
}

/** 只生成给玩家看的文案；不显示 A/B/X、评分、答案，也不复制服务端 facts。 */
export function verifyFeedbackText(outcome: VerifyOutcome): string {
  if (outcome.phase === "inactive") return "";
  if (outcome.phase === "unconfirmed") {
    return "核对未确认：网络或服务暂时没有回复，原稿已保留；可以重试上次核对（同一请求）。";
  }
  if (outcome.phase === "failed") {
    if (outcome.error.kind === "bad-success") return "核对结果无法确认，原稿已保留；请重试或刷新。";
    return `核对未提交：${outcome.error.message}`;
  }
  const prefix = outcome.replay ? "上次结果：" : "";
  if (outcome.result === "complete") return `${prefix}核对完成，进度已更新。`;
  if (outcome.result === "partial") return `${prefix}已记录这次的部分内容，还没有完成；可以继续追问，或继续核对。`;
  if (outcome.result === "unchanged") return `${prefix}这次没有形成新的核对进展；可以继续聊天或换个问法。`;
  if (outcome.result === "clarify") return `${prefix}没有核对通过：请说清你要核对的是哪件事、哪个人。`;
  if (outcome.result === "conflict") return `${prefix}这次核对没有对上已知线索；可以继续追问，或换一种说法。`;
  if (outcome.accepted === true) return `${prefix}核对已提交，进度已更新。`;
  if (outcome.accepted === false) return `${prefix}核对未通过；可以继续聊天、补充后再核对。`;
  return `${prefix}核对已提交。`;
}
