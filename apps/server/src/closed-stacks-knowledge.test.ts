import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { loadConversationPolicy, loadModes } from "../../../packages/engine/src/v2/delivery.ts";
import { NpcAgent } from "../../../packages/engine/src/v2/npc-agent.ts";
import { MockLlm } from "../../../packages/llm/src/mock.ts";
import { closedProps, closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { closedStacksKnowledge } from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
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

it("陈默五态纯投影：普通/引导/部分/正式/后续，冲突时正式优先；其他 NPC 用安全动机", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-knowledge-stages-"));
  const { app, deps } = await setup(dataDir);
  try {
    const opening = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    const { roomId } = opening.json<{ roomId: string }>();
    const base = await deps.store.snapshot(roomId);
    const view = (mutate?: (state: typeof base) => void) => {
      const state = structuredClone(base);
      mutate?.(state);
      return closedStacksKnowledge(state, "npc_closed_ma")!;
    };
    const lines = (v: NonNullable<ReturnType<typeof closedStacksKnowledge>>) =>
      [...v.persona, ...v.stance, ...(v.profile ? [{ text: v.profile }] : [])].map((l) => l.text).join("\n");
    const stage = (v: NonNullable<ReturnType<typeof closedStacksKnowledge>>) =>
      v.persona.find((l) => l.source === "披露阶段")?.text;

    // 普通 + 引导：室友语气、给可追问方向，不预告秘密。
    const normal = view();
    expect(stage(normal)).toContain("普通交流");
    expect(normal.stance[0]!.text).toContain("可追问的方向");
    expect(lines(normal)).toContain("你现在的目标：想解释清楚今天下午的行踪");
    expect(lines(normal)).not.toContain("复本");
    expect(lines(normal)).not.toContain("借了林晓的校园卡");

    // 部分：只能到已出示证据授权的那一部分，复本仍未解锁。
    const partial = view((state) => {
      state.entities["npc_closed_ma"]!.attrs["story_known_evidence"] = "ev_card_record";
    });
    expect(stage(partial)).toContain("部分披露");
    expect(partial.stance[0]!.text).toContain("刷卡记录");
    expect(lines(partial)).not.toContain("复本");
    expect(lines(partial)).toContain("还没准备好");

    // 正式 + 后续追问：证词进入权威段，边界改为不改口、不加新细节。
    const formal = view((state) => {
      state.entities["npc_closed_ma"]!.attrs["story_testimony"] = "ts_ma_card";
    });
    expect(stage(formal)).toContain("正式披露");
    expect(formal.stance[0]!.text).toContain("后续追问");
    expect(JSON.stringify(formal.authoritative)).toContain("我借你的卡进了侧门");
    expect(lines(formal)).toContain("把已经正式说明的事说清楚");

    // 冲突优先级：证据已见 + 证词已交付 → 正式优先。
    const both = view((state) => {
      const ma = state.entities["npc_closed_ma"]!;
      ma.attrs["story_known_evidence"] = "ev_card_record";
      ma.attrs["story_testimony"] = "ts_ma_card";
    });
    expect(stage(both)).toContain("正式披露");

    // 其他 NPC：不投影陈默的证词，动机用安全投影而非 goal 原文。
    const jin = closedStacksKnowledge(structuredClone(base), "npc_closed_jin")!;
    expect(jin.profile).toContain("想把手里的旧书出手");
    expect(jin.profile).not.toContain("别让学校查到来路");
    expect(JSON.stringify(jin.authoritative)).not.toContain("借你的卡");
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
