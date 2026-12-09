/** 睡觉（3.13.0 端点）：必须回宿舍、傍晚/晚上才可用。 */
import { apiFetch, httpErrorFrom, jsonHeaders } from "./http.ts";

export interface SleepOk {
  ok: true;
  facts: string[];
  applied: number;
  day: number;
  phase: string;
}

export async function runSleep(roomId: string): Promise<SleepOk> {
  const res = await apiFetch(`/api/v1/rooms/${encodeURIComponent(roomId)}/rest/sleep`, {
    method: "POST",
    headers: jsonHeaders,
    body: "{}",
  });
  if (!res.ok) throw await httpErrorFrom(res, "睡觉");
  return (await res.json()) as SleepOk;
}