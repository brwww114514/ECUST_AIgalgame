import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { deliver, loadConversationPolicy, loadModes, validateUtterance } from "../../../packages/engine/src/v2/delivery.ts";
import { NpcAgent, type PresentActor } from "../../../packages/engine/src/v2/npc-agent.ts";
import { buildNpcMessages } from "../../../packages/engine/src/v2/npc-messages.ts";
import type { NpcStoryView } from "../../../packages/engine/src/v2/npc-view.ts";
import type { Delivery, Utterance, WorldState } from "../../../packages/shared/src/index.ts";
import { MockLlm } from "../../../packages/llm/src/mock.ts";
import { closedProps, closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import {
  closedStacksKnowledge, closedStacksKnowledgeWithPreview, type FormalPermitPreview,
} from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
import { createApp } from "./bootstrap.ts";
import { registerRoutes } from "./routes.ts";
import { isT3CandidateQuestions, t3CompleteAnswers } from "./closed-stacks-t3-test-answers.ts";

const headers = { origin: "https://galgame.test" };

it("陈默的实际模型输入只含同寝关系与已解锁证词，不含 secret/未来步骤", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-knowledge-prompt-"));
  const { app, deps } = await setup(dataDir);
  try {
    const opening = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    const { roomId, actorId } = opening.json<{ roomId: string; actorId: string }>();
    const path = `/api/v1/rooms/${roomId}`;
    const move = (locId: string) => app.inject({ method: "POST", url: `${path}/map/travel`, headers, payload: { actorId, locId } });
    await move("loc_canteen");
    const modes = await loadModes("content/v2/utterance-modes.json");
    const policy = await loadConversationPolicy("content/v2/conversation-policy.json");

    async function promptFor(npcId: string) {
      const llm = new MockLlm({ handler: () => JSON.stringify({ kind: "silent", reason: "test" }) });
      const agent = new NpcAgent({ llm, modes, policy, story: closedStacksKnowledge });
      const state = await deps.store.snapshot(roomId);
      await agent.decide({
        npcId, npcName: state.entities[npcId]?.name ?? npcId, state,
        deliveries: [], sceneText: "", memoryText: "", streak: 0,
        playerPresent: true, hardCapReached: false, listening: false,
      });
      return llm.lastRequest!.messages.map((message) => message.content).join("\n");
    }

    const initial = await promptFor("npc_closed_ma");
    expect(initial).toContain("陈默");
    expect(initial).toContain("同寝室");
    expect(initial).toContain("林晓");
    expect(initial).not.toContain("还不认识这位新同学");
    expect(initial).not.toContain("私配过闭架库钥匙");
    expect(initial).not.toContain("ts_ma_card");

    // 推进到陈默正式交付证词后再截一次真实输入。
    deps.storyJudge = { decide: async (_context: Record<string, unknown>, questions: Record<string, unknown>) => {
      if (isT3CandidateQuestions(questions)) return { answers: t3CompleteAnswers() };
      return { answers: { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 1 } } };
    } };
    const inspect = (step: string, propId: string) =>
      app.inject({ method: "POST", url: `${path}/story/inspect`, headers, payload: { step, propId } });
    const verify = (payload: object) =>
      app.inject({ method: "POST", url: `${path}/story/verify`, headers, payload });
    const t1 = closedTasks[0]!;
    const prop1 = closedProps.find((prop) => prop.taskIds.includes(t1.id))!;
    await move(prop1.locId);
    await inspect(t1.id, prop1.id);
    await verify({ step: t1.id, target: t1.doneOnTalk, text: "钥匙", clientTurnId: "k1" });
    await move(closedTasks[1]!.doneAtLoc);
    const prop2 = closedProps.find((prop) => prop.taskIds.includes("t2"))!;
    await inspect("t2", prop2.id);
    await verify({ step: "t2", target: closedTasks[1]!.doneOnTalk, text: "刷卡", clientTurnId: "k2" });
    await move(closedTasks[2]!.doneAtLoc);
    await verify({ step: "t3", target: closedTasks[2]!.doneOnTalk, text: "刷卡记录", clientTurnId: "k3" });

    const after = await promptFor("npc_closed_ma");
    expect(after).toContain("我借你的卡进了侧门");
    expect(after).not.toContain("你怕被当成凶手");
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("陈默五种行为投影：普通/引导/部分/当轮正式/已交付后追问，独立输入与优先级", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-knowledge-modes-"));
  const { app, deps } = await setup(dataDir);
  try {
    const opening = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    const { roomId } = opening.json<{ roomId: string }>();
    const base = await deps.store.snapshot(roomId);
    const playerId = Object.values(base.entities).find((e) => e.kind === "plr")!.id;
    const atT3 = (state: typeof base) => {
      state.entities[playerId]!.attrs["story_step"] = "t3";
    };
    const view = (mutate?: (state: typeof base) => void, preview?: FormalPermitPreview) => {
      const state = structuredClone(base);
      mutate?.(state);
      return preview
        ? closedStacksKnowledgeWithPreview(state, "npc_closed_ma", preview)!
        : closedStacksKnowledge(state, "npc_closed_ma")!;
    };
    const permit = (over: Partial<{ taskId: string; testimonyId: string; directTargetId: string }> = {}) => ({
      formalPermit: {
        taskId: over.taskId ?? "t3",
        testimonyId: over.testimonyId ?? "ts_ma_card",
        directTargetId: over.directTargetId ?? "npc_closed_ma",
      },
    });
    const label = (v: ReturnType<typeof view>) => v.persona.find((l) => l.source === "披露阶段")?.text ?? "";
    const stance = (v: ReturnType<typeof view>) => v.stance.map((l) => l.text).join("\n");
    const allText = (v: ReturnType<typeof view>) =>
      [v.profile, ...v.persona.map((l) => l.text), ...v.stance.map((l) => l.text)].join("\n");

    // 1) 普通：自然交流，不提前承认，也不给“引导”策略。
    const normal = view();
    expect(label(normal)).toContain("普通交流");
    expect(stance(normal)).toContain("先绕开或反问");
    expect(stance(normal)).not.toContain("可追问的方向");
    expect(stance(normal)).toContain("行动路线");
    expect(allText(normal)).not.toContain("复本");
    expect(allText(normal)).not.toContain("卡是你的");
    expect(JSON.stringify([normal.known, normal.persona, normal.stance])).toContain("17:50 已经回宿舍");
    expect(JSON.stringify([normal.known, normal.persona, normal.stance])).not.toContain("室友能证明");

    // 2) 引导：当前调查目标匹配陈默（已提交 story_step=t3），只换策略，不给新知识。
    const guidance = view((state) => {
      state.entities[playerId]!.attrs["story_step"] = "t3";
    });
    expect(label(guidance)).toContain("引导");
    expect(stance(guidance)).toContain("可追问的方向");
    expect(stance(guidance)).not.toContain("复本");
    expect(stance(guidance)).toContain("17:50 回宿舍");
    expect(stance(guidance)).not.toContain("室友能证明");

    // 3) 部分：只出示刷卡记录，不代表授权承认借卡/持卡/目的。
    const partial = view((state) => {
      state.entities["npc_closed_ma"]!.attrs["story_known_evidence"] = "ev_card_record";
    });
    expect(label(partial)).toContain("部分披露");
    expect(stance(partial)).toContain("不能证明是谁拿的");
    expect(stance(partial)).toContain("不要承认卡是你的");
    expect(stance(partial)).not.toContain("可以承认卡是你的");
    expect(stance(partial)).not.toContain("复本");
    expect(partial.authoritative).toEqual([]);

    // 4) 当轮正式：作用域许可（当前任务 t3 + 本人 + 对应证词 + 本轮直问目标）才成立，
    //    许可事实来自剧本真源，独立于已交付权威段；不能冒充已交付。
    const formalBase = view(atT3, permit());
    expect(label(formalBase)).toContain("引导"); // 默认视图始终是无许可投影
    const formal = formalBase.permitCandidate!;
    expect(label(formal)).toContain("当轮正式披露");
    expect(stance(formal)).toContain("明确许可");
    expect(stance(formal)).toContain("未指名的佐证");
    expect(stance(formal)).toContain("这不是已经交付的证词");
    expect(formal.authoritative).toEqual([]);
    expect(formal.permit!.required[0]!.text).toContain("我借你的卡进了侧门");
    expect(formal.permit!.required[0]!.source).toBe("本人陈述");
    // 许可与 withheld 不能同轮下发：正式态不再给“先绕开/不能主动说”的私事。
    expect(formal.withheld).toEqual([]);
    expect(JSON.stringify(formal.stance)).not.toContain("先绕开");
    expect(JSON.stringify(formal.permit!.allowed)).toContain("17:50 已经回宿舍");
    expect(JSON.stringify(formal.permit!.allowed)).not.toContain("室友能证明");

    // 作用域校验：开局/错误任务/错误人/错误证词/旁听都拿不到许可候选。
    expect(view(undefined, permit()).permitCandidate).toBeUndefined();
    expect(label(view(undefined, permit()))).toContain("普通交流");
    expect(view(atT3, permit({ taskId: "t1" })).permitCandidate).toBeUndefined();
    expect(view(atT3, permit({ testimonyId: "ts_lin_keys" })).permitCandidate).toBeUndefined();
    expect(view(atT3, permit({ directTargetId: "npc_closed_jin" })).permitCandidate).toBeUndefined();
    // followup 必须精确匹配本人对应证词，不能因为“有任意证词”就进入。
    const foreignTestimony = view((state) => {
      state.entities["npc_closed_ma"]!.attrs["story_testimony"] = "ts_lin_second_key";
    });
    expect(label(foreignTestimony)).toContain("普通交流");
    expect(label(foreignTestimony)).not.toContain("已交付后追问");
    const wrongNpc = closedStacksKnowledgeWithPreview(
      (() => { const state = structuredClone(base); atT3(state); return state; })(),
      "npc_closed_lin", permit({ directTargetId: "npc_closed_lin" }),
    )!;
    expect(wrongNpc.permitCandidate).toBeUndefined();
    // 即使与开局任务完全匹配，未启用披露预演的人物也不可获得许可。
    const lin = closedStacksKnowledgeWithPreview(base, "npc_closed_lin",
      permit({ taskId: "t1", testimonyId: "ts_lin_keys", directTargetId: "npc_closed_lin" }))!;
    expect(lin.permit).toBeUndefined();
    expect(lin.withheld).toEqual(closedStacksKnowledge(base, "npc_closed_lin")!.withheld);

    // 5) 已交付后追问：只基于已交付证词，不再否认。
    const followup = view((state) => {
      state.entities["npc_closed_ma"]!.attrs["story_testimony"] = "ts_ma_card";
    });
    expect(label(followup)).toContain("已交付后追问");
    expect(stance(followup)).toContain("不要否认");
    expect(JSON.stringify(followup.authoritative)).toContain("我借你的卡进了侧门");

    // 优先级：已交付不因旧证据/旧许可退回；当轮许可优先于部分；引导优先于普通。
    const deliveredAndEvidence = view((state) => {
      const ma = state.entities["npc_closed_ma"]!;
      ma.attrs["story_known_evidence"] = "ev_card_record";
      ma.attrs["story_testimony"] = "ts_ma_card";
    });
    expect(label(deliveredAndEvidence)).toContain("已交付后追问");
    const deliveredAndPreview = view((state) => {
      atT3(state);
      state.entities["npc_closed_ma"]!.attrs["story_testimony"] = "ts_ma_card";
    }, permit());
    expect(label(deliveredAndPreview)).toContain("已交付后追问");
    expect(deliveredAndPreview.permitCandidate).toBeUndefined();
    const previewAndEvidence = view((state) => {
      atT3(state);
      state.entities["npc_closed_ma"]!.attrs["story_known_evidence"] = "ev_card_record";
    }, permit());
    expect(label(previewAndEvidence.permitCandidate!)).toContain("当轮正式披露");

    // 其他人的证词不越权到陈默：林静的证词不会让陈默进入“已交付”或拿到她的内容。
    const linTestimony = view((state) => {
      state.entities["npc_closed_lin"]!.attrs["story_testimony"] = "ts_lin_keys";
    });
    expect(label(linTestimony)).toContain("普通交流");
    expect(JSON.stringify(linTestimony.authoritative)).not.toContain("借你的卡");

    // 每种态都同时给直问与旁听两行。
    for (const mode of [normal, guidance, partial, formal, followup]) {
      expect(mode.stance.map((l) => l.source)).toEqual(["直问", "旁听"]);
    }
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("五种投影的完整 messages 段落对照：许可段独立、权威段不伪造、玩家猜测只在 user", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-knowledge-sections-"));
  const { app, deps } = await setup(dataDir);
  try {
    const opening = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    const { roomId } = opening.json<{ roomId: string }>();
    const base = await deps.store.snapshot(roomId);
    const player = Object.values(base.entities).find((e) => e.kind === "plr")!;
    const modes = await loadModes("content/v2/utterance-modes.json");
    const policy = await loadConversationPolicy("content/v2/conversation-policy.json");
    const build = (state: typeof base, story: ReturnType<typeof closedStacksKnowledge>) => buildNpcMessages({
      npcId: "npc_closed_ma", npcName: "陈默", state,
      deliveries: [{
        to: "npc_closed_ma", speaker: player.id, utteranceId: "u1", mode: "addressed",
        target: "npc_closed_ma", channels: ["content"], content: "我猜是你刷了我的卡进侧门",
      }],
      sceneText: "", memoryText: "", streak: 0, playerPresent: true,
      hardCapReached: false, listening: false,
      present: Object.values(state.entities).map((e) => ({ id: e.id, name: e.name, kind: e.kind })),
      loc: { locId: "loc_canteen", locName: "一食堂" },
      story,
    }, modes, policy);

    // 普通态：没有许可段/权威段/未指名室友佐证；玩家猜测只在最后一条 user。
    const normalState = structuredClone(base);
    const normalMsgs = build(normalState, closedStacksKnowledge(normalState, "npc_closed_ma")!);
    const normalSystems = normalMsgs.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    const normalUsers = normalMsgs.filter((m) => m.role === "user");
    expect(normalSystems).not.toContain("【剧情·本轮许可（脚本真源）】");
    expect(normalSystems).not.toContain("【已发生·已确认优先】");
    expect(normalSystems).not.toContain("室友能证明");
    expect(normalSystems).toContain("17:50 已经回宿舍");
    expect(normalSystems).not.toContain("我猜是你刷了我的卡");
    expect(normalUsers[normalUsers.length - 1]!.content).toContain("我猜是你刷了我的卡进侧门");
    expect(normalUsers.slice(0, -1).map((m) => m.content).join("\n")).not.toContain("我猜是你刷了我的卡");

    // 当轮正式：许可段在行为边界之后、已交付权威段不出现；许可原文来自剧本真源。
    const formalState = structuredClone(base);
    formalState.entities[player.id]!.attrs["story_step"] = "t3";
    const formalStory = closedStacksKnowledgeWithPreview(formalState, "npc_closed_ma", {
      formalPermit: { taskId: "t3", testimonyId: "ts_ma_card", directTargetId: "npc_closed_ma" },
    })!.permitCandidate!;
    const formalMsgs = build(formalState, formalStory);
    const formalSystems = formalMsgs.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    expect(formalSystems).toContain("【剧情·本轮许可（脚本真源）】");
    expect(formalSystems).toContain("我借你的卡进了侧门");
    expect(formalSystems).toContain("这只是本轮许可，不等于已经对玩家交付过");
    expect(formalSystems).not.toContain("【已发生·已确认优先】");
    expect(formalSystems.indexOf("本轮行为边界")).toBeLessThan(formalSystems.indexOf("【剧情·本轮许可（脚本真源）】"));

    // 已交付后追问：权威段按“本人陈述”标注，不再出现许可段。
    const doneState = structuredClone(formalState);
    doneState.entities["npc_closed_ma"]!.attrs["story_testimony"] = "ts_ma_card";
    const doneStory = closedStacksKnowledge(doneState, "npc_closed_ma")!;
    const doneMsgs = build(doneState, doneStory);
    const doneSystems = doneMsgs.filter((m) => m.role === "system").map((m) => m.content).join("\n");
        expect(doneSystems).toContain("正式说明");
    expect(doneSystems).toContain("本人陈述");
    expect(doneSystems).not.toContain("【剧情·本轮许可（脚本真源）】");
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("P1 预演候选只在真实直问且计划允许时生效，其余回退完整无许可投影", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-knowledge-candidate-"));
  const { app, deps } = await setup(dataDir);
  try {
    const opening = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    const { roomId } = opening.json<{ roomId: string }>();
    const path = `/api/v1/rooms/${roomId}`;
    const modes = await loadModes("content/v2/utterance-modes.json");
    const policy = await loadConversationPolicy("content/v2/conversation-policy.json");
    const base = await deps.store.snapshot(roomId);
    const player = Object.values(base.entities).find((e) => e.kind === "plr")!;
    // 真实房间移动到食堂：现场名单直接取 room.scene.presentIds，不手造投递。
    const moved = await app.inject({
      method: "POST", url: `${path}/map/travel`, headers, payload: { actorId: player.id, locId: "loc_canteen" },
    });
    expect(moved.statusCode, moved.body).toBe(200);
    const state = await deps.store.snapshot(roomId);
    const presentIds = state.room.scene.presentIds ?? [];
    const actors: PresentActor[] = presentIds.map((id) => {
      const e = state.entities[id];
      return { id, name: e?.kind === "plr" ? "玩家" : (e?.name ?? id), kind: e?.kind ?? "unknown" };
    });
    const nameOf = (id: string) => {
      const e = state.entities[id];
      return e?.kind === "plr" ? "玩家" : (e?.name ?? id);
    };
    const atT3 = structuredClone(state);
    atT3.entities[player.id]!.attrs["story_step"] = "t3";
    const guard: FormalPermitPreview = { formalPermit: { taskId: "t3", testimonyId: "ts_ma_card", directTargetId: "npc_closed_ma" } };
    const story = closedStacksKnowledgeWithPreview(atT3, "npc_closed_ma", guard)!;
    // 真实 validateUtterance + deliver：deliveries 就是生产会发给陈默的那份副本。
    const delivered = (over: Record<string, unknown> = {}): Delivery[] => {
      const raw = {
        id: `u_${String(over.id ?? "candidate")}`, speaker: player.id, mode: "addressed",
        target: "npc_closed_ma", content: "你进侧门是去做什么？", action: "看着陈默", ...over,
      };
      const checked = validateUtterance(raw as Utterance, modes, policy, presentIds);
      expect(checked.ok, String((checked as { message?: string }).message ?? "validate")).toBe(true);
      return deliver((checked as { value: Utterance }).value, { recipients: presentIds, modes, nameOf, noticeFor: nameOf });
    };
    const build = (all: Delivery[], over: {
      listening?: boolean; hardCapReached?: boolean; playerPresent?: boolean;
      state?: Readonly<WorldState>; story?: NpcStoryView | undefined;
    } = {}) => buildNpcMessages({
      npcId: "npc_closed_ma", npcName: "陈默", state: atT3,
      deliveries: all.filter((d) => d.to === "npc_closed_ma"), sceneText: "", memoryText: "",
      streak: 0, playerPresent: true, hardCapReached: false, listening: false, present: actors,
      story, ...over,
    }, modes, policy);
    const system = (messages: { role: string; content: string }[]) =>
      messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    const expectNoPermit = (text: string) => {
      expect(text).not.toContain("【剧情·本轮许可（脚本真源）】");
      expect(text).not.toContain("我借你的卡进了侧门");
    };

    // 缺省/无投递：完整无许可投影（引导态），不出现许可原文。
    const empty = system(build([]));
    expect(empty).toContain("本轮阶段：引导");
    expectNoPermit(empty);

    // 公开单目标直问本人且可发言：许可候选生效。
    const direct = system(build(delivered()));
    expect(direct).toContain("本轮阶段：当轮正式披露");
    expect(direct).toContain("【剧情·本轮许可（脚本真源）】");
    expect(direct).toContain("我借你的卡进了侧门");

    // 广播点名本人：广播模式不需要具名目标，不算直问；副本 target 是收件者自身。
    const bcastSingle = delivered({ mode: "broadcast", target: "npc_closed_ma" });
    expect(bcastSingle.find((d) => d.to === "npc_closed_ma")!.target).toBe("npc_closed_ma");
    const bcast1 = system(build(bcastSingle));
    expect(bcast1).toContain("本轮阶段：引导");
    expectNoPermit(bcast1);

    // 广播点名 [本人,老赵]：每份副本 target 为收件者自身，陈默也不得获得许可。
    const bcastBoth = delivered({ mode: "broadcast", target: ["npc_closed_ma", "npc_closed_jin"] });
    expect(bcastBoth.find((d) => d.to === "npc_closed_ma")!.target).toBe("npc_closed_ma");
    expect(bcastBoth.find((d) => d.to === "npc_closed_jin")!.target).toBe("npc_closed_jin");
    const bcast2 = system(build(bcastBoth));
    expect(bcast2).toContain("本轮阶段：引导");
    expectNoPermit(bcast2);

    // 无目标广播。
    const bcastNone = system(build(delivered({ mode: "broadcast", target: undefined })));
    expectNoPermit(bcastNone);

    // 问老赵、陈默旁听：不能凭“听见了”拿到许可。
    const bystander = system(build(delivered({ target: "npc_closed_jin" })));
    expect(bystander).toContain("本轮阶段：引导");
    expectNoPermit(bystander);

    // 悄悄话不是公开直问：回退。
    const whisper = system(build(delivered({ mode: "whisper", target: "npc_closed_ma", action: "压低声音" })));
    expectNoPermit(whisper);

    // 另一个在场 NPC 同时直接点名本人：多义，回退。
    const otherNpc = presentIds.find((id) => id !== "npc_closed_ma" && state.entities[id]?.kind === "npc")!;
    const ambiguous = system(build([
      ...delivered(),
      ...delivered({ id: "other", speaker: otherNpc, action: undefined, content: "陈默，你下午去哪了？" }),
    ]));
    expectNoPermit(ambiguous);

    // 插话/禁言、达上限、自动：都不允许说话或没有玩家直问。
    expectNoPermit(system(build(delivered(), { listening: true })));
    expectNoPermit(system(build(delivered(), { hardCapReached: true })));
    expectNoPermit(system(build(delivered(), { playerPresent: false })));

    // 已交付后追问：候选校验不过，回退为 followup 权威态，且不出现许可段。
    const done = structuredClone(atT3);
    done.entities["npc_closed_ma"]!.attrs["story_testimony"] = "ts_ma_card";
    const doneStory = closedStacksKnowledgeWithPreview(done, "npc_closed_ma", guard)!;
    const doneText = system(build(delivered(), { state: done, story: doneStory }));
    expect(doneText).toContain("本轮阶段：已交付后追问");
    expect(doneText).toContain("正式说明");
    // 追问态的“我借你的卡进了侧门”是【已发生·已确认优先】里的本人陈述，只禁许可段本身。
    expect(doneText).not.toContain("【剧情·本轮许可（脚本真源）】");

    // 五态默认投影仍完整：普通/引导/部分各自出现阶段行，正式只走候选。
    const normal = structuredClone(base);
    const normalText = system(buildNpcMessages({
      npcId: "npc_closed_ma", npcName: "陈默", state: normal, deliveries: delivered().filter((d) => d.to === "npc_closed_ma"),
      sceneText: "", memoryText: "", streak: 0, playerPresent: true, hardCapReached: false,
      listening: false, present: actors, story: closedStacksKnowledge(normal, "npc_closed_ma"),
    }, modes, policy));
    expect(normalText).toContain("本轮阶段：普通交流");
    expectNoPermit(normalText);
    const partial = structuredClone(base);
    partial.entities["npc_closed_ma"]!.attrs["story_known_evidence"] = "ev_card_record";
    const partialText = system(buildNpcMessages({
      npcId: "npc_closed_ma", npcName: "陈默", state: partial, deliveries: delivered().filter((d) => d.to === "npc_closed_ma"),
      sceneText: "", memoryText: "", streak: 0, playerPresent: true, hardCapReached: false,
      listening: false, present: actors, story: closedStacksKnowledge(partial, "npc_closed_ma"),
    }, modes, policy));
    expect(partialText).toContain("本轮阶段：部分披露");
    expectNoPermit(partialText);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});


async function setup(dataDir: string) {
  const app = Fastify();
  const deps = await createApp({
    port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "test", trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  });
  registerRoutes(app, deps);
  return { app, deps };
}
