/**
 * 剧情面板 HTTP 层：只读视图 + 现有 b4 影子门（gate / gate/apply）。
 *
 * 判定与写入都在服务端：前端只转发，不自己算推进条件、不改状态。
 */
import { GameError, apiFetch, httpErrorFrom, jsonHeaders } from "./http.ts";

export interface StoryBeat {
  id: string;
  act: number;
  where?: string;
  /** 剧本节点说明；JSON 缺该字段时前端按 id/where 回退（见 story-format.ts） */
  brief?: string;
  next?: string;
}

export interface StoryGateBeat {
  id: string;
  act: number;
  where?: string;
}

export const CLOSED_STACKS_SCENARIO = "closed_stacks";

export interface StoryProp {
  id: string;
  name: string;
  action: string;
  x: number;
  y: number;
  locId: string;
}

export interface Investigation {
  step: string;
  completed: number;
  total: number;
  briefing: { identity: string; situation: string; objective: string };
  current: {
    title: string; detail: string; location: string; locId: string; clue: string; target?: string; props: StoryProp[];
  } | null;
  journal: string[];
}

export type InvestigationAction = { text: string; target?: string } | { propId: string };

export interface StoryView {
  ok: true;
  roomId: string;
  arcId: string;
  title: string;
  step: string;
  route: string;
  gateApplied: boolean;
  status: {
    arc: string;
    marks: string[];
    fate: number | null;
    momentum: number | null;
  };
  beat: StoryBeat | null;
  investigation?: Investigation;
  gate: StoryGateBeat | null;
  /** gate = GALGAME_STORY_GATE=1；apply = 再加 GALGAME_STORY_GATE_APPLY=1 */
  flags: { gate: boolean; apply: boolean };
}

export type GateDecision = "advance" | "hold";

export interface StoryGateResult {
  ok: boolean;
  eligible: boolean;
  decision: GateDecision;
  applied?: boolean;
  reason?: string;
  confidence?: number;
  contextHash?: string;
  blockers?: string[];
  latencyMs?: number;
  code?: string;
}

export function storyPath(roomId: string): string {
  return `/api/v1/rooms/${encodeURIComponent(roomId)}/story`;
}
export function storyGatePath(roomId: string): string {
  return `${storyPath(roomId)}/gate`;
}
export function storyGateApplyPath(roomId: string): string {
  return `${storyGatePath(roomId)}/apply`;
}

/** 当前剧情状态 + 剧本节点说明（只读） */
export async function fetchStoryView(roomId: string, signal?: AbortSignal): Promise<StoryView> {
  const res = await apiFetch(storyPath(roomId), { signal });
  if (!res.ok) throw await httpErrorFrom(res, "剧情");
  const body = (await res.json()) as StoryView | { ok?: false; code?: string; message?: string };
  if (body?.ok !== true) {
    const fail = body as { code?: string; message?: string };
    throw new GameError(fail.code ?? "E_MODULE_FAULT", fail.message ?? "剧情读取失败");
  }
  return body;
}

/** 影子判断（不写状态）；flag 关闭时服务端 404，message 已是可读提示 */
export async function checkStoryGate(roomId: string): Promise<StoryGateResult> {
  const res = await apiFetch(storyGatePath(roomId), { method: "POST" });
  if (!res.ok) throw await httpErrorFrom(res, "剧情推进判断");
  // ok:false 是合法的 gate 结果（模型失败/hold），不折叠成异常，交给面板展示原因。
  return (await res.json()) as StoryGateResult;
}

/** 真正推进：服务端重新判定后经 Arbiter 写 story_gate_b4=true */
export async function applyStoryGate(roomId: string): Promise<StoryGateResult> {
  const res = await apiFetch(storyGateApplyPath(roomId), { method: "POST" });
  if (!res.ok) throw await httpErrorFrom(res, "剧情推进");
  return (await res.json()) as StoryGateResult;
}


export async function submitInvestigation(roomId: string, step: string, action: InvestigationAction, signal: AbortSignal) {
  const res = await apiFetch(storyPath(roomId), {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ step, ...action }),
    signal,
  });
  if (!res.ok) throw await httpErrorFrom(res, "调查");
  return (await res.json()) as { investigation: Investigation; facts: string[] };
}
