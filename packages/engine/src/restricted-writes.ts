/**
 * 引擎内部受限写能力：只给本轮原子自动剧情的一次精确业务段授权。
 *
 * 能力对象本身不带任何可序列化字段，品牌只存在本模块 WeakMap 中；
 * 克隆、序列化重建或普通对象都拿不到授权。Arbiter 只按本轮房/玩家/cause/预留后 seq
 * 与精确 Proposal 快照放行 attr.set 的 writableBy 检查，其他写入仍走原规则。
 */
import type { Envelope, OpName, Proposal } from "../../shared/src/contract/types.ts";
import { OP_NAMES } from "../../shared/src/contract/types.ts";

export type RestrictedWriteGrant = object;

export interface RestrictedWriteBindingInput {
  roomId: string;
  causeId: string;
  actorId: string;
  expectedSeq: number;
  plan: unknown;
  playerId: string;
  targetId: string;
  clientTurnId: string;
  requestFingerprint: string;
  proposals: readonly Proposal[];
}

export interface RestrictedWriteExpected {
  roomId: string;
  causeId: string;
  actorId: string;
  expectedSeq: number;
  plan: unknown;
  playerId: string;
  targetId: string;
  clientTurnId: string;
  requestFingerprint: string;
  proposals: readonly Proposal[];
}

interface RestrictedWriteBinding {
  roomId: string;
  causeId: string;
  actorId: string;
  expectedSeq: number;
  plan: unknown;
  playerId: string;
  targetId: string;
  clientTurnId: string;
  requestFingerprint: string;
  signatures: readonly string[];
}

const bindings = new WeakMap<object, RestrictedWriteBinding>();
const OP_SET = new Set<string>(OP_NAMES);

type Jsonish = { ok: true; value: unknown } | { ok: false };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function copyJson(value: unknown, depth: number): Jsonish {
  if (depth > 32) return { ok: false };
  if (value === null || typeof value === "string" || typeof value === "boolean") return { ok: true, value };
  if (typeof value === "number") return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const copied = copyJson(item, depth + 1);
      if (!copied.ok) return { ok: false };
      out.push(copied.value);
    }
    return { ok: true, value: out };
  }
  if (!isPlainRecord(value)) return { ok: false };
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const copied = copyJson(value[key], depth + 1);
    if (!copied.ok) return { ok: false };
    out[key] = copied.value;
  }
  return { ok: true, value: out };
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  for (const key of Object.keys(value)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(value);
}

/** 只接受可进 EventLog 的普通 Proposal 形状，并返回独立冻结快照；坏形状返回 undefined。 */
export function snapshotProposal(value: unknown): Proposal | undefined {
  if (!isPlainRecord(value)) return undefined;
  const allowed = new Set(["op", "args", "reason", "by"]);
  if (Object.keys(value).some((key) => !allowed.has(key))) return undefined;
  if (typeof value.op !== "string" || !OP_SET.has(value.op)) return undefined;
  if (!isPlainRecord(value.args)) return undefined;
  const args = copyJson(value.args, 0);
  if (!args.ok) return undefined;
  if (value.reason !== undefined && typeof value.reason !== "string") return undefined;
  if (value.by !== undefined && typeof value.by !== "string") return undefined;
  const proposals: Proposal = {
    op: value.op as OpName,
    args: args.value as Record<string, unknown>,
    ...(value.reason !== undefined ? { reason: value.reason } : {}),
    ...(value.by !== undefined ? { by: value.by } : {}),
  };
  return deepFreeze(proposals);
}

export function snapshotProposals(value: unknown): Proposal[] | undefined {
  if (!Array.isArray(value) || value.length > 128) return undefined;
  const out: Proposal[] = [];
  for (const item of value) {
    const proposal = snapshotProposal(item);
    if (!proposal) return undefined;
    out.push(proposal);
  }
  return out;
}

function stableJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.keys(value as Record<string, unknown>).sort().map(
      (key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`,
    );
    return `{${entries.join(",")}}`;
  }
  return "null";
}

export function proposalSignature(value: unknown): string | undefined {
  const proposal = snapshotProposal(value);
  return proposal ? stableJson(proposal) : undefined;
}

function signaturesOf(proposals: readonly Proposal[]): readonly string[] | undefined {
  const out: string[] = [];
  for (const proposal of proposals) {
    const signature = proposalSignature(proposal);
    if (signature === undefined) return undefined;
    out.push(signature);
  }
  return out;
}

export function createRestrictedWriteGrant(input: RestrictedWriteBindingInput): RestrictedWriteGrant | undefined {
  const proposals = snapshotProposals(input.proposals);
  if (!proposals) return undefined;
  const signatures = signaturesOf(proposals);
  if (!signatures) return undefined;
  const token = Object.freeze({});
  bindings.set(token, {
    roomId: input.roomId,
    causeId: input.causeId,
    actorId: input.actorId,
    expectedSeq: input.expectedSeq,
    plan: input.plan,
    playerId: input.playerId,
    targetId: input.targetId,
    clientTurnId: input.clientTurnId,
    requestFingerprint: input.requestFingerprint,
    signatures,
  });
  return token;
}

/** 原子 settle 前/后核对能力仍绑定本轮 plan、房、玩家、目标、请求指纹与预留后 seq。 */
export function verifyRestrictedWriteGrantBinding(
  grant: unknown,
  expected: RestrictedWriteExpected,
): boolean {
  if (typeof grant !== "object" || grant === null) return false;
  const binding = bindings.get(grant);
  if (!binding) return false;
  if (binding.roomId !== expected.roomId || binding.causeId !== expected.causeId ||
      binding.actorId !== expected.actorId || binding.expectedSeq !== expected.expectedSeq ||
      binding.plan !== expected.plan || binding.playerId !== expected.playerId ||
      binding.targetId !== expected.targetId || binding.clientTurnId !== expected.clientTurnId ||
      binding.requestFingerprint !== expected.requestFingerprint) {
    return false;
  }
  const expectedSignatures = signaturesOf(expected.proposals);
  if (!expectedSignatures || expectedSignatures.length !== binding.signatures.length) return false;
  return expectedSignatures.every((signature, index) => binding.signatures[index] === signature);
}

export interface RestrictedWriteContext {
  roomId: string;
  cause: Envelope;
  expectedSeq?: number;
}

/** Arbiter 侧开启一次受限核对：每份允许的业务 Proposal 在本批最多匹配一次。 */
export function openRestrictedWrites(
  grant: unknown,
  ctx: RestrictedWriteContext,
): { match(proposal: Proposal): boolean } | undefined {
  if (typeof grant !== "object" || grant === null) return undefined;
  const binding = bindings.get(grant);
  if (!binding) return undefined;
  if (binding.roomId !== ctx.roomId || binding.causeId !== ctx.cause.id ||
      binding.actorId !== ctx.cause.actorId || binding.expectedSeq !== ctx.expectedSeq ||
      ctx.cause.roomId !== ctx.roomId || ctx.cause.seq !== binding.expectedSeq + 1) {
    return undefined;
  }
  const used = new Set<number>();
  return {
    match(proposal: Proposal): boolean {
      const signature = proposalSignature(proposal);
      if (signature === undefined) return false;
      for (let index = 0; index < binding.signatures.length; index += 1) {
        if (!used.has(index) && binding.signatures[index] === signature) {
          used.add(index);
          return true;
        }
      }
      return false;
    },
  };
}
