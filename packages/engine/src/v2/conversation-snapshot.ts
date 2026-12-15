/**
 * 会话快照持久化（dev/v2，issue #90）：ConversationSessionV2 落独立文件，不进 EventLog。
 *
 * 为什么独立文件而不是 EventLog 事件：
 * - EventLog 是唯一世界真源，事件名/op 是闭集（I1 + docs/03）；新增事件类型要 bump 契约版本。
 * - 会话状态（phase/turn/queue/sceneMemory…）只是会话宿主的瞬时投影，重启能恢复即可；
 *   把它塞进事件日志既污染真源，又迫使所有消费者跟着 bump。
 * 约定：data/rooms/<roomId>/conversation-sessions.json（与 <roomId>.jsonl 事件日志并列，不冲突）。
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

const utteranceSchema = z.object({
  id: z.string(),
  speaker: z.string(),
  target: z.union([z.string(), z.array(z.string())]).optional(),
  mode: z.string(),
  content: z.string().optional(),
  action: z.string().optional(),
  coverAction: z.string().optional(),
  notice: z.string().optional(),
});

const sceneBeatSchema = z.object({
  id: z.string(),
  kind: z.enum(["opening", "summary"]),
  roomId: z.string(),
  locId: z.string().optional(),
  text: z.string(),
  createdAt: z.number(),
  order: z.enum(["before", "after"]),
});

const sceneMemorySchema = z.object({
  id: z.string(),
  roomId: z.string(),
  worldId: z.string().optional(),
  origin: z.literal("scene"),
  text: z.string(),
  createdAt: z.number(),
});

/** 只保存已提交投递的逐接收者投影；channels 已按该接收者裁剪。 */
const channelSchema = z.enum(["content", "action", "notice"]);
const deliverySchema = z.object({
  to: z.string(),
  speaker: z.string(),
  utteranceId: z.string(),
  mode: z.string(),
  target: z.string().optional(),
  channels: z.array(channelSchema),
  content: z.string().optional(),
  action: z.string().optional(),
  notice: z.string().optional(),
  // 引擎内部字段（投递时冻结的称呼、这次发言的记忆记录 id）。旧 v2 快照没有这些字段：
  // 缺字段不算坏档，读出后由编排层按当前知识表重算，不靠正文猜。
  speakerLabel: z.string().optional(),
  targetLabel: z.string().optional(),
  memoryId: z.string().optional(),
});
export const MAX_RECENT_ROUNDS = 6;
const recentRoundSchema = z.object({
  turn: z.number().int().nonnegative(),
  deliveries: z.array(deliverySchema).max(128),
});
export type RecentRound = z.infer<typeof recentRoundSchema>;

/** 完整会话形状；zod 在文件边界解析一次，之后是强类型（AGENTS.md §6） */
const sessionSchema = z.object({
  id: z.string(),
  roomId: z.string(),
  participants: z.array(z.string()),
  phase: z.enum(["speaking", "listening"]),
  turn: z.number().int().nonnegative(),
  maxTurns: z.number().int().positive(),
  status: z.enum(["open", "closed"]),
  speaking: z.string().optional(),
  queue: z.array(utteranceSchema),
  injected: z.array(utteranceSchema),
  sceneBeats: z.array(sceneBeatSchema),
  sceneMemory: sceneMemorySchema.optional(),
  npcSpeechStreak: z.number().int().nonnegative(),
  autoRounds: z.number().int().nonnegative().optional(),
  listenSince: z.number().optional(),
  lastLocId: z.string().optional(),
  visibility: z.enum(["private", "scene", "public"]),
  /** 内部近期历史；只随快照持久化，不进入公开 API/SSE。 */
  recent: z.array(recentRoundSchema).max(64).optional(),
});

/**
 * #123 P1-1：幂等缓存按会话一并持久化。
 * events 用 z.unknown() 是因为它们已在提交时按 ConversationEvent 强类型构造过，
 * 这里的 zod 只负责识别文件损坏/版本漂移；读出后由 host 内部再收窄为目标类型。
 */
