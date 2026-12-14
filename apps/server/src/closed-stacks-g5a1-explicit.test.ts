/**
 * G5a-1：t1/t2 显式核对与自动交错（真实 createApp/registerRoutes/FileStore）。
 *
 * 显式仍写 v1 回执、沿用旧端；判定题面/解码/转移与自动共用同一 profile。
 * 不要求预知姓名/刷卡人；旧 v1 跨步骤可重放；聊天与显式交错不重复发奖。
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { VERIFY_FEEDBACK_FACTS } from "../../../content/story/closed-stacks/closed-stacks-verify.ts";
import {
  answers, boot, closeAndRemove, events, get, hit, inspect, move, none, post, snapshot, supportHit, verify,
  type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { AUTO_ATTEMPT_ATTR } from "./story-t3-auto-attempt.ts";
import { decodeAutoProgressRecord } from "./story-t3-auto-progress.ts";
import { decodeVerifyReceipt, VERIFY_RECEIPT_ATTR } from "./story-verify-receipt.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";

const LIN = "npc_closed_lin";
const MA = "npc_closed_ma";
const T1_TEXT = "死者是谁？";
const T2_OK = "那把备用钥匙现在谁保管？";
const T2_TEXT_AUTO = "那把备用钥匙案发时谁领用过？";
const T3_TEXT = "你借我的卡进侧门做什么？";
const T1_TESTIMONY = closedTasks[0]!.testimony!.text;
const T2_TESTIMONY = closedTasks[1]!.testimony!.text;
const T3_TESTIMONY = closedTasks[2]!.testimony!.text;
const T12_ACCEPT = { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 1 } };
const T12_REJECT = { verdict: { type: "choice", choice: "reject", probabilities: { accept: 0, reject: 1 } }, complete: { type: "noul", noul: 0 } };
const T12_INCOMPLETE = { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 0 } };
const BAD_T12_PACKS: Array<[string, unknown]> = [
  ["概率非数字", { verdict: { choice: "accept", probabilities: { accept: "bad", reject: 1 } }, complete: { noul: 1 } }],
  ["概率与 complete 越界", { verdict: { choice: "accept", probabilities: { accept: 1.5, reject: 1 } }, complete: { noul: 2 } }],
  ["缺 reject 概率", { verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: { noul: 1 } }],
  ["裸字符串/裸数字", { verdict: "accept", complete: 1 }],
];

let dataDir = "";
let f: Fx | undefined;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
  f = undefined;
});

function installJudge(
  handler?: (state: Record<string, unknown>, questions: Record<string, unknown>, call: number) => Record<string, unknown>,
): { calls: () => number; states: () => Record<string, unknown>[]; questions: () => Record<string, unknown>[] } {
  let calls = 0;
  const states: Record<string, unknown>[] = [];
  const asked: Record<string, unknown>[] = [];
  f!.deps.storyJudge = {
    decide: async (state: Record<string, unknown>, questions: Record<string, unknown>) => {
      calls += 1;
      states.push(structuredClone(state));
      asked.push(structuredClone(questions));
      const result: Record<string, unknown> = handler
        ? handler(state, questions, calls)
        : Object.prototype.hasOwnProperty.call(questions, "verdict")
          ? T12_ACCEPT
          : answers(hit, hit, none, supportHit) as unknown as Record<string, unknown>;
      return { answers: result };
    },
  };
  return { calls: () => calls, states: () => states, questions: () => asked };
}

function installModel(content: string): { prompts: Array<{ actor: string; text: string }> } {
  const fx = f!;
  const prompts: Array<{ actor: string; text: string }> = [];
  const sw = (fx.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const messages = (req as { messages?: Array<{ role: string; content: string }> }).messages ?? [];
    const text = messages.map((message) => `${message.role}:\n${message.content}`).join("\n\n");
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    prompts.push({ actor, text });
    const speak = actor === MA || actor === LIN;
    const utterance = speak ? { mode: "addressed", speaker: actor, target: "林晓", content } : undefined;
    const raw = JSON.stringify({ kind: speak ? "speak" : "silent", ...(utterance ? { utterance } : {}) });
    return {
      raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 },
      model: "mock", latencyMs: 0,
    };
  };
  return { prompts };
}

function chat(content: string, clientTurnId: string, target = LIN) {
  return post(f!, `${f!.path}/conversation`, {
    actorId: f!.actorId, clientTurnId,
    utterance: { id: `utt_${clientTurnId}`, mode: "addressed", target, content },
  });
}

function receiptsOf(list: readonly Envelope[]): Array<{ payload: Record<string, unknown> }> {
  return list.filter((event) => event.type === "attr.changed"
    && (event.payload as { key?: string }).key === VERIFY_RECEIPT_ATTR) as never;
}

function progressEvents(list: readonly Envelope[]) {
  return list.filter((event) => {
    if (event.type !== "attr.changed") return false;
    const payload = event.payload as { key?: string; to?: unknown };
    return payload.key === AUTO_ATTEMPT_ATTR && decodeAutoProgressRecord(payload.to).ok;
  });
}

async function setupT1Path(): Promise<void> {
  await move(f!, "loc_library");
  await inspect(f!, "t1", "lib_stretcher");
}

describe("G5a-1 t1/t2 显式核对", () => {
  it("t1 问死者身份（不预知姓名）→v1 回执；t2 拒绝/不完整/保管追问；旧 v1 跨步骤重放", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-explicit-"));
    f = await boot(dataDir);
    installModel("收到。");
    let mode: "accept" | "reject" | "incomplete" = "accept";
    const judge = installJudge(() => (mode === "accept" ? T12_ACCEPT : mode === "incomplete" ? T12_INCOMPLETE : T12_REJECT));
    await setupT1Path();

    const t1Payload = { step: "t1", target: LIN, text: T1_TEXT, clientTurnId: "exp-t1" };
    const first = await verify(f, t1Payload);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().accepted, first.body).toBe(true);
    expect(first.json().facts).toEqual([closedTasks[0]!.gateReply, T1_TESTIMONY]);
    expect(judge.calls()).toBe(1);
    expect(judge.states()[0]!.utterance).toBe(T1_TEXT);
    let state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t2");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_lin_keys");
    expect(String(state.entities[LIN]!.attrs.story_testimony ?? "")).toBe("ts_lin_keys");
    let receipts = receiptsOf(await events(f));
    expect(receipts).toHaveLength(1);
    const receipt1 = decodeVerifyReceipt(receipts[0]!.payload.to);
    expect(receipt1).toMatchObject({ ok: true, receipt: { v: 1, step: "t1", r: "accepted" } });

    // 相同请求同 ID：历史重放，零判定/零写入；改文 409。
    const countAfterT1 = (await events(f)).length;
    const replay = await verify(f, t1Payload);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json().accepted).toBe(true);
    expect(replay.json().replay).toBe(true);
    expect(judge.calls()).toBe(1);
    expect((await events(f)).length).toBe(countAfterT1);
    const changed = await verify(f, { ...t1Payload, text: "今晚谁值班？" });
    expect(changed.statusCode, changed.body).toBe(409);
    expect(judge.calls()).toBe(1);
    expect((await events(f)).length).toBe(countAfterT1);

    // t1 之后公开出口不出现 t2 未来证词/证据。
    const storyAfterT1 = (await get(f, `${f.path}/story`)).body;
    expect(storyAfterT1).not.toContain("保卫处刚发来消息");
    expect(storyAfterT1).not.toContain("17:25");
    expect(storyAfterT1).not.toContain("ev_second_key");
    expect(storyAfterT1).not.toContain("ev_card_record");

    // t2：只问刷卡/校园卡（无证据、错题）被拒；不完整只写回执；问保管通过。
    await inspect(f, "t2", "lib_keyboard");
    mode = "reject";
    const wrong = await verify(f, {
      step: "t2", target: LIN, text: "谁刷的校园卡？", clientTurnId: "exp-t2-wrong",
    });
    expect(wrong.statusCode, wrong.body).toBe(200);
    expect(wrong.json().accepted, wrong.body).toBe(false);
    expect(wrong.json().facts).toEqual([VERIFY_FEEDBACK_FACTS.rejected]);
    expect(judge.calls()).toBe(2);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t2");
    let lastReceipt = decodeVerifyReceipt(receiptsOf(await events(f)).at(-1)!.payload.to);
    expect(lastReceipt).toMatchObject({ ok: true, receipt: { step: "t2", r: "rejected", fb: "rejected" } });

    mode = "incomplete";
    const incomplete = await verify(f, {
      step: "t2", target: LIN, text: "钥匙板 备用钥匙", clientTurnId: "exp-t2-incomplete",
    });
    expect(incomplete.statusCode, incomplete.body).toBe(200);
    expect(incomplete.json().accepted, incomplete.body).toBe(false);
    expect(incomplete.json().facts).toEqual([VERIFY_FEEDBACK_FACTS.incomplete]);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t2");
    lastReceipt = decodeVerifyReceipt(receiptsOf(await events(f)).at(-1)!.payload.to);
    expect(lastReceipt).toMatchObject({ ok: true, receipt: { step: "t2", r: "rejected", fb: "incomplete" } });
    expect(String((await snapshot(f)).entities[f.actorId]!.attrs.story_evidence ?? "")).not.toContain("ev_second_key");

    mode = "accept";
    const ok = await verify(f, {
      step: "t2", target: LIN, text: T2_OK, clientTurnId: "exp-t2-ok",
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().accepted, ok.body).toBe(true);
    expect(ok.json().facts).toEqual([closedTasks[1]!.gateReply, T2_TESTIMONY]);
    expect(judge.calls()).toBe(4);
    expect(judge.states()[3]!.utterance).toBe(T2_OK);
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t3");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_second_key");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_card_record");
    expect(String(state.entities[LIN]!.attrs.story_testimony ?? "")).toBe("ts_lin_keys,ts_lin_second_key");
    expect(JSON.stringify((await get(f, `${f.path}/story`)).json())).not.toContain("ts_ma_card");

    // t2 之后重放旧 t1 v1 回执：跨步骤读回、零判定/零写入。
    const beforeOldReplay = (await events(f)).length;
    const oldReplay = await verify(f, t1Payload);
    expect(oldReplay.statusCode, oldReplay.body).toBe(200);
    expect(oldReplay.json().accepted).toBe(true);
    expect(oldReplay.json().replay).toBe(true);
    expect((oldReplay.json().investigation as { step?: string }).step).toBe("t3");
    expect(judge.calls()).toBe(4);
    expect((await events(f)).length).toBe(beforeOldReplay);
    expect((await get(f, `${f.path}/story`)).body).not.toContain("ts_ma_card");

    // 旧步骤换新 ID：即使判定可达也不推进（preflight 409，零判定/零写入）。
    const staleStep = await verify(f, {
      step: "t2", target: LIN, text: T2_OK, clientTurnId: "exp-t2-after-step",
    });
    expect(staleStep.statusCode, staleStep.body).toBe(409);
    expect(judge.calls()).toBe(4);
    expect((await events(f)).length).toBe(beforeOldReplay);
  }, 60_000);

  it("显式 t1 后自动 t2→t3；显式与聊天交错不重复奖励；t3 照常", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-interleave-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel(T2_TESTIMONY);
    const judge = installJudge();
    await setupT1Path();

    // 显式 t1（不依赖自动开关；judge 只调一次，不走 NPC 模型）。
    const expT1 = await verify(f, {
      step: "t1", target: LIN, text: "今晚谁值班？", clientTurnId: "int-t1",
    });
    expect(expT1.statusCode, expT1.body).toBe(200);
    expect(expT1.json().accepted, expT1.body).toBe(true);
    expect(judge.calls()).toBe(1);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t2");
    expect((await snapshot(f)).entities[f.actorId]!.attrs[AUTO_ATTEMPT_ATTR] ?? "").toBe("");
    expect((await events(f)).filter((event) => event.type === "attr.changed"
      && (event.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR)).toHaveLength(0);

    // 显式 t1 之后仍可自动 t2（真实检查钥匙板 → 公开直问 → 逐字交付）。
    await inspect(f, "t2", "lib_keyboard");
    const autoT2 = await chat(T2_TEXT_AUTO, "int-t2-auto");
    expect(autoT2.statusCode, autoT2.body).toBe(200);
    expect(autoT2.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(2);
    let state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t3");
    expect(String(state.entities[LIN]!.attrs.story_testimony ?? "")).toBe("ts_lin_keys,ts_lin_second_key");
    const t2Batch = (await events(f)).filter((event) => event.causedBy === "evt_conv_int-t2-auto");
    expect(progressEvents(t2Batch)).toHaveLength(1);

    // 自动 t2 完成后，显式 t2 新 ID 不重复推进/不二次判定。
    const countAfterT2 = (await events(f)).length;
    const expT2Again = await verify(f, {
      step: "t2", target: LIN, text: T2_OK, clientTurnId: "int-t2-exp-after",
    });
    expect(expT2Again.statusCode, expT2Again.body).toBe(409);
    expect(judge.calls()).toBe(2);
    expect((await events(f)).length).toBe(countAfterT2);

    // 显式 t1 旧 ID 在 t3 仍可重放（v1 跨步骤读回），不触发自动判定。
    const oldExpReplay = await verify(f, {
      step: "t1", target: LIN, text: "今晚谁值班？", clientTurnId: "int-t1",
    });
    expect(oldExpReplay.statusCode, oldExpReplay.body).toBe(200);
    expect(oldExpReplay.json().accepted).toBe(true);
    expect(oldExpReplay.json().replay).toBe(true);
    expect(judge.calls()).toBe(2);
    expect((await events(f)).length).toBe(countAfterT2);

    // t3 样板照常：陈默候选判定 + 逐字交付。
    await move(f, "loc_canteen");
    const model = installModel(T3_TESTIMONY);
    const t3 = await chat(T3_TEXT, "int-t3", MA);
    expect(t3.statusCode, t3.body).toBe(200);
    expect(judge.calls()).toBe(3);
    expect(Object.keys(judge.questions()[2]!).sort()).toEqual(["A", "B", "X", "support"]);
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t4");
    expect(String(state.entities[MA]!.attrs.story_testimony ?? "")).toBe("ts_ma_card");
    expect(model.prompts.some((entry) => entry.actor === MA && entry.text.includes(T3_TESTIMONY))).toBe(true);
    // 林静的两份已交付证词互不覆盖（仍保留在本人 attrs）；陈默证词不覆盖林静。
    expect(String(state.entities[LIN]!.attrs.story_testimony ?? "")).toBe("ts_lin_keys,ts_lin_second_key");
  }, 60_000);

  it("显式不完整结果保留原步；t1 未做检查前前置失败零判定；显式回执与自动记录彼此独立", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-explicit-neg-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel(T1_TESTIMONY);
    const judge = installJudge(() => T12_INCOMPLETE);
    await move(f, "loc_library");
    const noEvidence = await verify(f, {
      step: "t1", target: LIN, text: T1_TEXT, clientTurnId: "exp-no-evidence",
    });
    expect(noEvidence.statusCode, noEvidence.body).toBe(409);
    expect(judge.calls()).toBe(0);
    expect((await events(f)).filter((event) => event.type === "attr.changed"
      && (event.payload as { key?: string }).key === VERIFY_RECEIPT_ATTR)).toHaveLength(0);

    await inspect(f, "t1", "lib_stretcher");
    const incomplete = await verify(f, {
      step: "t1", target: LIN, text: T1_TEXT, clientTurnId: "exp-incomplete",
    });
    expect(incomplete.statusCode, incomplete.body).toBe(200);
    expect(incomplete.json().accepted).toBe(false);
    expect(incomplete.json().facts).toEqual([VERIFY_FEEDBACK_FACTS.incomplete]);
    expect(judge.calls()).toBe(1);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t1");
    expect((await snapshot(f)).entities[LIN]!.attrs.story_testimony ?? "").toBe("");
    expect(progressEvents(await events(f))).toHaveLength(0);
    expect(receiptsOf(await events(f))).toHaveLength(1);
  }, 60_000);
});

describe("G5a-1 R1 t1/t2 显式坏包", () => {
  it("显式 t1/t2 坏包：409 E_JEV_FORMAT、非语义拒绝、零写入，同 ID 可继续至成功", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a1-explicit-badpack-"));
    f = await boot(dataDir);
    installModel("收到。");
    await setupT1Path();
    for (const [label, pack] of BAD_T12_PACKS) {
      const badJudge = installJudge(() => pack as Record<string, unknown>);
      const before = (await events(f)).length;
      const res = await verify(f, { step: "t1", target: LIN, text: T1_TEXT, clientTurnId: "exp-bad-t1" });
      expect(res.statusCode, label).toBe(409);
      expect(res.json().code, label).toBe("E_JEV_FORMAT");
      expect(res.json().retryable, label).toBe(true);
      expect(badJudge.calls(), label).toBe(1);
      expect((await events(f)).length, label).toBe(before);
      expect(receiptsOf(await events(f)), label).toHaveLength(0);
      const state = await snapshot(f);
      expect(state.entities[f.actorId]!.attrs.story_step, label).toBe("t1");
      expect(String(state.entities[LIN]!.attrs.story_testimony ?? ""), label).toBe("");
      expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? ""), label).not.toContain("ev_lin_keys");
    }
    const goodJudge = installJudge();
    const ok = await verify(f, { step: "t1", target: LIN, text: T1_TEXT, clientTurnId: "exp-bad-t1" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().accepted, ok.body).toBe(true);
    expect(goodJudge.calls()).toBe(1);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t2");
    await inspect(f, "t2", "lib_keyboard");
    for (const [label, pack] of BAD_T12_PACKS) {
      const badJudge = installJudge(() => pack as Record<string, unknown>);
      const before = (await events(f)).length;
      const res = await verify(f, { step: "t2", target: LIN, text: T2_OK, clientTurnId: "exp-bad-t2" });
      expect(res.statusCode, label).toBe(409);
      expect(res.json().code, label).toBe("E_JEV_FORMAT");
      expect(res.json().retryable, label).toBe(true);
      expect(badJudge.calls(), label).toBe(1);
      expect((await events(f)).length, label).toBe(before);
      expect(receiptsOf(await events(f)), label).toHaveLength(1);
      const state = await snapshot(f);
      expect(state.entities[f.actorId]!.attrs.story_step, label).toBe("t2");
      expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? ""), label).not.toContain("ev_second_key");
      expect(String(state.entities[LIN]!.attrs.story_testimony ?? ""), label).toBe("ts_lin_keys");
    }
    const goodT2 = installJudge();
    const ok2 = await verify(f, { step: "t2", target: LIN, text: T2_OK, clientTurnId: "exp-bad-t2" });
    expect(ok2.statusCode, ok2.body).toBe(200);
    expect(ok2.json().accepted, ok2.body).toBe(true);
    expect(goodT2.calls()).toBe(1);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t3");
  }, 90_000);
});
