/**
 * G3.2b-C2b：C3 上层只读入口。默认完全沿用 C2a；只有最近一条真实事件是
 * 可核验的同房本人 t3 陈默 v2 partial 回执，且其前序紧邻一轮真实对话时，
 * 才复用 C2a 已校验的该轮。不生成原话、不缓存、不把回执元数据交给模型。
 */
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import {
  decodeVerifyReceipt, VERIFY_RECEIPT_ATTR, verifyCausePriorSeq, verifyFingerprintOf, verifyScopeOf,
} from "./story-verify-receipt.ts";
import { decodeVerifyReceiptV2, T3_STEP, T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { inspectT3BatchEvent } from "./story-verify-receipt.lookup.ts";
import { readT3BridgeHistory } from "./story-t3-bridge.ts";
import type { T3BridgeInput, T3BridgeResult } from "./story-t3-bridge.types.ts";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function latestEvent(input: T3BridgeInput): Envelope | undefined {
  let latest: Envelope | undefined;
  for (const event of input.events) {
    if (event.seq > input.currentSeq) continue;
    if (!latest || event.seq > latest.seq) latest = event;
  }
  return latest;
}

function isSimLease(event: Envelope): boolean {
  if (event.type !== "attr.changed") return false;
  return record(event.payload)?.key === "sim_lease";
}

function latestDialogueSeq(input: T3BridgeInput, beforeSeq: number): number {
  let latest = -1;
  for (const event of input.events) {
    if (event.seq > beforeSeq || event.roomId !== input.roomId || event.type !== "memory.written") continue;
    if (!strings(record(event.payload)?.tags).includes("dialogue")) continue;
    if (event.seq > latest) latest = event.seq;
  }
  return latest;
}

/** 同键回执只能作为查重线索，不能证明旧请求身份；C2b 只用它拒绝重复。 */
function duplicateReceiptKey(input: T3BridgeInput, latest: Envelope, receiptKey: string): boolean {
  for (const event of input.events) {
    if (event === latest || event.seq > input.currentSeq || event.roomId !== input.roomId) continue;
    if (event.type !== "attr.changed") continue;
    const payload = record(event.payload);
    if (payload?.entityId !== input.playerId || payload.key !== VERIFY_RECEIPT_ATTR ||
      typeof payload.to !== "string") continue;
    const v2 = decodeVerifyReceiptV2(payload.to);
    const v1 = v2.ok ? undefined : decodeVerifyReceipt(payload.to);
    const key = v2.ok ? v2.receipt.k : v1?.ok ? v1.receipt.k : undefined;
    if (key === receiptKey) return true;
  }
  return false;
}

export function readT3BridgeHistoryForC3(input: T3BridgeInput): T3BridgeResult {
  const baseline = readT3BridgeHistory(input);
  // 正常历史直接沿用 C2a；只有“最新动作是显式核对”才尝试受限 B。
  if (baseline.barrier?.code !== "latest_verify") return baseline;

  const latest = latestEvent(input);
  if (!latest || latest.seq !== input.currentSeq || latest.roomId !== input.roomId ||
    latest.actorId !== input.playerId || latest.type !== "attr.changed") return baseline;
  const payload = record(latest.payload);
  if (!payload || payload.entityId !== input.playerId || payload.key !== VERIFY_RECEIPT_ATTR ||
    typeof payload.to !== "string") return baseline;
  const decoded = decodeVerifyReceiptV2(payload.to);
  if (!decoded.ok) return baseline;
  const receipt = decoded.receipt;
  if (receipt.r !== "partial" || receipt.step !== T3_STEP) return baseline;
  if (duplicateReceiptKey(input, latest, receipt.k)) return baseline;

  const batch = inspectT3BatchEvent(input.events, latest, receipt, {
    roomId: input.roomId, actorId: input.playerId, playerId: input.playerId, step: T3_STEP, target: T3_TARGET_ID,
  });
  if (!batch.ok) return baseline;

  const priorSeq = verifyCausePriorSeq(latest.causedBy, input.roomId);
  if (priorSeq === undefined) return baseline;
  const lastDialogue = latestDialogueSeq(input, priorSeq);
  if (lastDialogue < 1) return baseline;
  // 对话末条到回执前序号之间只允许系统租约；出现换场/另一轮/另一核对都不可证明“紧邻”。
  for (const event of input.events) {
    if (event.seq <= lastDialogue || event.seq > priorSeq) continue;
    if (event.roomId !== input.roomId || !isSimLease(event)) return baseline;
  }

  const prefix: T3BridgeInput = { ...input, currentSeq: priorSeq };
  const reused = readT3BridgeHistory(prefix);
  if (reused.barrier || reused.history.length === 0) return baseline;
  const players = reused.history.filter((line) => line.speaker === "player");
  if (players.length !== 1) return baseline;
  const text = players[0]!.text.trim();
  if (!text) return baseline;

  const content = {
    roomId: input.roomId, actorId: input.playerId, entry: "verify" as const,
    step: T3_STEP, target: T3_TARGET_ID, text,
  };
  if (receipt.s !== verifyScopeOf(content) || receipt.fp !== verifyFingerprintOf(content)) return baseline;
  return reused;
}