const seenEntrySchema = z.object({
  key: z.string(),
  events: z.array(z.unknown()),
});

const seenPart = { seen: z.array(seenEntrySchema).optional() };
const snapshotV1 = z.object({
  version: z.literal(1),
  savedAt: z.number().optional(),
  sessions: z.array(sessionSchema.omit({ recent: true })),
  ...seenPart,
});
export const conversationSnapshotSchema = z.object({
  version: z.literal(2),
  savedAt: z.number().optional(),
  sessions: z.array(sessionSchema),
  ...seenPart,
});

export type ConversationSnapshot = z.infer<typeof conversationSnapshotSchema>;

/** v2 直读；v1 补空 recent 后升级（旧快照不会因为新增内部字段而整房降级）。 */
export function parseConversationSnapshot(raw: unknown): ConversationSnapshot | undefined {
  const v2 = conversationSnapshotSchema.safeParse(raw);
  if (v2.success) return normalizeRecent(v2.data);
  const v1 = snapshotV1.safeParse(raw);
  if (!v1.success) return undefined;
  return normalizeRecent({
    ...v1.data,
    version: 2,
    sessions: v1.data.sessions.map((s) => ({ ...s, recent: [] })),
  });
}

function normalizeRecent(snapshot: ConversationSnapshot): ConversationSnapshot {
  return {
    ...snapshot,
    sessions: snapshot.sessions.map((s) => ({
      ...s,
      recent: (s.recent ?? []).slice(-MAX_RECENT_ROUNDS).map((r) => ({
        turn: r.turn,
        deliveries: r.deliveries.slice(-128),
      })),
    })),
  };
}

export interface RestoreResult {
  restored: number;
  /** true = 快照缺失/坏档/版本不符，已降级：旧会话 closed，改由调用方 open() 新会话 */
  degraded: boolean;
  sessions: string[];
  /** 降级原因，供调用方打日志；"invalid"=解析失败，"mismatched-room"=会话房间不符 */
  reason?: "invalid" | "mismatched-room";
}

export type LoadSnapshotResult =
  | { ok: true; snapshot: ConversationSnapshot }
  | { ok: false; reason: "missing" | "unreadable" | "invalid" | "bad-version" };

const SAFE_ROOM = /^[A-Za-z0-9_-]{1,80}$/;

/** 快照落点：data/rooms/<roomId>/conversation-sessions.json；roomId 做白名单防目录穿越 */
export function sessionSnapshotPath(dataDir: string, roomId: string): string {
  if (!SAFE_ROOM.test(roomId)) throw Object.assign(new Error("illegal roomId"), { code: "E_SCHEMA_INVALID" });
  return path.join(dataDir, "rooms", roomId, "conversation-sessions.json");
}

/** 读文件 + zod 校验；任何失败都返回降级原因，不抛给调用方（fail-soft，不拖垮启动） */
export async function loadSnapshot(filePath: string): Promise<LoadSnapshotResult> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === "ENOENT" ? "missing" : "unreadable" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, reason: "invalid" };
  }
  const parsed = parseConversationSnapshot(raw);
  if (parsed) return { ok: true, snapshot: parsed };
  const version = typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>).version : undefined;
  return { ok: false, reason: version !== undefined && version !== 1 && version !== 2 ? "bad-version" : "invalid" };
}

/**
 * 原子落盘（tmp + rename）：写一半崩了也不会留下半份快照。
 * #106：tmp 名带 pid + 随机后缀，避免同一房间并发保存（或崩溃残留的 .tmp）互相覆盖。
 */
export async function saveSnapshot(filePath: string, snapshot: ConversationSnapshot): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  await writeFile(tmp, JSON.stringify(snapshot), "utf8");
  await rename(tmp, filePath);
}
