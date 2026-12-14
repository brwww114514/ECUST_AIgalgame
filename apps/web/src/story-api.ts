import { GameError, apiFetch, httpErrorFrom, jsonHeaders } from "./http.ts";
import { validateInvestigation } from "./story-view-validate.ts";

export const CLOSED_STACKS_SCENARIO = "closed_stacks";

export interface StoryProp {
  id: string;
  name: string;
  action: string;
  x: number;
  y: number;
  locId: string;
}

export interface EvidenceView {
  id: string;
  name: string;
  text: string;
  source: string;
  showTo: string[];
}

export interface VerifyView {
  ready: boolean;
  missing: { id: string; name: string }[];
  target?: string;
  atLocation?: boolean;
  targetPresent?: boolean;
}

export interface EndingChoice {
  id: "police" | "principal" | "broker" | "keep";
  label: string;
  confirm: string;
}

export interface Investigation {
  step: string;
  completed: number;
  total: number;
  briefing: { identity: string; situation: string; objective: string };
  current: {
    title: string; detail: string; location: string; locId: string; clue: string; target?: string; props: StoryProp[];
  } | null;
  evidence: EvidenceView[];
  verify: VerifyView | null;
  endings: EndingChoice[];
  journal: string[];
}

export type InvestigationAction =
  | { kind: "inspect"; propId: string }
  | { kind: "verify"; text: string; target?: string; clientTurnId: string }
  | { kind: "ending"; choice: EndingChoice["id"]; confirm: true; clientTurnId: string };

export interface StoryView {
  ok: true;
  roomId: string;
  arcId: string;
  step: string;
  route: string;
  investigation: Investigation;
}

export const STORY_VERIFY_RESULTS = ["complete", "partial", "unchanged", "clarify", "conflict"] as const;
export type StoryVerifyResult = (typeof STORY_VERIFY_RESULTS)[number];

export interface StorySubmit {
  investigation: Investigation;
  facts: string[];
  accepted?: boolean;
  /** 仅 v2 核对返回；v1 旧回执没有该字段。 */
  result?: StoryVerifyResult;
  ending?: { id: string; label: string; reply: string };
  replay?: boolean;
}

/** 剧情写入口的稳定错误：保留 HTTP 状态，避免把 409 前置失败与 409 房间忙混为一类。 */
export class StoryApiError extends GameError {
  readonly status: number;

  constructor(status: number, code: string, message: string, retryable?: boolean) {
    super(code, message, retryable);
    this.name = "StoryApiError";
    this.status = status;
  }
}

export function storyPath(roomId: string): string {
  return `/api/v1/rooms/${encodeURIComponent(roomId)}/story`;
}

export async function fetchStoryView(roomId: string, signal?: AbortSignal): Promise<StoryView> {
  const res = await apiFetch(storyPath(roomId), { signal });
  if (!res.ok) throw await httpErrorFrom(res, "剧情");
  const body = (await res.json()) as StoryView | { ok?: false; code?: string; message?: string };
  if (body?.ok !== true) {
    const fail = body as { code?: string; message?: string };
    throw new GameError(fail.code ?? "E_MODULE_FAULT", fail.message ?? "剧情读取失败");
  }
  if (!validateInvestigation(body.investigation)) {
    throw new GameError("E_SCHEMA_INVALID", "剧情返回结构不完整。");
  }
  return body;
}

export function newStoryTurnId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") return cryptoObj.randomUUID();
  return `verify_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

async function postStory(roomId: string, suffix: string, payload: object, signal: AbortSignal): Promise<StorySubmit> {
  const res = await apiFetch(`${storyPath(roomId)}${suffix}`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { code?: string; message?: string; retryable?: boolean };
    throw new StoryApiError(res.status, body.code ?? "E_MODULE_FAULT", body.message ?? "调查暂时无法提交。", body.retryable);
  }
  const body = (await res.json()) as StorySubmit | { ok?: false; code?: string; message?: string };
  if ((body as { ok?: boolean }).ok === false) {
    const fail = body as { code?: string; message?: string; retryable?: boolean };
    throw new StoryApiError(res.status, fail.code ?? "E_MODULE_FAULT", fail.message ?? "调查暂时无法提交。", fail.retryable);
  }
  return body as StorySubmit;
}

export function inspectStory(roomId: string, step: string, propId: string, signal: AbortSignal) {
  return postStory(roomId, "/inspect", { step, propId }, signal);
}

export function verifyStory(
  roomId: string,
  step: string,
  text: string,
  target: string | undefined,
  signal: AbortSignal,
  clientTurnId = newStoryTurnId(),
) {
  return postStory(roomId, "/verify", { step, text, ...(target ? { target } : {}), clientTurnId }, signal);
}

export function endStory(roomId: string, choice: EndingChoice["id"], signal: AbortSignal, clientTurnId = newStoryTurnId()) {
  return postStory(roomId, "/ending", { choice, confirm: true, clientTurnId }, signal);
}
