/**
 * G1b 生产路由测试夹具：真实 createApp + Fastify inject，只替换 LlmSwitch 的模型输出。
 * 称呼、通道裁剪、去重、快照与历史预算的断言都落在 HTTP 响应与模型实际收到的 prompt 上。
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { expect, vi } from "vitest";
import type { LlmRequest, LlmResult } from "../../../packages/shared/src/contract/types.ts";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { createApp, type App } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { LlmSwitch } from "./llm-switch.ts";
import { registerRoutes } from "./routes.ts";

export const headers = { origin: "https://galgame.test", "x-user-id": "u_g1b" };

export function config(dataDir: string): ServerConfig {
  return {
    port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "test",
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  };
}

export type Call = { req: LlmRequest; prompt: string };
export type Sse = { type: string; data: Record<string, unknown> };
export interface Delivery {
  to: string; speaker: string; mode: string; target?: string; content?: string; action?: string; notice?: string;
  speakerLabel?: string; targetLabel?: string; memoryId?: string;
}
export interface Round { body: string; calls: Call[]; events: Sse[] }
export interface Fx {
  app: FastifyInstance;
  deps: App;
  roomId: string;
  actorId: string;
  calls: Call[];
  path: string;
  /** actorId → 模型原始输出；没登记的一律沉默，避免测试里出现计划外的 NPC 台词 */
  replies: Map<string, ModelReply>;
  restore: () => void;
}

export const SILENT = JSON.stringify({ kind: "silent", reason: "这一轮不插话" });
export const replyTo = (target: string, content: string, id = "utt_reply"): string =>
  JSON.stringify({ kind: "speak", utterance: { id, mode: "addressed", target, content } });

/** 夹具里的模型回复：纯文本，或带 finish_reason（用来模拟网关截断）。 */
export type ModelReply = string | { raw: string; finishReason?: string };

export async function boot(dataDir: string, reused?: { roomId: string; actorId: string }, scenarioId: string = closedStacks.scenarioId): Promise<Fx> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(config(dataDir));
  const sw = (deps.settings as unknown as { sw: LlmSwitch }).sw;
  const replies = new Map<string, ModelReply>();
  const calls: Call[] = [];
  const spy = vi.spyOn(sw, "chat").mockImplementation(async (req): Promise<LlmResult> => {
    const reply = replies.get(req.actorId ?? "") ?? SILENT;
    const raw = typeof reply === "string" ? reply : reply.raw;
    const finishReason = typeof reply === "string" ? undefined : reply.finishReason;
    calls.push({ req, prompt: req.messages.map((m) => `${m.role}:\n${m.content}`).join("\n\n") });
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      // 与生产端口同口径：json 模式下解析失败按截断/格式错误抛错，由 NpcAgent 决定是否重试
      throw Object.assign(new Error("mock: not json"), { code: finishReason === "length" ? "E_LLM_TRUNCATED" : "E_LLM_FORMAT" });
    }
    return { raw, json, usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0, ...(finishReason ? { finishReason } : {}) };
  });
  const app = Fastify();
  registerRoutes(app, deps);
  let roomId = reused?.roomId;
  let actorId = reused?.actorId;
  if (!roomId) {
    const res = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", ...(scenarioId ? { scenarioId } : {}) },
    });
    expect(res.statusCode, res.body).toBe(200);
    ({ roomId, actorId } = res.json<{ roomId: string; actorId: string }>());
  }
  if (!roomId || !actorId) throw new Error("room missing");
  return { app, deps, roomId, actorId, calls, path: `/api/v1/rooms/${roomId}`, replies, restore: () => spy.mockRestore() };
}

/** 重启：关掉旧进程状态，用同一 dataDir 重新 createApp（生产启动路径） */
export async function restart(f: Fx, dataDir: string): Promise<Fx> {
  f.restore();
  await f.app.close();
  return boot(dataDir, { roomId: f.roomId, actorId: f.actorId });
}

export async function post(f: Fx, url: string, payload: unknown) {
  return f.app.inject({ method: "POST", url, headers, payload: payload as Record<string, unknown> });
}

export async function move(f: Fx, locId: string): Promise<void> {
  const res = await post(f, `${f.path}/map/travel`, { actorId: f.actorId, locId });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().ok, res.body).toBe(true);
}

/** 发一轮玩家发言；calls/events 只含本轮新增，调用前先记基线 */
export async function say(
  f: Fx, npcId: string, content: string, mode = "addressed",
  clientTurnId = `g1b-${npcId}-${f.calls.length}`, action?: string,
): Promise<Round> {
  const before = f.calls.length;
  const res = await post(f, `${f.path}/conversation`, {
    actorId: f.actorId,
    clientTurnId,
    utterance: {
      id: `utt_${clientTurnId}`, mode, target: npcId,
      ...(content ? { content } : {}),
      ...(action === undefined ? {} : { action }),
    },
  });
  expect(res.statusCode, res.body).toBe(200);
  // 出站不泄露内部字段：历史快照、冻结称呼、记忆身份都只留在引擎内部
  expect(res.body, res.body).not.toMatch(/"recent"|speakerLabel|targetLabel|memoryId/);
  return { body: res.body, calls: f.calls.slice(before), events: sseEvents(res.body) };
}

