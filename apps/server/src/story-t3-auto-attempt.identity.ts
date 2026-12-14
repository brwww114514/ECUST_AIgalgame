/**
 * G4-B1 自动判定尝试记录的纯身份/指纹/编解码。
 *
 * 只处理请求归一、键/作用域/指纹、紧凑记录和 Proposal；不读 EventLog、不取房锁。
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Envelope, Proposal } from "../../../packages/shared/src/contract/types.ts";

export const AUTO_ATTEMPT_ATTR = "story_t3_auto_attempt";
export const AUTO_ATTEMPT_MAX = 512;
export const AUTO_ATTEMPT_VERSION = 1;
/** 键/作用域/指纹的派生版本；与记录 payload 版本分开。 */
export const AUTO_ATTEMPT_KEY_VERSION = 1;

const KEY_NAMESPACE = "story.auto.attempt";
const HEX64 = /^[a-f0-9]{64}$/;
const PLACEHOLDER_CAUSE_PREFIX = "evt_auto_attempt_";
const FINAL_CAUSE_PREFIX = "evt_conv_";

const RequestSchema = z.object({
  mode: z.string().trim().min(1).max(40),
  target: z.string().trim().min(1).max(120).optional(),
  content: z.string().trim().min(1).max(2000).optional(),
  action: z.string().trim().min(1).max(2000).optional(),
}).strict();

const UtteranceShape = z.object({
  mode: z.string().trim().min(1).max(40),
  target: z.union([
    z.string().trim().min(1).max(120),
    z.array(z.string().trim().min(1).max(120)).length(1),
    z.literal("all"),
  ]).optional(),
  content: z.string().trim().min(1).max(2000).optional(),
  action: z.string().trim().min(1).max(2000).optional(),
}).passthrough();

const AliasShape = z.object({
  input: z.string().trim().min(1).max(2000),
  targetNpcId: z.string().trim().min(1).max(120).optional(),
}).passthrough();

const RecordSchema = z.object({
  v: z.literal(AUTO_ATTEMPT_VERSION),
  st: z.enum(["p", "c"]),
  k: z.string().regex(HEX64),
  sc: z.string().regex(HEX64),
  fp: z.string().regex(HEX64),
}).strict();

export type AutoAttemptRequest = z.infer<typeof RequestSchema>;
export type AutoAttemptRecord = z.infer<typeof RecordSchema>;

export interface AutoAttemptScope {
  roomId: string;
  actorId: string;
}

export interface AutoAttemptExpectation extends AutoAttemptScope {
  playerId: string;
  clientTurnId: string;
  request: AutoAttemptRequest;
}

export interface AutoAttemptKey {
  /** “房间 + 认证玩家 + clientTurnId”的固定长度键；记录里只存这个，不存原文。 */
  digest: string;
  fingerprint: string;
  scope: string;
}

export interface AutoAttemptAdmission {
  audited: boolean;
  hardPreconditionPassed: boolean;
  /** 引擎/路由在真实投递后核对的单一目标；必须等于 request.target。 */
  directTargetId: string;
  /** 真实 addressed 副本的结构证明；不是玩家原始输入。 */
  delivery: {
    speaker: string;
    to: string;
    mode?: string;
    target?: string;
    content?: string;
    action?: string;
  };
}

