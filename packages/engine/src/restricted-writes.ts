/**
 * 引擎内部受限写能力：只给本轮原子自动剧情在**验收成功后**封存的完整终批授权。
 *
 * 签发/验签封在同一个闭包工厂里；对话引擎在 conversation.step.ts 私有实例化
 * 唯一可信 authority，仅把该实例的验签函数导出给 Arbiter。其他调用方自建
 * authority 可以签发自己的 grant，但 Arbiter 只认可信实例的品牌，不会认可。
 */
import type { ApplyMode, Envelope, OpName, Proposal } from "../../shared/src/contract/types.ts";
import { OP_NAMES } from "../../shared/src/contract/types.ts";

export type RestrictedWriteGrant = object;

export interface RestrictedWriteSealInput {
  roomId: string;
  causeId: string;
  actorId: string;
  expectedSeq: number;
  plan: unknown;
  playerId: string;
  targetId: string;
  clientTurnId: string;
  requestFingerprint: string;
  /** 验收成功后的完整终批快照：普通提案 + 业务段 + 最后一枚回执。 */
  batch: readonly Proposal[];
  /** 业务段在 batch 中的闭区间；回执必须紧随其后且是最后一条。 */
  businessStart: number;
  businessEnd: number;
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
  businessStart: number;
  businessEnd: number;
}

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

export interface RestrictedWriteOpenContext {
  roomId: string;
  cause: Envelope;
  expectedSeq?: number;
  mode: ApplyMode;
  /** 本次 Arbiter 实际收到的完整批次，必须与封存快照逐条同序。 */
  batch: readonly Proposal[];
}

export type RestrictedWriteOpenResult =
  | { ok: true; match(proposal: Proposal, index: number): boolean }
  | { ok: false; error: { code: "E_FORBIDDEN"; message: string } };

function reject(message: string): RestrictedWriteOpenResult {
  return { ok: false, error: { code: "E_FORBIDDEN", message } };
}

export interface RestrictedWriteAuthority {
  /** 只允许引擎 settle 验收路径调用；输入必须是完整终批快照。 */
  seal(input: RestrictedWriteSealInput): RestrictedWriteGrant | undefined;
  verify(grant: unknown, ctx: RestrictedWriteOpenContext): RestrictedWriteOpenResult;
}

/**
 * 闭包工厂：每个实例一套独立品牌 WeakMap。Arbiter 只认
 * conversation.step.ts 私有实例安装的验签函数，因此别的实例签出的 grant 无效。
 */
export function createRestrictedWriteAuthority(): RestrictedWriteAuthority {
  const bindings = new WeakMap<object, RestrictedWriteBinding>();

  function seal(input: RestrictedWriteSealInput): RestrictedWriteGrant | undefined {
    if (typeof input.roomId !== "string" || !input.roomId ||
        typeof input.causeId !== "string" || !input.causeId ||
        typeof input.actorId !== "string" || !input.actorId ||
        typeof input.playerId !== "string" || !input.playerId ||
        typeof input.targetId !== "string" || !input.targetId ||
        typeof input.clientTurnId !== "string" || !input.clientTurnId ||
        typeof input.requestFingerprint !== "string" || !input.requestFingerprint ||
        !Number.isSafeInteger(input.expectedSeq) || input.expectedSeq < 0) {
      return undefined;
    }
    const batch = snapshotProposals(input.batch);
    if (!batch || batch.length < 2) return undefined;
    if (!Number.isInteger(input.businessStart) || !Number.isInteger(input.businessEnd) ||
        input.businessStart < 0 || input.businessEnd < input.businessStart ||
        input.businessEnd !== batch.length - 2) {
      return undefined;
    }
    const signatures = signaturesOf(batch);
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
      businessStart: input.businessStart,
      businessEnd: input.businessEnd,
    });
    return token;
  }

  function verify(grant: unknown, ctx: RestrictedWriteOpenContext): RestrictedWriteOpenResult {
    if (typeof grant !== "object" || grant === null) return reject("受限写能力无效");
    const binding = bindings.get(grant);
    if (!binding) return reject("受限写能力无效");
    if (ctx.mode !== "atomic") return reject("受限写只允许 atomic 终批");
    if (ctx.expectedSeq === undefined || binding.expectedSeq !== ctx.expectedSeq) {
      return reject("受限写序号不匹配");
    }
    if (binding.roomId !== ctx.roomId || binding.causeId !== ctx.cause.id ||
        binding.actorId !== ctx.cause.actorId || binding.playerId !== ctx.cause.actorId ||
        ctx.cause.roomId !== ctx.roomId || ctx.cause.seq !== binding.expectedSeq + 1) {
      return reject("受限写 cause 不匹配");
    }
    if (ctx.cause.type !== "dialogue.speak") return reject("受限写 cause 类型不匹配");
    const batch = snapshotProposals(ctx.batch);
    if (!batch || batch.length !== binding.signatures.length) return reject("受限写终批长度不匹配");
    for (let index = 0; index < batch.length; index += 1) {
      if (proposalSignature(batch[index]) !== binding.signatures[index]) {
        return reject("受限写终批顺序或内容不匹配");
      }
    }
    if (binding.businessEnd !== batch.length - 2 || binding.businessStart > binding.businessEnd) {
      return reject("受限写业务区间不匹配");
    }
    return {
      ok: true,
      match(proposal: Proposal, index: number): boolean {
        if (index < binding.businessStart || index > binding.businessEnd) return false;
        return proposalSignature(proposal) === binding.signatures[index];
      },
    };
  }

  return { seal, verify };
}
