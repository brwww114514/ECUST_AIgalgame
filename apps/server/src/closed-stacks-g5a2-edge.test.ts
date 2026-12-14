/**
 * G5a-2 边界：t4/t5 审核/坏包/故障/语义拒绝/错误对象/缺证据，以及 t6 无 NPC 显式推理。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import {
  boot, closeAndRemove, events, inspect, move, snapshot, verify, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import {
  BAD_T12_PACKS, BAI, MA, YAN, T12_ACCEPT, T12_REJECT, T5_TEXT, chat, expectOk,
  installJudge, installModel, lastAutoRecord, prepareT5, reachT3, reachT4Explicit,
} from "./closed-stacks-g5a2.fixture.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";

const T4_TESTIMONY = closedTasks[3]!.testimony!.text;
const T4_TEXT = "门锁上的划痕说明什么？她能不能自己锁门？";
const T6_TEXT = "少了的那本不是捐来的吧？第十二行墨色更深、扉页没有小方印，是不是后来补录的？";

let dataDir = "";
let f: Fx | undefined;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
  f = undefined;
});

describe("G5a-2 边界与审核", () => {
  it("t4/t5 显式：缺证据/错误对象/坏包/超时/语义拒绝不推进，合法 ID 继续", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a2-edge-explicit-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installJudge(f);
    await reachT3(f);
    expectOk(await verify(f, {
      step: "t3", target: MA, text: "你借我的卡从侧门进去做什么？", clientTurnId: "g5a2-edge-t3",
    }));
    expect((await snapshot(f!)).entities[f!.actorId]!.attrs.story_step).toBe("t4");
    let mode: "bad" | "timeout" | "reject" | "accept" = "bad";
    const judge = installJudge(f, () => {
      if (mode === "bad") return BAD_T12_PACKS[0]![1];
      if (mode === "reject") return T12_REJECT;
      return T12_ACCEPT;
    });
    const startCalls = judge.calls();

    // 缺证据：t4 需 ev_door_lock；移动到校医院未查门锁。
    await move(f, "loc_health");
    const eventsBeforeMissing = (await events(f)).length;
    const missing = await verify(f, {
      step: "t4", target: BAI, text: T4_TEXT, clientTurnId: "g5a2-t4-missing",
    });
    expect(missing.statusCode, missing.body).toBe(409);
    expect(judge.calls()).toBe(startCalls);
    expect((await events(f)).length).toBe(eventsBeforeMissing);
    await move(f, "loc_library");
    await inspect(f, "t4", "lib_doorlock");
    await move(f, "loc_health");
    const startEvents = (await events(f)).length;
    // 错误对象。
    const wrongTarget = await verify(f, {
      step: "t4", target: "npc_closed_lin", text: T4_TEXT, clientTurnId: "g5a2-t4-wrong",
    });
    expect(wrongTarget.statusCode, wrongTarget.body).toBe(409);
    expect(judge.calls()).toBe(startCalls);

    // 坏包/超时：技术错误无回执、无剧情写入。
    const bad = await verify(f, {
      step: "t4", target: BAI, text: T4_TEXT, clientTurnId: "g5a2-t4-bad",
    });
    expect(bad.statusCode, bad.body).toBe(409);
    expect(bad.json().code).toBe("E_JEV_FORMAT");
    expect(bad.json().retryable).toBe(true);
    expect((await events(f)).length).toBe(startEvents);
    mode = "timeout";
    judge.setError({ kind: "timeout" });
    const timeout = await verify(f, {
      step: "t4", target: BAI, text: T4_TEXT, clientTurnId: "g5a2-t4-timeout",
    });
    judge.setError(undefined);
    expect(timeout.statusCode, timeout.body).toBe(504);
    expect(timeout.json().code).toBe("E_JEV_TIMEOUT");
    expect((await events(f)).length).toBe(startEvents);

    // 语义拒绝：只写 v1 回执，不推进/不写记忆/不写证据；重放零判定。
    mode = "reject";
    const rejected = await verify(f, {
      step: "t4", target: BAI, text: "死亡时间到底是几点？", clientTurnId: "g5a2-t4-reject",
    });
    expect(rejected.statusCode, rejected.body).toBe(200);
    expect(rejected.json().accepted, rejected.body).toBe(false);
    expect(JSON.stringify(rejected.json().facts ?? [])).toContain("没有通过");
    expect((await snapshot(f!)).entities[f!.actorId]!.attrs.story_step).toBe("t4");
    const afterReject = await events(f);
    expect(afterReject.length).toBe(startEvents + 1);
    expect(afterReject.slice(startEvents).some((event) => event.type === "memory.written")).toBe(false);
    const rejectCalls = judge.calls();
    const replayReject = await verify(f, {
      step: "t4", target: BAI, text: "死亡时间到底是几点？", clientTurnId: "g5a2-t4-reject",
    });
    expect(replayReject.statusCode, replayReject.body).toBe(200);
    expect(replayReject.json().accepted, replayReject.body).toBe(false);
    expect(replayReject.json().replay, replayReject.body).toBe(true);
    expect(judge.calls()).toBe(rejectCalls);
    expect((await events(f)).length).toBe(afterReject.length);
    mode = "accept";
    const accepted = await verify(f, {
      step: "t4", target: BAI, text: T4_TEXT, clientTurnId: "g5a2-t4-accept",
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().accepted, accepted.body).toBe(true);
    expect((await snapshot(f!)).entities[f!.actorId]!.attrs.story_step).toBe("t5");
    expect(String((await snapshot(f!)).entities[BAI]!.attrs.story_testimony ?? "")).toContain("ts_bai_forensic");

    // t5：缺证据/错误对象（先补道具后测错对象），再测显式坏包与通过。
    await move(f, "loc_teaching_1");
    const t5Missing = await verify(f, {
      step: "t5", target: YAN, text: T5_TEXT, clientTurnId: "g5a2-t5-missing",
    });
    expect(t5Missing.statusCode, t5Missing.body).toBe(409);
    await move(f, "loc_library");
    await inspect(f, "t5", "lib_keymachine");
    await move(f, "loc_teaching_1");
    const t5Wrong = await verify(f, {
      step: "t5", target: BAI, text: T5_TEXT, clientTurnId: "g5a2-t5-wrong",
    });
    expect(t5Wrong.statusCode, t5Wrong.body).toBe(409);
    mode = "bad";
    const eventsBeforeT5 = (await events(f)).length;
    const t5Bad = await verify(f, {
      step: "t5", target: YAN, text: T5_TEXT, clientTurnId: "g5a2-t5-bad",
    });
    expect(t5Bad.statusCode, t5Bad.body).toBe(409);
    expect(t5Bad.json().code).toBe("E_JEV_FORMAT");
    expect((await events(f)).length).toBe(eventsBeforeT5);
    mode = "reject";
    const t5Rejected = await verify(f, {
      step: "t5", target: YAN, text: "你为什么要私配钥匙？", clientTurnId: "g5a2-t5-reject",
    });
    expect(t5Rejected.statusCode, t5Rejected.body).toBe(200);
    expect(t5Rejected.json().accepted, t5Rejected.body).toBe(false);
    expect((await snapshot(f!)).entities[f!.actorId]!.attrs.story_step).toBe("t5");
    mode = "accept";
    const t5Accepted = await verify(f, {
      step: "t5", target: YAN, text: "10 月 12 日登记的字迹是不是你的？部门钥匙一用会登记吗？",
      clientTurnId: "g5a2-t5-accept",
    });
    expect(t5Accepted.statusCode, t5Accepted.body).toBe(200);
    expect(t5Accepted.json().accepted, t5Accepted.body).toBe(true);
    const stateAfterT5 = await snapshot(f!);
    expect(stateAfterT5.entities[f!.actorId]!.attrs.story_step).toBe("t6");
    expect(String(stateAfterT5.entities[f!.actorId]!.attrs.story_evidence ?? "")).toContain("ev_yan_key");
    expect(String(stateAfterT5.entities[YAN]!.attrs.story_testimony ?? "")).toContain("ts_yan_key");
  }, 90_000);

  it("t4 自动：输入/输出审核阻断、坏包保留 pending、最终 append 失败后同 ID 重试零新判定", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a2-edge-auto-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    const model = installModel(f, { [BAI]: { kind: "speak", content: T4_TESTIMONY } });
    installJudge(f);
    await reachT4Explicit(f);
    const judge = installJudge(f);

    const audit = (f.deps.conversation!.host as unknown as {
      deps: { audit: { review: (args: { actorId?: string }) => Promise<unknown> } };
    }).deps.audit;
    const originalReview = audit.review;
    try {
      audit.review = async (args) => args.actorId === f!.actorId
        ? { kind: "blocked", verdict: { allow: false, severity: 10 } } : { kind: "ok" };
      const inputBlocked = await chat(f, T4_TEXT, "g5a2-audit-input", { target: BAI });
      expect(inputBlocked.statusCode, inputBlocked.body).toBe(200);
      expect(judge.calls()).toBe(0);
      expect((await snapshot(f!)).entities[f!.actorId]!.attrs.story_step).toBe("t4");
    } finally {
      audit.review = originalReview;
    }
    try {
      audit.review = async (args) => args.actorId === BAI
        ? { kind: "blocked", verdict: { allow: false, severity: 10 } } : { kind: "ok" };
      const outputBlocked = await chat(f, T4_TEXT, "g5a2-audit-output", { target: BAI });
      expect(outputBlocked.statusCode, outputBlocked.body).toBe(200);
      expect(outputBlocked.body).not.toContain(T4_TESTIMONY);
      expect(judge.calls()).toBe(1);
      expect((await snapshot(f!)).entities[f!.actorId]!.attrs.story_step).toBe("t4");
      expect(String((await snapshot(f!)).entities[BAI]!.attrs.story_testimony ?? "")).toBe("");
    } finally {
      audit.review = originalReview;
    }

    // 坏包：技术错误不是成功/语义拒绝；pending 保留，同 ID 409 零重复，新 ID 继续。
    let makeBad = true;
    const badJudge = installJudge(f, () => (makeBad ? BAD_T12_PACKS[0]![1] : T12_ACCEPT));
    const badId = "g5a2-t4-bad-auto";
    const bad = await chat(f, T4_TEXT, badId, { target: BAI });
    expect(bad.statusCode, bad.body).toBe(200);
    expect(badJudge.calls()).toBe(1);
    const afterBad = await snapshot(f!);
    expect(afterBad.entities[f!.actorId]!.attrs.story_step).toBe("t4");
    expect(String(afterBad.entities[BAI]!.attrs.story_testimony ?? "")).toBe("");
    let all = await events(f);
    const badBatch = all.filter((event) => event.causedBy === `evt_conv_${badId}`);
    expect(badBatch.some((event) => event.type === "attr.changed"
      && ["story_step", "story_testimony", "story_evidence"].includes(
        String((event.payload as { key?: unknown }).key),
      ))).toBe(false);
    const pending = lastAutoRecord(all);
    expect(pending).toMatchObject({ ok: true, record: { v: 1, st: "p" } });
    const eventsAtBad = all.length;
    const again = await chat(f, T4_TEXT, badId, { target: BAI });
    expect(again.statusCode, again.body).toBe(409);
    expect(badJudge.calls()).toBe(1);
    expect((await events(f)).length).toBe(eventsAtBad);

    // 最终 append 失败：不落幽灵台词/推进，重试同 ID 零新 Jev/零新模型。
    makeBad = false;
    const store = f.deps.store as unknown as { append: (roomId: string, envs: Envelope[]) => Promise<void> };
    const originalAppend = store.append.bind(store);
    let failed = false;
    store.append = async (roomId: string, envs: Envelope[]) => {
      if (!failed && envs.some((event) => event.causedBy === "evt_conv_g5a2-t4-append")) {
        failed = true;
        throw new Error("injected final append failure");
      }
      return originalAppend(roomId, envs);
    };
    const first = await chat(f, T4_TEXT, "g5a2-t4-append", { target: BAI });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.body).toContain("E_STORE_FAULT");
    expect(badJudge.calls()).toBe(2);
    let state = await snapshot(f!);
    expect(state.entities[f!.actorId]!.attrs.story_step).toBe("t4");
    expect(String(state.entities[BAI]!.attrs.story_testimony ?? "")).toBe("");
    const llm = model.prompts.length;
    const retry = await chat(f, T4_TEXT, "g5a2-t4-append", { target: BAI });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.body).toContain("conversation.committed");
    expect(badJudge.calls()).toBe(2);
    expect(model.prompts.length).toBe(llm);
    state = await snapshot(f!);
    expect(state.entities[f!.actorId]!.attrs.story_step).toBe("t5");
    expect(String(state.entities[BAI]!.attrs.story_testimony ?? "")).toContain("ts_bai_forensic");
    const appendBatch = (await events(f)).filter((event) => event.causedBy === "evt_conv_g5a2-t4-append");
    expect(appendBatch.filter((event) => event.type === "memory.written"
      && (event.payload as { ownerId?: string }).ownerId === BAI
      && Array.isArray((event.payload as { tags?: string[] }).tags)
      && (event.payload as { tags: string[] }).tags.includes("dialogue"))).toHaveLength(1);
  }, 90_000);

  it("t6 无 NPC 显式推理：缺证据/坏包/纯复述拒绝/只问谁偷拒绝，接受只写玩家记忆", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a2-t6-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    const judge = installJudge(f);
    await reachT4Explicit(f);
    const model = installModel(f, { [BAI]: { kind: "speak", content: T4_TESTIMONY } });
    // t4 自动通过，进入 t5。
    const t4 = await chat(f, T4_TEXT, "g5a2-t6-setup-t4", { target: BAI });
    expect(t4.statusCode, t4.body).toBe(200);
    expect((await snapshot(f!)).entities[f!.actorId]!.attrs.story_step).toBe("t5");
    await prepareT5(f);
    const t5 = await verify(f, {
      step: "t5", target: YAN, text: "你配过闭架库钥匙吗？", clientTurnId: "g5a2-t6-setup-t5",
    });
    expect(t5.statusCode, t5.body).toBe(200);
    expect(t5.json().accepted, t5.body).toBe(true);
    expect((await snapshot(f!)).entities[f!.actorId]!.attrs.story_step).toBe("t6");
    await move(f, "loc_info_hall");
    const callsBefore = judge.calls();
    const eventsBefore = (await events(f)).length;
    const missing = await verify(f, { step: "t6", text: T6_TEXT, clientTurnId: "g5a2-t6-missing" });
    expect(missing.statusCode, missing.body).toBe(409);
    expect(judge.calls()).toBe(callsBefore);
    expect((await events(f)).length).toBe(eventsBefore);
    await inspect(f, "t6", "info_archive");
    const eventsBeforeBad = (await events(f)).length;
    const promptsBefore = model.prompts.length;
    const wrongTarget = await verify(f, {
      step: "t6", target: BAI, text: T6_TEXT, clientTurnId: "g5a2-t6-wrong-target",
    });
    expect(wrongTarget.statusCode, wrongTarget.body).toBe(409);
    expect(judge.calls()).toBe(callsBefore);
    let mode: "bad" | "reject" | "accept" = "bad";
    const t6Judge = installJudge(f, () => {
      if (mode === "bad") return BAD_T12_PACKS[1]![1];
      if (mode === "reject") return T12_REJECT;
      return T12_ACCEPT;
    });
    const bad = await verify(f, { step: "t6", text: T6_TEXT, clientTurnId: "g5a2-t6-bad" });
    expect(bad.statusCode, bad.body).toBe(409);
    expect(bad.json().code).toBe("E_JEV_FORMAT");
    expect(t6Judge.calls()).toBe(1);
    expect((await events(f)).length).toBe(eventsBeforeBad);
    const stateAtBad = await snapshot(f!);
    expect(stateAtBad.entities[f!.actorId]!.attrs.story_step).toBe("t6");

    mode = "reject";
    const restatement = await verify(f, {
      step: "t6", text: "少的那本是谁偷的？", clientTurnId: "g5a2-t6-reject",
    });
    expect(restatement.statusCode, restatement.body).toBe(200);
    expect(restatement.json().accepted, restatement.body).toBe(false);
    expect(JSON.stringify(restatement.json().facts ?? [])).toContain("没有通过");
    const t6State = t6Judge.states().at(-1)!;
    expect(t6State.target).toBeUndefined();
    expect(t6State.history).toBeUndefined();
    expect(JSON.stringify(t6State)).not.toContain("旧书市场");
    const afterReject = await events(f);
    expect(afterReject.length).toBe(eventsBeforeBad + 1);
    expect(afterReject.slice(eventsBeforeBad).some((event) => event.type === "memory.written")).toBe(false);
    const callsAtReject = t6Judge.calls();
    const replayReject = await verify(f, {
      step: "t6", text: "少的那本是谁偷的？", clientTurnId: "g5a2-t6-reject",
    });
    expect(replayReject.statusCode, replayReject.body).toBe(200);
    expect(replayReject.json().accepted, replayReject.body).toBe(false);
    expect(replayReject.json().replay, replayReject.body).toBe(true);
    expect(t6Judge.calls()).toBe(callsAtReject);
    expect((await events(f)).length).toBe(afterReject.length);
    const changed = await verify(f, {
      step: "t6", text: `${T6_TEXT}再核对`, clientTurnId: "g5a2-t6-reject",
    });
    expect(changed.statusCode, changed.body).toBe(409);
    expect(t6Judge.calls()).toBe(callsAtReject);

    mode = "accept";
    const eventsBeforeAccept = (await events(f)).length;
    const accepted = await verify(f, { step: "t6", text: T6_TEXT, clientTurnId: "g5a2-t6-accept" });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().accepted, accepted.body).toBe(true);
    expect(model.prompts.length).toBe(promptsBefore);
    const stateAfter = await snapshot(f!);
    expect(stateAfter.entities[f!.actorId]!.attrs.story_step).toBe("t7");
    expect(String(stateAfter.entities[f!.actorId]!.attrs.story_evidence ?? "")).toContain("ev_donation_gap");
    const batch = (await events(f)).slice(eventsBeforeAccept);
    expect(batch.filter((event) => event.type === "memory.written")).toHaveLength(1);
    expect(batch.filter((event) => event.type === "memory.written"
      && (event.payload as { ownerId?: string }).ownerId === f!.actorId)).toHaveLength(1);
    expect(batch.some((event) => event.type === "attr.changed"
      && ["story_testimony", "story_known_evidence"].includes(
        String((event.payload as { key?: unknown }).key),
      ))).toBe(false);
    expect(JSON.stringify(accepted.json().facts ?? [])).not.toContain("旧书市场");
    expect(JSON.stringify(accepted.json().facts ?? [])).not.toContain("老赵");
  }, 90_000);
});
