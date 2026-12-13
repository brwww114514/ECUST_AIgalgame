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
