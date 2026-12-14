/**
 * G4-D1 Web 真实链路（非浏览器）：Web 的纯组合器/HTTP 客户端 → 真实
 * createApp/registerRoutes/FileStore → /conversation SSE → GET /story。
 * 模型与 Jev 判定可控；不调用真实付费模型，不操作用户浏览器。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  answers, boot, closeAndRemove, events, headers as H, hit, miss, none, setupT3, snapshot, supportHit, T3_POINTS_ATTR, T3_TASK,
  type Fx,
} from "../../../apps/server/src/closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "../../../apps/server/src/story-verify-receipt-v2.ts";
import type { ConversationEvent } from "../../../packages/shared/src/contract/v2.ts";
import { fetchUtteranceModes, runConversationUtterance } from "./conversation-api.ts";
import { modeAfterNpcPick, resolveComposer } from "./conversation-compose.ts";
import { fetchStoryView } from "./story-api.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

type Answers = ReturnType<typeof answers>;
const PARTIAL = "我下午只是去还书。";
const TESTIMONY = T3_TASK.testimony!.text;

function installModel(f: Fx, reply = PARTIAL) {
  const control = { reply, targetCalls: 0, calls: 0 };
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    control.calls += 1;
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    const isTarget = actor === T3_TARGET_ID;
    if (isTarget) control.targetCalls += 1;
    const speak = isTarget && control.reply.length > 0;
    const raw = JSON.stringify({ kind: speak ? "speak" : "silent", ...(speak ? { utterance: { mode: "addressed", speaker: actor, target: "林晓", content: control.reply } } : {}) });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
  return control;
}

function installJudge(f: Fx, initial: Answers) {
  let current = initial;
  let calls = 0;
  f.deps.storyJudge = {
    decide: async () => {
      calls += 1;
      return { answers: current };
    },
  };
  return { set: (next: Answers) => { current = next; }, calls: () => calls };
}

function installWebFetch(f: Fx) {
  const requests: Array<{ method: string; url: string; body: string }> = [];
  let loseNextConversation = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    requests.push({ method, url, body });
    const reqHeaders = init?.headers
      ? Object.fromEntries(new Headers(init.headers as HeadersInit).entries())
      : {};
    const res = await f.app.inject({
      method: method as "GET" | "POST",
      url,
      headers: { ...H, ...reqHeaders },
      ...(body ? { payload: JSON.parse(body) as Record<string, unknown> } : {}),
    });
    if (loseNextConversation && method === "POST" && url.endsWith("/conversation")) {
      loseNextConversation = false;
      throw new TypeError("simulated lost response after server commit");
    }
    return new Response(res.body, {
      status: res.statusCode,
      headers: { "content-type": String(res.headers["content-type"] ?? "application/json") },
    });
  }) as typeof fetch;
  return {
    requests,
    loseNext: () => { loseNextConversation = true; },
    posts: (suffix: string) => requests.filter((r) => r.method === "POST" && r.url.endsWith(suffix)),
  };
}

function watch() {
  const events: ConversationEvent[] = [];
  const failures: string[] = [];
  return {
    events,
    failures,
    handlers: {
      onEvent: (ev: ConversationEvent) => { events.push(ev); },
      onError: (code: string, message: string) => { failures.push(`${code}:${message}`); },
      onUnconfirmed: () => { failures.push("unconfirmed"); },
    },
    committed: () => events.some((ev) => ev.type === "conversation.committed"),
  };
}

async function webDraftFor(f: Fx, content: string, modeExplicit?: "whisper" | "dm" | "broadcast") {
  const modes = await fetchUtteranceModes(f.roomId);
  expect(modes.some((mode) => mode.id === "addressed")).toBe(true);
  const state = await snapshot(f);
  const presentIds = state.room.scene.presentIds;
  const selected = { id: T3_TARGET_ID, name: state.entities[T3_TARGET_ID]?.name ?? T3_TARGET_ID };
  const picked = modeAfterNpcPick(
    modeExplicit ?? "broadcast",
    modeExplicit !== undefined,
    modes,
  );
  const out = resolveComposer({
    modes,
    mode: picked,
    content,
    action: modeExplicit === "whisper" ? "凑近压低声音" : "",
    selected,
    presence: { presentIds, nearbyIds: presentIds },
  });
  return out;
}

async function conversationBody(web: ReturnType<typeof installWebFetch>, index: number): Promise<{
  utterance?: { mode?: string; target?: unknown; content?: string; action?: string };
  clientTurnId?: string;
}> {
  const body = web.posts("/conversation")[index];
  expect(body, `conversation POST #${index + 1}`).toBeDefined();
  return JSON.parse(body!.body) as { utterance?: { mode?: string; target?: unknown; content?: string; action?: string }; clientTurnId?: string };
}

describe("G4-D1 Web 实际组包 → 真实 HTTP/SSE → GET /story", () => {
  it("两轮 A→B、丢响应同 ID 重试、成功重放：首次承诺后的 GET 才看到 t4，且不重复判定/写记录", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "g4d1-chain-"));
    let f: Fx | null = null;
    try {
      f = await boot(dataDir, undefined, { g4C2b: true });
      await setupT3(f);
      const model = installModel(f);
      const judge = installJudge(f, answers(hit, miss, none, supportHit));
      const web = installWebFetch(f);

      const draftA = await webDraftFor(f, "你下午是不是去还书了？");
      expect(draftA.draft).toEqual({ mode: "addressed", target: T3_TARGET_ID, content: "你下午是不是去还书了？" });
      expect(draftA.validation.ok).toBe(true);
      const first = watch();
      await runConversationUtterance(f.roomId, f.actorId, draftA.draft, "g4d1-a", first.handlers);
      expect(first.committed(), first.failures.join("; ")).toBe(true);
      expect(judge.calls()).toBe(1);
      const storyAfterA = await fetchStoryView(f.roomId);
      expect(storyAfterA.investigation.step).toBe("t3");
      expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");

      model.reply = TESTIMONY;
      judge.set(answers(miss, hit, none, supportHit));
      const draftB = await webDraftFor(f, "那你进侧门做什么？");
      expect(draftB.draft.mode).toBe("addressed");
      web.loseNext();
      const lost = watch();
      await expect(runConversationUtterance(f.roomId, f.actorId, draftB.draft, "g4d1-b", lost.handlers))
        .rejects.toThrow("simulated lost response");
      expect(lost.committed()).toBe(false);
      expect(judge.calls()).toBe(2);

      const retried = watch();
      await runConversationUtterance(f.roomId, f.actorId, draftB.draft, "g4d1-b", retried.handlers);
      expect(retried.committed(), retried.failures.join("; ")).toBe(true);
      expect(judge.calls()).toBe(2);
      const storyAfterB = await fetchStoryView(f.roomId);
      expect(storyAfterB.investigation.step).toBe("t4");

      const eventCount = (await events(f)).length;
      const targetCalls = model.targetCalls;
      const replayed = watch();
      await runConversationUtterance(f.roomId, f.actorId, draftB.draft, "g4d1-b", replayed.handlers);
      expect(replayed.committed(), replayed.failures.join("; ")).toBe(true);
      expect(judge.calls()).toBe(2);
      expect(model.targetCalls).toBe(targetCalls);
      expect((await events(f)).length).toBe(eventCount);
      expect((await fetchStoryView(f.roomId)).investigation.step).toBe("t4");

      expect(web.posts("/conversation").length).toBe(4);
      for (const i of [0, 1, 2, 3]) {
        const body = await conversationBody(web, i);
        expect(body.utterance?.mode).toBe("addressed");
        expect(body.utterance?.target).toBe(T3_TARGET_ID);
        expect(Array.isArray(body.utterance?.target)).toBe(false);
      }
      expect(web.requests.some((r) => r.method === "POST" && r.url.includes("/story/verify"))).toBe(false);
    } finally {
      if (f) await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("无推进不改变手记；显式私语/私信不被默默转公开且不触发自动判定", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "g4d1-negative-"));
    let f: Fx | null = null;
    try {
      f = await boot(dataDir, undefined, { g4C2b: true });
      await setupT3(f);
      installModel(f, "我只是随口问问。");
      const judge = installJudge(f, answers(miss, miss, none, supportHit));
      const web = installWebFetch(f);

      const unchanged = await webDraftFor(f, "你下午去了哪里？");
      await runConversationUtterance(f.roomId, f.actorId, unchanged.draft, "g4d1-unchanged", watch().handlers);
      expect(judge.calls()).toBe(1);
      expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");
      expect((await fetchStoryView(f.roomId)).investigation.step).toBe("t3");

      for (const mode of ["whisper", "dm"] as const) {
        const draft = await webDraftFor(f, "私下问你一句。", mode);
        expect(draft.draft.mode).toBe(mode);
        expect(draft.draft.target).toBe(T3_TARGET_ID);
        expect(draft.validation.ok).toBe(true);
        await runConversationUtterance(f.roomId, f.actorId, draft.draft, `g4d1-${mode}`, watch().handlers);
      }
      expect(judge.calls()).toBe(1);
      expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");
      expect((await fetchStoryView(f.roomId)).investigation.step).toBe("t3");
      const posts = await Promise.all([0, 1, 2].map((i) => conversationBody(web, i)));
      expect(posts[1]?.utterance?.mode).toBe("whisper");
      expect(posts[2]?.utterance?.mode).toBe("dm");
      expect(web.requests.some((r) => r.method === "POST" && r.url.includes("/story/verify"))).toBe(false);
    } finally {
      if (f) await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("默认关闭：没有 g4C2b 时 addressed 聊天仍可提交，但手记与进度不自动推进", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "g4d1-off-"));
    let f: Fx | null = null;
    try {
      f = await boot(dataDir);
      await setupT3(f);
      installModel(f, TESTIMONY);
      const judge = installJudge(f, answers(hit, hit, none, supportHit));
      const web = installWebFetch(f);

      const draft = await webDraftFor(f, "你下午是不是去还书了？");
      expect(draft.draft.mode).toBe("addressed");
      const watched = watch();
      await runConversationUtterance(f.roomId, f.actorId, draft.draft, "g4d1-off", watched.handlers);
      expect(watched.committed(), watched.failures.join("; ")).toBe(true);
      expect(judge.calls()).toBe(0);
      expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t3");
      expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");
      expect((await fetchStoryView(f.roomId)).investigation.step).toBe("t3");
    } finally {
      if (f) await closeAndRemove(f, dataDir);
    }
  }, 60_000);
});
