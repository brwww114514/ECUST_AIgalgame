import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { loadConversationPolicy, loadModes } from "../../../packages/engine/src/v2/delivery.ts";
import { NpcAgent } from "../../../packages/engine/src/v2/npc-agent.ts";
import { MockLlm } from "../../../packages/llm/src/mock.ts";
import { closedProps, closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { closedStacksKnowledge, closedStacksKnowledgeWithPreview } from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
import { createApp } from "./bootstrap.ts";
import { registerRoutes } from "./routes.ts";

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
    deps.storyJudge = { decide: async () => ({ answers: {
      verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: 1, grounded: 1,
    } }) };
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
    const view = (mutate?: (state: typeof base) => void, preview?: { formalPermit: true }) => {
      const state = structuredClone(base);
      mutate?.(state);
      return preview
        ? closedStacksKnowledgeWithPreview(state, "npc_closed_ma", preview)!
        : closedStacksKnowledge(state, "npc_closed_ma")!;
    };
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

    // 2) 引导：当前调查目标匹配陈默（已提交 story_step=t3），只换策略，不给新知识。
    const guidance = view((state) => {
      state.entities[playerId]!.attrs["story_step"] = "t3";
    });
    expect(label(guidance)).toContain("引导");
    expect(stance(guidance)).toContain("可追问的方向");
    expect(stance(guidance)).not.toContain("复本");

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

    // 4) 当轮正式：类型化预演输入（不写状态、无路由），表达许可内事实但不冒充已交付。
    const formal = view(undefined, { formalPermit: true });
    expect(label(formal)).toContain("当轮正式披露");
    expect(stance(formal)).toContain("明确的许可");
    expect(stance(formal)).toContain("这不是已经交付的证词");
    expect(formal.authoritative).toEqual([]);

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
      state.entities["npc_closed_ma"]!.attrs["story_testimony"] = "ts_ma_card";
    }, { formalPermit: true });
    expect(label(deliveredAndPreview)).toContain("已交付后追问");
    const previewAndEvidence = view((state) => {
      state.entities["npc_closed_ma"]!.attrs["story_known_evidence"] = "ev_card_record";
    }, { formalPermit: true });
    expect(label(previewAndEvidence)).toContain("当轮正式披露");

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
