/** 社交动作客户端（3.12.0 端点）：送礼/聊天，按钮触发，不进回合。 */
import { apiFetch, httpErrorFrom, jsonHeaders } from "./http.ts";

export type SocialAction = "gift" | "talk";

export interface SocialOk {
  ok: true;
  facts: string[];
  applied: number;
}

export async function runSocial(
  roomId: string,
  action: SocialAction,
  args: { npcId?: string; itemId?: string } = {},
): Promise<SocialOk> {
  const res = await apiFetch(`/api/v1/rooms/${encodeURIComponent(roomId)}/social/${action}`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify(args),
  });
  if (!res.ok) throw await httpErrorFrom(res, "社交");
  return (await res.json()) as SocialOk;
}