export function sseEvents(body: string): Sse[] {
  return body.split("\n\n").flatMap((chunk) => {
    const type = /^event: (.+)$/m.exec(chunk)?.[1];
    const data = /^data: (.+)$/m.exec(chunk)?.[1];
    return type && data ? [{ type, data: JSON.parse(data) as Record<string, unknown> }] : [];
  });
}
export function deliveriesTo(events: Sse[], to: string): Delivery[] {
  return events
    .filter((e) => e.type === "conversation.utterance")
    .map((e) => e.data.delivery as Delivery)
    .filter((d) => d.to === to);
}
export function actorsOf(calls: Call[]): string[] {
  return [...new Set(calls.map((c) => c.req.actorId ?? ""))].sort();
}
export function only(calls: Call[], npcId: string): Call {
  const list = calls.filter((c) => c.req.actorId === npcId);
  expect(list, `本轮 ${npcId} 的调用数应为 1，实际 ${list.length}`).toHaveLength(1);
  return list[0]!;
}
export function thisRound(prompt: string): string {
  const start = prompt.lastIndexOf("【这一轮｜");
  expect(start, prompt).toBeGreaterThanOrEqual(0);
  return prompt.slice(start);
}
export function historySection(prompt: string): string {
  const start = prompt.lastIndexOf("【更早的对话｜");
  const end = prompt.lastIndexOf("【这一轮｜");
  expect(start, prompt).toBeGreaterThanOrEqual(0);
  expect(end, prompt).toBeGreaterThan(start);
  return prompt.slice(start, end);
}
export function memoryLines(prompt: string): string[] {
  const start = prompt.lastIndexOf("【记忆｜");
  const end = prompt.lastIndexOf("【更早的对话｜");
  expect(start, prompt).toBeGreaterThanOrEqual(0);
  expect(end, prompt).toBeGreaterThan(start);
  return prompt.slice(start, end).split("\n").filter((l) => l.startsWith("- ["));
}
export function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}
export function bodiesInPlayerInput(prompt: string): string[] {
  // 只认真正的包裹标签（带 speaker 属性）；静态规则里裸写的 <player_input> 不算
  return [...prompt.matchAll(/<player_input speaker="[^"]*">([\s\S]*?)<\/player_input>/g)].map((m) => m[1]!);
}

/**
 * 模拟升级前写盘的 v2 快照：删掉称呼与记忆身份字段；
 * legacyNotice=true 时把点名提示换回当时写进去的真名（0c7bbe8 的行为）。
 */
export async function degradeSnapshotToLegacy(f: Fx, dataDir: string, legacyNotice: boolean): Promise<void> {
  const file = join(dataDir, "rooms", f.roomId, "conversation-sessions.json");
  const raw = JSON.parse(await readFile(file, "utf8")) as {
    sessions: Array<{ recent?: Array<{ deliveries: Array<Record<string, unknown>> }> }>;
  };
  let rewritten = 0;
  for (const s of raw.sessions) {
    for (const r of s.recent ?? []) {
      for (const d of r.deliveries) {
        delete d.speakerLabel;
        delete d.targetLabel;
        delete d.memoryId;
        if (legacyNotice && d.mode === "addressed" && d.target && typeof d.notice === "string") {
          d.notice = "这句话是对 陈默 说的";
          rewritten += 1;
        }
      }
    }
  }
  if (legacyNotice) expect(rewritten, "旧档模拟应至少改写一条点名提示").toBeGreaterThan(0);
  await writeFile(file, JSON.stringify(raw));
}

export interface LogEvent { type: string; seq: number; payload: Record<string, unknown> }
/** 读真实事件日志（<dataDir>/rooms/<roomId>.jsonl），不手造事件 */
export async function readLog(dataDir: string, roomId: string): Promise<LogEvent[]> {
  const raw = await readFile(join(dataDir, "rooms", `${roomId}.jsonl`), "utf8");
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEvent);
}

export interface SnapshotFile {
  version: number;
  sessions: Array<{
    id: string; status: string;
    recent?: Array<{ turn: number; deliveries: Array<Record<string, unknown>> }>;
  }>;
}
/** 读真实会话快照文件（<dataDir>/rooms/<roomId>/conversation-sessions.json） */
export async function readSnapshotFile(dataDir: string, roomId: string): Promise<SnapshotFile> {
  return JSON.parse(await readFile(join(dataDir, "rooms", roomId, "conversation-sessions.json"), "utf8")) as SnapshotFile;
}
