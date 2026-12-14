/**
 * C5 真实链路：Web story-api → 拦截 fetch → createApp/registerRoutes/FileStore HTTP
 * → 受控 judge 已提交 partial 后丢失响应 → 同 ID 重放 → 新 ID 补齐 complete。
 * 不手造后端成功包；后端用真实 fixture，只把 judge 换成固定答案。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  boot, setupT3, headers as H, answers, hit, miss, none, supportHit,
} from "../../../apps/server/src/closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "../../../apps/server/src/story-verify-receipt-v2.ts";
import { fetchStoryView, inspectStory, verifyStory } from "./story-api.ts";
import { validateInvestigation } from "./story-view-validate.ts";
import { nextVerifyRequest, submitVerify, type VerifyAttempt, type VerifyDraft } from "./story-verify.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const A = answers(hit, miss, none, supportHit);
const B = answers(miss, hit, none, supportHit);

describe("C5 真实链路：partial 丢响应→同 ID 重放→新 ID complete", () => {
  it("同 ID 不重复 judge/事件，新 ID 才补齐；body 与状态被实际消费", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c5-server-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      let judgeCalls = 0;
      const judgeAnswers = [A, B];
      f.deps.storyJudge = {
        decide: async () => ({ answers: judgeAnswers[judgeCalls++]! }),
      };
      let loseNextVerify = false;
      const bodies: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (body) bodies.push(body);
        const reqHeaders = init?.headers
          ? Object.fromEntries(new Headers(init.headers as HeadersInit).entries())
          : {};
        const res = await f.app.inject({
          method: (init?.method ?? "GET") as "GET" | "POST",
          url: String(input),
          headers: { ...H, ...reqHeaders },
          ...(body ? { payload: JSON.parse(body) as Record<string, unknown> } : {}),
        });
        if (loseNextVerify) {
          loseNextVerify = false;
          throw new TypeError("network lost after server commit");
        }
        return new Response(res.body, {
          status: res.statusCode,
          headers: { "content-type": res.headers["content-type"] ?? "application/json" },
        });
      }) as typeof fetch;

      const initialView = await fetchStoryView(f.roomId, new AbortController().signal);
      expect(validateInvestigation(initialView.investigation)).toBe(true);
      const inspectable = initialView.investigation.current?.props[0];
      if (inspectable) {
        const inspected = await inspectStory(f.roomId, initialView.investigation.step, inspectable.id, new AbortController().signal);
        expect(validateInvestigation(inspected.investigation)).toBe(true);
      }
      const draft: VerifyDraft = { roomId: f.roomId, actorId: f.actorId, step: "t3", target: T3_TARGET_ID, text: "是你刷了我的卡吗？" };
      const first = nextVerifyRequest(null, draft, () => "c5-partial-id");
      const api = (req: typeof first.request, signal: AbortSignal) => verifyStory(req.roomId, req.step, req.text, req.target, signal, req.clientTurnId);

      const beforeEvents = await f.deps.store.events(f.roomId, 0);
      const beforeReceipts = beforeEvents.filter((e) => (e.payload as { key?: string }).key === "story_verify_receipt").length;
      loseNextVerify = true;
      const lost = await submitVerify(first.request, api, new AbortController().signal);
      expect(lost.phase).toBe("unconfirmed");
      expect(judgeCalls).toBe(1);

      const afterLost = await f.deps.store.events(f.roomId, 0);
      const afterLostReceipts = afterLost.filter((e) => (e.payload as { key?: string }).key === "story_verify_receipt").length;
      expect(afterLostReceipts).toBe(beforeReceipts + 1);
      const afterLostPartials = afterLost.filter((e) => {
        const p = e.payload as { key?: string; to?: string };
        return p.key === "story_verify_receipt" && typeof p.to === "string" && p.to.includes("partial");
      }).length;

      // 同 ID 同 payload：路由回执重放，零 judge、零新事件。
      const replay = await submitVerify(first.request, api, new AbortController().signal);
      expect(replay.phase).toBe("confirmed");
      if (replay.phase !== "confirmed") throw new Error("replay not confirmed");
      expect(replay.result).toBe("partial");
      expect(replay.replay).toBe(true);
      expect(judgeCalls).toBe(1);
      const afterReplay = await f.deps.store.events(f.roomId, 0);
      expect(afterReplay.length).toBe(afterLost.length);
      expect(afterReplay.filter((e) => (e.payload as { key?: string }).key === "story_verify_receipt" && String((e.payload as { to?: string }).to).includes("partial")).length).toBe(afterLostPartials);
      const testimonyAtLost = afterLost.filter((e) => (e.payload as { key?: string }).key === "story_testimony").length;

      const confirmedAttempt: VerifyAttempt = { ...first.attempt, phase: "confirmed" };
      const secondDraft: VerifyDraft = { ...draft, text: "那你进去干嘛了？" };
      const second = nextVerifyRequest(confirmedAttempt, secondDraft, () => "c5-complete-id");
      expect(second.request.clientTurnId).not.toBe(first.request.clientTurnId);
      const complete = await submitVerify(second.request, api, new AbortController().signal);
      expect(complete.phase).toBe("confirmed");
      if (complete.phase !== "confirmed") throw new Error("complete not confirmed");
      expect(complete.result).toBe("complete");
      expect(complete.accepted).toBe(true);
      expect(complete.investigation.step).not.toBe("t3");
      expect(judgeCalls).toBe(2);

      const afterComplete = await f.deps.store.events(f.roomId, 0);
      const completeReceipts = afterComplete.filter((e) => (e.payload as { key?: string }).key === "story_verify_receipt").length;
      expect(completeReceipts).toBe(afterLostReceipts + 1);
      const testimonyAtReplay = afterReplay.filter((e) => (e.payload as { key?: string }).key === "story_testimony").length;
      expect(testimonyAtReplay).toBe(testimonyAtLost);
      const testimonyAtComplete = afterComplete.filter((e) => (e.payload as { key?: string }).key === "story_testimony").length;
      expect(testimonyAtComplete).toBeGreaterThan(testimonyAtReplay);
      // 重试没有第二个 partial 回执，也没有第二组奖励/证词事件。
      const partialReceiptPayloads = afterComplete.filter((e) => {
        const p = e.payload as { key?: string; to?: string };
        return p.key === "story_verify_receipt" && typeof p.to === "string" && p.to.includes("partial");
      });
      expect(partialReceiptPayloads.length).toBe(afterLostPartials);

      const parsedBodies = bodies.map((body) => JSON.parse(body) as { clientTurnId?: string });
      const verifyBodies = parsedBodies.filter((b) => typeof b.clientTurnId === "string" && b.clientTurnId.startsWith("c5-"));
      expect(verifyBodies[0]?.clientTurnId).toBe("c5-partial-id");
      expect(verifyBodies[1]?.clientTurnId).toBe("c5-partial-id");
      expect(verifyBodies[2]?.clientTurnId).toBe("c5-complete-id");

    } finally {
      globalThis.fetch = originalFetch;
      await f.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
