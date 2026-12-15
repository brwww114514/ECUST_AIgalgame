/**
 * G5a-2：t4/t5 对话自动判定与 t6 无 NPC 显式推理（真实 createApp/registerRoutes/FileStore）。
 *
 * 断言真实检查路径、逐字许可、原子推进、步骤/证词隔离、重放/重启与公开出口不泄底。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { closedStacksKnowledge } from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
import {
  boot, closeAndRemove, events, get, inspect, move, snapshot, verify, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import {
  BAI, YAN, MA, chat, installJudge, installModel,
  prepareT5, prepareT6, reachT3, reachT4Explicit,
} from "./closed-stacks-g5a2.fixture.ts";

const T3_TESTIMONY = closedTasks[2]!.testimony!.text;
const T4_TESTIMONY = closedTasks[3]!.testimony!.text;
const T5_TESTIMONY = closedTasks[4]!.testimony!.text;
const T3_TEXT = "你借我的卡从侧门进去做什么？";
const T4_TEXT = "门锁上的划痕说明什么？她能不能自己锁门？";
const T5_TEXT = "你配过闭架库钥匙吗？部门钥匙使用会登记吗？";
const T6_TEXT = "清单列了十二种书只登记十一种，第十二行墨色更深、扉页没有小方印，少的那本是不是后来补录的，而不是捐来的？";

let dataDir = "";
let f: Fx | undefined;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
  f = undefined;
});

describe("G5a-2 t3→t4→t5→t6 真实链路", () => {
  it("t3 自动→t4/t5 自动逐字→t6 显式推理→t7；无 NPC 许可/记忆，旧记录可重放", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a2-auto-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    const model = installModel(f, {
      [MA]: { kind: "speak", content: T3_TESTIMONY },
      [BAI]: { kind: "speak", content: T4_TESTIMONY },
      [YAN]: { kind: "speak", content: T5_TESTIMONY },
    });
    const judge = installJudge(f);

    await reachT3(f);
    const setupCalls = judge.calls();
    const t3 = await chat(f, T3_TEXT, "g5a2-auto-t3", { target: MA });
    expect(t3.statusCode, t3.body).toBe(200);
    expect(t3.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(setupCalls + 1);
    let state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t4");
    expect(String(state.entities[MA]!.attrs.story_testimony ?? "")).toContain("ts_ma_card");
    const t4View = (await get(f, `${f.path}/story`)).json<{
      step: string;
      investigation: {
        current: { detail: string; props: Array<{ id: string; locId: string }> };
        verify: { ready: boolean };
      };
    }>();
    expect(t4View.step).toBe("t4");
    expect(t4View.investigation.current.detail).toContain("伤情");
    expect(t4View.investigation.current.detail).toContain("能不能自己锁门");
    expect(t4View.investigation.current.detail).not.toContain("死亡时间");
    expect(t4View.investigation.current.props.map((prop) => prop.id)).toContain("lib_doorlock");
    expect(t4View.investigation.verify.ready).toBe(false);

    await move(f, "loc_library");
    await inspect(f, "t4", "lib_doorlock");
    await move(f, "loc_health");
    const t4 = await chat(f, T4_TEXT, "g5a2-auto-t4", { target: BAI });
    expect(t4.statusCode, t4.body).toBe(200);
    expect(t4.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(setupCalls + 2);
    state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t5");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_forensic");
    expect(String(state.entities[BAI]!.attrs.story_testimony ?? "")).toContain("ts_bai_forensic");
    const t5View = (await get(f, `${f.path}/story`)).json<{
      investigation: { current: { props: Array<{ id: string }> }; evidence: Array<{ id: string }> };
    }>();
    expect(t5View.investigation.current.props.map((prop) => prop.id)).toContain("lib_keymachine");
    expect(t5View.investigation.evidence.map((entry) => entry.id)).toContain("ev_forensic");
    const t4Context = judge.states()[setupCalls + 1]!;
    expect(t4Context.target).toBe("老许");
    expect((t4Context.evidence as Array<{ id: string }>).map((entry) => entry.id))
      .toEqual(["ev_door_lock", "ev_chen_statement"]);
    expect(JSON.stringify(t4Context)).not.toContain("后脑");
    expect(JSON.stringify(t4Context)).not.toContain("几秒");
    expect(JSON.stringify(t4Context)).not.toContain("不可能");
    expect(JSON.stringify(t4Context)).not.toContain(T4_TESTIMONY);
    const t4Questions = JSON.stringify(judge.questions()[setupCalls + 1]);
    expect(t4Questions).toContain("她能自己锁门吗");
    expect(t4Questions).toContain("她肯定能自己锁门");
    expect(t4Questions).not.toContain("后脑");
    const baiPrompt = model.prompts.filter((entry) => entry.actor === BAI).at(-1)!.text;
    expect(baiPrompt).toContain(T4_TESTIMONY);
    expect(baiPrompt).not.toContain(T5_TESTIMONY);
    expect(baiPrompt).not.toContain("旧书市场");

    await prepareT5(f);
    const t5 = await chat(f, T5_TEXT, "g5a2-auto-t5", { target: YAN });
    expect(t5.statusCode, t5.body).toBe(200);
    expect(t5.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(setupCalls + 3);
    state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t6");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_yan_key");
    expect(String(state.entities[YAN]!.attrs.story_testimony ?? "")).toContain("ts_yan_key");
    const t6View = (await get(f, `${f.path}/story`)).json<{
      investigation: { current: { target?: string; props: Array<{ id: string }> } };
    }>();
    expect(t6View.investigation.current.target).toBeUndefined();
    expect(t6View.investigation.current.props.map((prop) => prop.id)).toContain("info_archive");
    const t5Context = judge.states()[setupCalls + 2]!;
    expect(t5Context.target).toBe("顾青");
    expect((t5Context.evidence as Array<{ id: string }>).map((entry) => entry.id))
      .toEqual(["ev_key_machine", "ev_forensic"]);
    expect(JSON.stringify(t5Context)).not.toContain("我确实配过");
    expect(JSON.stringify(t5Context)).not.toContain("不想留下记录");
    const t5Questions = JSON.stringify(judge.questions()[setupCalls + 2]);
    expect(t5Questions).toContain("不要求玩家先说出配钥匙动机");
    expect(t5Questions).not.toContain("我确实配过");
    expect(t5Questions).not.toContain("不想留下记录");
    const yanPrompt = model.prompts.filter((entry) => entry.actor === YAN).at(-1)!.text;
    expect(yanPrompt).toContain(T5_TESTIMONY);
    expect(yanPrompt).not.toContain("旧书市场");
    const yanView = JSON.stringify(closedStacksKnowledge(state, YAN) ?? null);
    expect(yanView).toContain("10 月 12 日我确实配过");
    expect(yanView).not.toContain("周文英今晚值班");
    expect(yanView).not.toContain("我借你的卡进了侧门");
    const baiView = JSON.stringify(closedStacksKnowledge(state, BAI) ?? null);
    expect(baiView).toContain("法医说周文英后脑");
    expect(baiView).not.toContain("10 月 12 日我确实配过");

    await prepareT6(f);
    const eventsBeforeT6 = (await events(f)).length;
    const promptsBeforeT6 = model.prompts.length;
    const callsBeforeT6 = judge.calls();
    const wrongTarget = await verify(f, {
      step: "t6", target: BAI, text: T6_TEXT, clientTurnId: "g5a2-t6-wrong-target",
    });
    expect(wrongTarget.statusCode, wrongTarget.body).toBe(409);
    expect(judge.calls()).toBe(callsBeforeT6);
    expect((await events(f)).length).toBe(eventsBeforeT6);

    const t6 = await verify(f, { step: "t6", text: T6_TEXT, clientTurnId: "g5a2-t6" });
    expect(t6.statusCode, t6.body).toBe(200);
    expect(t6.json().accepted, t6.body).toBe(true);
    expect(judge.calls()).toBe(callsBeforeT6 + 1);
    expect(model.prompts.length).toBe(promptsBeforeT6);
    state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t7");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_donation_gap");
    const t6Context = judge.states().at(-1)!;
    expect(Object.keys(t6Context).sort()).toEqual([
      "clue", "detail", "evidence", "location", "playerStatement", "speaker", "step", "task", "utterance",
    ]);
    expect(t6Context.target).toBeUndefined();
    expect(t6Context.history).toBeUndefined();
    expect((t6Context.evidence as Array<{ id: string }>).map((entry) => entry.id))
      .toEqual(["ev_1985_list", "ev_yan_key"]);
    expect(JSON.stringify(t6Context)).not.toContain("旧书市场");
    expect(JSON.stringify(t6Context)).not.toContain("老赵");
    const t6Questions = JSON.stringify(judge.questions().at(-1));
    expect(t6Questions).toContain("补录");
    expect(t6Questions).toContain("少的那本是谁偷的");
    expect(t6Questions).not.toContain("旧书市场");
    expect(t6Questions).not.toContain("老赵");
    const t6Facts = (t6.json().facts as string[]).join("\n");
    expect(t6Facts).toContain("十二种书只登记十一种");
    expect(t6Facts).not.toContain("旧书市场");
    const t6Batch = (await events(f)).slice(eventsBeforeT6);
    expect(t6Batch.filter((event) => event.type === "memory.written"
      && (event.payload as { ownerId?: string }).ownerId !== f!.actorId)).toHaveLength(0);
    expect(t6Batch.filter((event) => event.type === "memory.written"
      && (event.payload as { ownerId?: string }).ownerId === f!.actorId)).toHaveLength(1);
    expect(t6Batch.some((event) => event.type === "attr.changed"
      && ["story_testimony", "story_known_evidence"].includes(
        String((event.payload as { key?: unknown }).key),
      ))).toBe(false);
    expect(t6Batch.some((event) => event.type === "memory.written"
      && String((event.payload as { content?: unknown }).content).includes("旧书市场"))).toBe(false);

    const t6EventsAfter = (await events(f)).length;
    const t6CallsAfter = judge.calls();
    const replayT6 = await verify(f, { step: "t6", text: T6_TEXT, clientTurnId: "g5a2-t6" });
    expect(replayT6.statusCode, replayT6.body).toBe(200);
    expect(replayT6.json().replay, replayT6.body).toBe(true);
    expect(judge.calls()).toBe(t6CallsAfter);
    expect((await events(f)).length).toBe(t6EventsAfter);
    const changedT6 = await verify(f, { step: "t6", text: `${T6_TEXT}再说一遍`, clientTurnId: "g5a2-t6" });
    expect(changedT6.statusCode, changedT6.body).toBe(409);
    expect(judge.calls()).toBe(t6CallsAfter);
    expect((await events(f)).length).toBe(t6EventsAfter);

    // 跨步骤重放 t4 自动记录：零新判定/零新模型/零新事件。
    const eventsBeforeReplay = (await events(f)).length;
    const promptsBeforeReplay = model.prompts.length;
    const replayT4 = await chat(f, T4_TEXT, "g5a2-auto-t4", { target: BAI });
    expect(replayT4.statusCode, replayT4.body).toBe(200);
    expect(replayT4.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(t6CallsAfter);
    expect(model.prompts.length).toBe(promptsBeforeReplay);
    expect((await events(f)).length).toBe(eventsBeforeReplay);
  }, 120_000);

  it("t3 显式→t4 显式（重启后旧档）→t5 自动→t6 显式：回执重放/改文/跨步冲突", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a2-explicit-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installJudge(f);
    await reachT4Explicit(f);
    expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t4");
    const roomId = f.roomId;
    const actorId = f.actorId;
    await f.close();
    f = undefined;
    f = await boot(dataDir, { roomId, actorId }, { g4C2b: true });
    const model = installModel(f, {
      [YAN]: { kind: "speak", content: T5_TESTIMONY },
    });
    const judge = installJudge(f);
    expect((await snapshot(f!)).entities[actorId]!.attrs.story_step).toBe("t4");

    const crossStep = await verify(f, {
      step: "t4", target: BAI, text: T4_TEXT, clientTurnId: "g5a2-t1",
    });
    expect(crossStep.statusCode, crossStep.body).toBe(409);
    expect(judge.calls()).toBe(0);

    const t4 = await verify(f, {
      step: "t4", target: BAI, text: "法医对她的伤怎么看？她是不是自己锁的门？", clientTurnId: "g5a2-exp-t4",
    });
    expect(t4.statusCode, t4.body).toBe(200);
    expect(t4.json().accepted, t4.body).toBe(true);
    expect(judge.calls()).toBe(1);
    expect(model.prompts).toHaveLength(0);
    const stateAfterT4 = await snapshot(f!);
    expect(stateAfterT4.entities[actorId]!.attrs.story_step).toBe("t5");
    expect(String(stateAfterT4.entities[BAI]!.attrs.story_testimony ?? "")).toContain("ts_bai_forensic");
    expect((t4.json().facts as string[]).join("\n")).toContain("法医说");

    const eventsAfterT4 = (await events(f)).length;
    const callsAfterT4 = judge.calls();
    const replay = await verify(f, {
      step: "t4", target: BAI, text: "法医对她的伤怎么看？她是不是自己锁的门？", clientTurnId: "g5a2-exp-t4",
    });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json().accepted, replay.body).toBe(true);
    expect(replay.json().replay, replay.body).toBe(true);
    expect(judge.calls()).toBe(callsAfterT4);
    expect((await events(f)).length).toBe(eventsAfterT4);
    const changed = await verify(f, {
      step: "t4", target: BAI, text: "法医对她的伤怎么看？", clientTurnId: "g5a2-exp-t4",
    });
    expect(changed.statusCode, changed.body).toBe(409);
    expect(judge.calls()).toBe(callsAfterT4);
    expect((await events(f)).length).toBe(eventsAfterT4);

    await prepareT5(f);
    const t5 = await chat(f, T5_TEXT, "g5a2-exp-t5-auto", { target: YAN });
    expect(t5.statusCode, t5.body).toBe(200);
    expect(t5.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(callsAfterT4 + 1);
    expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t6");
    const stateAfterT5 = await snapshot(f!);
    expect(String(stateAfterT5.entities[YAN]!.attrs.story_testimony ?? "")).toContain("ts_yan_key");

    await prepareT6(f);
    const t6 = await verify(f, { step: "t6", text: T6_TEXT, clientTurnId: "g5a2-exp-t6" });
    expect(t6.statusCode, t6.body).toBe(200);
    expect(t6.json().accepted, t6.body).toBe(true);
    expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t7");
  }, 90_000);

  it("t3 自动 v2 记录后 t4 显式仍可核对，随后 t5 自动继续", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a2-mixed-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel(f, {
      [MA]: { kind: "speak", content: T3_TESTIMONY },
      [YAN]: { kind: "speak", content: T5_TESTIMONY },
    });
    installJudge(f);
    await reachT3(f);
    const t3 = await chat(f, T3_TEXT, "g5a2-mixed-t3", { target: MA });
    expect(t3.statusCode, t3.body).toBe(200);
    expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t4");
    await move(f, "loc_library");
    await inspect(f, "t4", "lib_doorlock");
    await move(f, "loc_health");
    const judge = installJudge(f);
    const t4 = await verify(f, {
      step: "t4", target: BAI, text: T4_TEXT, clientTurnId: "g5a2-mixed-t4",
    });
    expect(t4.statusCode, t4.body).toBe(200);
    expect(t4.json().accepted, t4.body).toBe(true);
    expect(judge.calls()).toBe(1);
    expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t5");
    await prepareT5(f);
    const t5 = await chat(f, T5_TEXT, "g5a2-mixed-t5-auto", { target: YAN });
    expect(t5.statusCode, t5.body).toBe(200);
    expect(t5.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(2);
    expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t6");
  }, 90_000);
});
