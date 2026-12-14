/**
 * G4-D1-R1 真实链路回归：最终 append 失败 → 真实 Web SSE handlers 收到
 * retryable E_STORE_FAULT → 生产重试选择复用原始请求（同 ID/同 payload）→
 * 真实 HTTP 重发完成原批，零新 Jev/LLM、仅一次 t4、commit 后 GET /story 刷新。
 * 非浏览器；模型与 Jev 可控，不调用真实付费模型。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  answers, boot, closeAndRemove, events, headers as H, hit, none, setupT3, snapshot, supportHit, T3_TASK,
  type Fx,
} from "../../../apps/server/src/closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "../../../apps/server/src/story-verify-receipt-v2.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import type { ConversationEvent } from "../../../packages/shared/src/contract/v2.ts";
import { fetchUtteranceModes } from "./conversation-api.ts";
import { modeAfterNpcPick, resolveComposer } from "./conversation-compose.ts";
import {
  classifyConversationError,
  classifyConversationOutcome,
  makeConversationRequest,
  selectRetryableConversationRequest,
  sendConversationRequest,
  updateConversationOutcome,
  type ConversationRequestRecord,
  type SavedConversationRequest,
} from "./conversation-retry.ts";
import { fetchStoryView } from "./story-api.ts";
import { StoryCommitRefreshGate } from "./story-refresh.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const TESTIMONY = T3_TASK.testimony!.text;

function installModel(f: Fx, reply: string) {
  const control = { calls: 0, targetCalls: 0 };
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    control.calls += 1;
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    const isTarget = actor === T3_TARGET_ID;
    if (isTarget) control.targetCalls += 1;
    const speak = isTarget && reply.length > 0;
    const raw = JSON.stringify({ kind: speak ? "speak" : "silent", ...(speak ? {
      utterance: { mode: "addressed", speaker: actor, target: "林晓", content: reply },
    } : {}) });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
  return control;
}

function installJudge(f: Fx, initial: ReturnType<typeof answers>) {
  let calls = 0;
  f.deps.storyJudge = {
    decide: async () => {
      calls += 1;
      return { answers: initial };
    },
  };
  return { calls: () => calls };
}

function installWebFetch(f: Fx) {
  const requests: Array<{ method: string; url: string; body: string }> = [];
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
    return new Response(res.body, {
      status: res.statusCode,
      headers: { "content-type": String(res.headers["content-type"] ?? "application/json") },
    });
  }) as typeof fetch;
  return {
    requests,
    posts: (suffix: string) => requests.filter((r) => r.method === "POST" && r.url.endsWith(suffix)),
  };
}

async function webDraftFor(f: Fx, content: string) {
  const modes = await fetchUtteranceModes(f.roomId);
  const state = await snapshot(f);
  const presentIds = state.room.scene.presentIds;
  const selected = { id: T3_TARGET_ID, name: state.entities[T3_TARGET_ID]?.name ?? T3_TARGET_ID };
  const picked = modeAfterNpcPick("broadcast", false, modes);
  return resolveComposer({
    modes,
    mode: picked,
    content,
    action: "",
    selected,
    presence: { presentIds, nearbyIds: presentIds },
  });
}

describe("G4-D1-R1 真实 append 失败后的同 ID 重试", () => {
  it("生产选择复用原始请求；零新 Jev/LLM、仅一次 t4、commit 后 GET 刷新", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "g4d1-r1-retry-"));
    let f: Fx | null = null;
    try {
      f = await boot(dataDir, undefined, { g4C2b: true });
      await setupT3(f);
      const model = installModel(f, TESTIMONY);
      const judge = installJudge(f, answers(hit, hit, none, supportHit));
      const web = installWebFetch(f);
      const roomId = f.roomId;
      const actorId = f.actorId;

      const draft = await webDraftFor(f, "你下午是不是去还书了？");
      expect(draft.validation.ok).toBe(true);
      const clientTurnId = "g4d1-r1-append";
      const target = { id: T3_TARGET_ID, name: (await snapshot(f)).entities[T3_TARGET_ID]?.name ?? T3_TARGET_ID };
      const request: ConversationRequestRecord = makeConversationRequest({
        roomId,
        actorId,
        clientTurnId,
        entry: "utterance",
        text: draft.draft.content ?? "",
        input: draft.draft.content ?? "",
        target,
        utterance: draft.draft,
        auto: false,
      });

      const store = f.deps.store as unknown as {
        append: (roomId: string, envs: Envelope[]) => Promise<void>;
      };
      const originalAppend = store.append.bind(store);
      let injected = false;
      store.append = async (rid, envs) => {
        if (!injected && envs.some((event) => event.causedBy === `evt_conv_${clientTurnId}`)) {
          injected = true;
          throw new Error("injected final append failure");
        }
        return originalAppend(rid, envs);
      };

      const errors: Array<{ code: string; message: string; retryable?: boolean }> = [];
      let saved: SavedConversationRequest | null = { request, status: "pending" };
      let storyPromise: Promise<Awaited<ReturnType<typeof fetchStoryView>>> | null = null;
      const gate = new StoryCommitRefreshGate();
      let nonce = 0;
      const refreshStory = () => {
        if (!gate.accept({ roomId, actorId, nonce: ++nonce }, roomId, actorId, true)) return;
        storyPromise = fetchStoryView(roomId);
      };
      const handlersFor = (req: ConversationRequestRecord) => ({
        onEvent: (ev: ConversationEvent) => {
          if (ev.type === "conversation.committed") {
            saved = updateConversationOutcome(saved, req, classifyConversationOutcome({ type: "committed" }));
            refreshStory();
          }
        },
        onError: (code: string, message: string, retryable?: boolean) => {
          errors.push({ code, message, retryable });
          saved = updateConversationOutcome(saved, req, classifyConversationError({ code, retryable }));
        },
        onUnconfirmed: () => {
          saved = updateConversationOutcome(saved, req, classifyConversationOutcome({ type: "unconfirmed" }));
        },
      });

      await sendConversationRequest(request, handlersFor(request));
      const storeFault = errors.find((error) => error.code === "E_STORE_FAULT");
      expect(storeFault?.retryable).toBe(true);
      expect(saved?.status).toBe("retryable");
      expect(judge.calls()).toBe(1);
      expect(model.calls).toBeGreaterThan(0);
      const callsAfterFirst = model.calls;
      const targetCallsAfterFirst = model.targetCalls;
      expect((await snapshot(f)).entities[actorId]!.attrs.story_step).toBe("t3");

      const picked = selectRetryableConversationRequest(saved, { roomId, actorId });
      expect(picked).toBe(request);
      expect(picked?.clientTurnId).toBe(clientTurnId);
      saved = { request: picked!, status: "pending" };
      await sendConversationRequest(picked!, handlersFor(picked!));

      expect(saved?.status).toBe("settled");
      expect(storyPromise).not.toBeNull();
      const story = await storyPromise!;
      expect(story.investigation.step).toBe("t4");
      expect(judge.calls()).toBe(1);
      expect(model.calls).toBe(callsAfterFirst);
      expect(model.targetCalls).toBe(targetCallsAfterFirst);

      const posts = web.posts("/conversation");
      expect(posts).toHaveLength(2);
      expect(posts[1]!.body).toBe(posts[0]!.body);
      const body = JSON.parse(posts[0]!.body) as {
        actorId?: string; clientTurnId?: string; utterance?: unknown;
      };
      expect(body.actorId).toBe(actorId);
      expect(body.clientTurnId).toBe(clientTurnId);
      expect(body.utterance).toEqual(draft.draft);
      expect(web.requests.some((r) => r.method === "POST" && r.url.includes("/story/verify"))).toBe(false);

      const state = await snapshot(f);
      expect(state.entities[actorId]!.attrs.story_step).toBe("t4");
      const batch = (await events(f)).filter((event) => event.causedBy === `evt_conv_${clientTurnId}`);
      expect(batch.filter((event) => event.type === "attr.changed"
        && (event.payload as { key?: unknown }).key === "story_step")).toHaveLength(1);
    } finally {
      if (f) await closeAndRemove(f, dataDir);
      else await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});
