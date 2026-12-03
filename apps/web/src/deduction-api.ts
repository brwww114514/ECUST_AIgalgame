/** 推理板动作客户端（3.9.0 契约端点 POST /rooms/:roomId/deduction/:action） */
import { apiFetch, httpErrorFrom, jsonHeaders } from "./http.ts";

export type DeductionAction = "board" | "link" | "accuse";

export interface DeductionOk {
  ok: true;
  facts: string[];
  applied: number;
  board: string | null;
  /** 非致命告警（如投影落盘失败） */
  warning?: string;
}

export interface DeductionReq {
  action: DeductionAction;
  question?: string;
  answer?: string;
}

export function deductionPath(roomId: string, action: DeductionAction): string {
  return `/api/v1/rooms/${encodeURIComponent(roomId)}/deduction/${action}`;
}

export async function runDeduction(
  roomId: string,
  req: DeductionReq,
  signal?: AbortSignal,
): Promise<DeductionOk> {
  const body = req.question && req.answer ? { question: req.question, answer: req.answer } : {};
  const res = await apiFetch(deductionPath(roomId, req.action), {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw await httpErrorFrom(res, "推理板");
  return (await res.json()) as DeductionOk;
}
