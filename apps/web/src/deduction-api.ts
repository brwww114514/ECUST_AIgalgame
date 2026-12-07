/** 推理板动作客户端（3.9.0 契约端点 POST /rooms/:roomId/deduction/:action） */
import { HttpError, apiFetch, httpErrorFrom, jsonHeaders } from "./http.ts";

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
  const once = async (): Promise<DeductionOk> => {
    const res = await apiFetch(deductionPath(roomId, req.action), {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) throw await httpErrorFrom(res, "推理板");
    return (await res.json()) as DeductionOk;
  };
  try {
    return await once();
  } catch (e) {
    // board/link 幂等：服务端返回可重试（E_SEQ_GAP / E_STORE_FAULT）时自动重试一次；
    // accuse 不自动重试（会再次触发判定模型调用，成本不可控），交给玩家点一次。
    const retryable = e instanceof HttpError && (e.code === "E_SEQ_GAP" || e.code === "E_STORE_FAULT");
    if (retryable && req.action !== "accuse") return once();
    throw e;
  }
}
