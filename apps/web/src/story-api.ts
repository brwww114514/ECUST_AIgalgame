import { GameError, apiFetch, httpErrorFrom, jsonHeaders } from "./http.ts";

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
  step: string;
  route: string;
  investigation: Investigation;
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
  return body;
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