function digest(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** 把 canonical utterance 或 #85 别名收敛为同一语义请求；不读 utterance.id。 */
export function normalizeAutoAttemptBody(
  body: unknown,
): { ok: true; request: AutoAttemptRequest } | { ok: false; message: string } {
  const record = asRecord(body);
  if (!record) return { ok: false, message: "请求体必须是对象" };
  if ("utterance" in record) return normalizeCanonicalAutoAttempt(record.utterance);
  return normalizeAliasAutoAttempt(body);
}

/** 对已经归一的请求做一次 zod 收敛/裁剪；供服务组件在写占位前复用。 */
export function normalizeAutoAttemptRequest(
  request: unknown,
): { ok: true; request: AutoAttemptRequest } | { ok: false; message: string } {
  const parsed = RequestSchema.safeParse(request);
  return parsed.success
    ? { ok: true, request: parsed.data }
    : { ok: false, message: "请求 mode/target/content/action 形状无效" };
}

/** 规范入口：只取 mode/target/content/action，忽略 id/speaker/步骤/sessionId 等易变字段。 */
export function normalizeCanonicalAutoAttempt(
  utterance: unknown,
): { ok: true; request: AutoAttemptRequest } | { ok: false; message: string } {
  const parsed = UtteranceShape.safeParse(utterance);
  if (!parsed.success) return { ok: false, message: "utterance 形状无效" };
  const value = parsed.data;
  if (value.target === "all") return { ok: false, message: "自动判定只接受单一目标" };
  const target = Array.isArray(value.target) ? value.target[0] : value.target;
  const request = RequestSchema.safeParse({
    mode: value.mode,
    ...(target ? { target } : {}),
    ...(value.content ? { content: value.content } : {}),
    ...(value.action ? { action: value.action } : {}),
  });
  if (!request.success) return { ok: false, message: "utterance 的 mode/target/content/action 无效" };
  return { ok: true, request: request.data };
}

/** #85 别名：input 归到 broadcast；有结构化 targetNpcId 才归 addressed。 */
export function normalizeAliasAutoAttempt(
  alias: unknown,
): { ok: true; request: AutoAttemptRequest } | { ok: false; message: string } {
  const parsed = AliasShape.safeParse(alias);
  if (!parsed.success) return { ok: false, message: "别名请求形状无效" };
  const value = parsed.data;
  const request = RequestSchema.safeParse({
    mode: value.targetNpcId ? "addressed" : "broadcast",
    ...(value.targetNpcId ? { target: value.targetNpcId } : {}),
    content: value.input,
  });
  if (!request.success) return { ok: false, message: "别名请求的字段无效" };
  return { ok: true, request: request.data };
}

export function autoAttemptScopeOf(scope: AutoAttemptScope): string {
  return digest([
    KEY_NAMESPACE, "scope", AUTO_ATTEMPT_KEY_VERSION, scope.roomId, scope.actorId,
  ]);
}

/** 内容指纹覆盖规范化后的 mode/target/content/action；不含步骤/进度/sessionId。 */
export function autoAttemptFingerprintOf(
  input: AutoAttemptScope & { request: AutoAttemptRequest },
): string {
  const request = input.request;
  return digest([
    KEY_NAMESPACE, "fp", AUTO_ATTEMPT_KEY_VERSION, input.roomId, input.actorId,
    request.mode, request.target ?? null, request.content ?? null, request.action ?? null,
  ]);
}

export function autoAttemptKeyOf(expectation: AutoAttemptExpectation): AutoAttemptKey {
  return {
    digest: digest([
      KEY_NAMESPACE, "key", AUTO_ATTEMPT_KEY_VERSION,
      expectation.roomId, expectation.actorId, expectation.clientTurnId,
    ]),
    fingerprint: autoAttemptFingerprintOf(expectation),
    scope: autoAttemptScopeOf(expectation),
  };
}

/** 占位与最终回执共用的 cause 前缀/身份；不把键摘要写进 cause 的公开语义。 */
export function autoAttemptPlaceholderCauseId(expectation: AutoAttemptExpectation): string {
  return `${PLACEHOLDER_CAUSE_PREFIX}${autoAttemptKeyOf(expectation).digest.slice(0, 32)}`;
}

/** 最终回执必须和真实对话同批，cause 沿用真实对话的 `evt_conv_*` 命名空间。 */
export function autoAttemptFinalCauseId(expectation: AutoAttemptExpectation): string {
  return `${FINAL_CAUSE_PREFIX}${expectation.clientTurnId}`;
}

export function autoAttemptPlaceholderCause(
  expectation: AutoAttemptExpectation,
  priorSeq: number,
  now = Date.now(),
): Envelope {
  return {
    v: 1,
    id: autoAttemptPlaceholderCauseId(expectation),
    roomId: expectation.roomId,
    seq: priorSeq,
    ts: now,
    actorId: expectation.playerId,
    type: "dialogue.speak",
    payload: { source: "auto" },
  };
}

export function autoAttemptFinalCause(
  expectation: AutoAttemptExpectation,
  priorSeq: number,
  now = Date.now(),
): Envelope {
  return {
    v: 1,
    id: autoAttemptFinalCauseId(expectation),
    roomId: expectation.roomId,
    seq: priorSeq,
    ts: now,
    actorId: expectation.playerId,
    type: "dialogue.speak",
    payload: {},
  };
}

export function encodeAutoAttemptRecord(record: AutoAttemptRecord): string {
  const raw = JSON.stringify(record);
  if (raw.length > AUTO_ATTEMPT_MAX) throw new Error(`尝试记录超过 ${AUTO_ATTEMPT_MAX} 字符`);
  return raw;
}

export function decodeAutoAttemptRecord(
  raw: unknown,
): { ok: true; record: AutoAttemptRecord } | { ok: false } {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > AUTO_ATTEMPT_MAX) {
    return { ok: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  const result = RecordSchema.safeParse(parsed);
  return result.success ? { ok: true, record: result.data } : { ok: false };
}

export function autoAttemptRecord(
  expectation: AutoAttemptExpectation,
  status: "p" | "c",
): AutoAttemptRecord {
  const key = autoAttemptKeyOf(expectation);
  return { v: AUTO_ATTEMPT_VERSION, st: status, k: key.digest, sc: key.scope, fp: key.fingerprint };
}

function autoAttemptProposal(
  expectation: AutoAttemptExpectation,
  status: "p" | "c",
): { key: AutoAttemptKey; value: string; proposal: Proposal } {
  const key = autoAttemptKeyOf(expectation);
  const value = encodeAutoAttemptRecord(autoAttemptRecord(expectation, status));
  return {
    key,
    value,
    proposal: {
      op: "attr.set",
      args: { entityId: expectation.playerId, key: AUTO_ATTEMPT_ATTR, value },
      by: "story.auto",
      reason: status === "p" ? "自动判定尝试占位" : "自动判定请求回执",
    },
  };
}

export function pendingAutoAttemptProposal(expectation: AutoAttemptExpectation) {
  return autoAttemptProposal(expectation, "p");
}

/** 最终回执只返回 Proposal；由 B2 与已审核的聊天/剧情在同一个 apply 内提交。 */
export function committedAutoAttemptProposal(expectation: AutoAttemptExpectation) {
  return autoAttemptProposal(expectation, "c");
}
