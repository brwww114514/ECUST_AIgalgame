/**
 * G3.2b-C4：t3 旧判定字段清理与唯一真源回归。
 * 真实 createApp/FileStore；断言玩家可见出口不暴露旧 gate/failHint，
 * legacy verifyClosedStacks/buildVerifyQuestions 对 t3 不可调用。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boot, setupT3, get, closeAndRemove, T3_TASK } from "./closed-stacks-g3.2b-c1-fixture.ts";
import { buildVerifyQuestions, verifyClosedStacks } from "../../../content/story/closed-stacks/closed-stacks-verify.ts";
import { heldEvidence } from "../../../content/story/closed-stacks/closed-stacks.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";

const T3_TEXT = "你为什么刷我的卡，进侧门做什么？";

describe("G3.2b-C4 t3 旧判定清理", () => {
  it("legacy verifyClosedStacks/buildVerifyQuestions 对 t3 不可调用，零判定", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c4-legacy-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const state = await f.deps.store.snapshot(f.roomId);
      const player = state.entities[f.actorId]!;
      let calls = 0;
      const out = await verifyClosedStacks(state, player, {
        step: "t3", target: T3_TARGET_ID, text: T3_TEXT,
      }, {
        judge: { decide: async () => { calls += 1; return { answers: { verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: 1 } }; } },
      });
      expect(out.ok).toBe(false);
      expect(out.code).toBe("E_PRECONDITION");
      expect(calls).toBe(0);
      expect(() => buildVerifyQuestions(T3_TASK, 3, "陈默")).toThrow(/候选判定/);
    } finally {
      await closeAndRemove(f, dir);
    }
  });

  it("玩家可见 /story、/state 不出现旧 gateGroups/failHint/复本/借卡；旧档证据空仍派生", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c4-visible-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const story = await get(f, `${f.path}/story`);
      expect(story.statusCode, story.body).toBe(200);
      for (const leaked of ["gateGroups", "failHint", "复本", "借卡"]) {
        expect(story.body, leaked).not.toContain(leaked);
      }
      const state = await get(f, `${f.path}/state`);
      expect(state.statusCode, state.body).toBe(200);
      for (const leaked of ["gateGroups", "failHint"]) {
        expect(state.body, leaked).not.toContain(leaked);
      }
      // 旧档显式证据列表为空时，heldEvidence 仍按 t2 yield 派生刷卡记录。
      const legacy = { id: f.actorId, attrs: { story_step: "t3", story_evidence: "" } } as never;
      expect(heldEvidence(legacy).has("ev_card_record")).toBe(true);
      expect(T3_TASK.gateReply).toContain("复本");
      expect(T3_TASK.testimony?.text).toContain("复本");
    } finally {
      await closeAndRemove(f, dir);
    }
  });
});

describe("G3.2b-C4 空输入", () => {
  it("t3 空原话在 schema 边界 400，零判定/零回执", async () => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c4-empty-"));
    const f = await boot(dir);
    try {
      await setupT3(f);
      const beforeReceipts = (await f.deps.store.events(f.roomId, 0)).filter((e) => (e.payload as { key?: string }).key === "story_verify_receipt").length;
      let calls = 0;
      f.deps.storyJudge = { decide: async () => { calls += 1; return { answers: { A: { choice: "hit", probabilities: { hit: 0.9 } } } }; } };
      const res = await f.app.inject({
        method: "POST", url: `${f.path}/story/verify`, headers: { origin: "https://galgame.test", "x-user-id": "u_g32b_c1" },
        payload: { step: "t3", target: T3_TARGET_ID, text: "", clientTurnId: "c4-empty" },
      });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().code).toBe("E_SCHEMA_INVALID");
      expect(calls).toBe(0);
      const all = await f.deps.store.events(f.roomId, 0);
      expect(all.filter((e) => (e.payload as { key?: string }).key === "story_verify_receipt")).toHaveLength(beforeReceipts);
    } finally {
      await closeAndRemove(f, dir);
    }
  });
});
