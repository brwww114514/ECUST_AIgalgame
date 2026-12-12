import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { startEpisode } from "../../../content/modules/story/episode.ts";
import { episode, episodeCase } from "../../../content/modules/story/episode-data.ts";
import { buildNpcPrompt } from "../../../packages/engine/src/v2/npc-agent.ts";
import { loadConversationPolicy, loadModes } from "../../../packages/engine/src/v2/delivery.ts";
import { createApp } from "./bootstrap.ts";
import { episodeStoryView } from "./episode-story.ts";
import { registerRoutes } from "./routes.ts";

const origin = { origin: "https://galgame.test" };
const modes = await loadModes("content/v2/utterance-modes.json");
const policy = await loadConversationPolicy("content/v2/conversation-policy.json");
const config = (dataDir: string) => ({
  port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "test", trustUserHeader: true,
  llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
  audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
});
const roomSchema = z.object({ roomId: z.string(), actorId: z.string() });
const boardSchema = z.object({ ok: z.literal(true), applied: z.number(), board: z.string() });
const panelSchema = z.object({
  caseId: z.string(),
  questions: z.array(z.object({ id: z.string() })),
  evidence: z.array(z.object({ id: z.string() })),
  facts: z.array(z.object({ id: z.string() })),
  solved: z.array(z.string()),
});
const storySchema = z.object({ arcId: z.string(), step: z.string(), route: z.string() });

afterEach(() => vi.restoreAllMocks());

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "galgame-short-story-"));
  const app = Fastify();
  const deps = await createApp(config(directory));
  registerRoutes(app, deps);
  const close = async () => { await app.close(); await rm(directory, { recursive: true, force: true }); };
  return { app, deps, directory, close };
}

async function start(app: Awaited<ReturnType<typeof setup>>["app"], deps: Awaited<ReturnType<typeof setup>>["deps"]) {
  const response = await app.inject({
    method: "POST", url: "/api/v1/rooms", headers: origin, payload: { mode: "solo", scenarioId: episode.scenarioId },
  });
  expect(response.statusCode).toBe(200);
  const room = roomSchema.parse(response.json());
  // 模拟升级前已经开出的短篇房间，后续请求和恢复走现有存档链路。
  const seq = (await deps.store.events(room.roomId, 0, 1000)).at(-1)?.seq ?? 0;
  const seeded = await deps.arbiter!.apply(room.roomId, startEpisode(room.actorId), {
    v: 1, id: "evt_legacy_episode", roomId: room.roomId, seq: seq + 1,
    ts: Date.now(), actorId: room.actorId, type: "room.bootstrap", payload: {},
  }, { expectedSeq: seq });
  expect(seeded.ok).toBe(true);
  const request = async (path: string, payload?: object) => {
    const res = await app.inject({
      method: payload ? "POST" : "GET", headers: origin, url: `/api/v1/rooms/${room.roomId}/${path}`, payload,
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<unknown>();
  };
  return { ...room, request };
}

async function getBoard(request: Awaited<ReturnType<typeof start>>["request"], action: string, payload = {}) {
  const result = boardSchema.parse(await request(`deduction/${action}`, payload));
  return { ...result, panel: panelSchema.parse(JSON.parse(result.board)) };
}

describe("空白页短篇的真实 HTTP 链路", () => {
  it("只给当前 NPC 注入自己的保密事项和已见证档案", async () => {
    const { app, deps, close } = await setup();
    try {
      const room = await start(app, deps);
      const clue = episode.clues[0];
      const bai = "npc_bai";
      const role = episode.knowledge[bai];
      const restrictedKnown = role.knows.filter((item) => role.mustNotReveal.includes(item));
      expect(restrictedKnown).toHaveLength(1);

      const before = await deps.store.snapshot(room.roomId);
      expect(before.room.scene.presentIds).toContain(bai);
      const beforeView = episodeStoryView(before, bai);
      expect(beforeView).toBeDefined();
      expect(beforeView!.premise.slice(0, episode.primer.length)).toEqual(episode.primer);
      expect(beforeView!.profile).toBe(role.motive);
      expect(beforeView!.withheld).toEqual(role.mustNotReveal);
      expect(beforeView!.known).not.toContain(restrictedKnown[0]);
      expect(beforeView!.witnessed).toEqual([]);

      await getBoard(room.request, "board");
      const after = await deps.store.snapshot(room.roomId);
      for (const [npcId, profile] of Object.entries(episode.knowledge)) {
        const view = episodeStoryView(after, npcId);
        expect(view).toBeDefined();
        expect(view!.premise.slice(0, episode.primer.length)).toEqual(episode.primer);
        expect(view!.profile).toBe(profile.motive);
        expect(view!.known).toEqual(profile.knows.filter((item) => !profile.mustNotReveal.includes(item)));
        expect(view!.suspects).toEqual(profile.suspects);
        expect(view!.unknown).toEqual(profile.doesNotKnow);
        expect(view!.withheld).toEqual(profile.mustNotReveal);
        for (const item of profile.mustNotReveal) expect(view!.known).not.toContain(item);
        // 别的 NPC 的保密项不能出现在这个 NPC 的 known 里
        for (const [otherId, other] of Object.entries(episode.knowledge)) {
          if (otherId === npcId) continue;
          for (const secret of other.mustNotReveal) expect(view!.known).not.toContain(secret);
        }
        expect(view!.witnessed.includes(clue.text))
          .toBe(clue.witnesses.includes(npcId) && after.room.scene.presentIds.includes(npcId));
      }
    } finally {
      await close();
    }
  });

  it("旧开局没有短篇上下文，继续使用原有世界设定钩子", async () => {
    const { app, deps, close } = await setup();
    try {
      const res = await app.inject({
        method: "POST", url: "/api/v1/rooms", headers: origin, payload: { mode: "solo", scenarioId: "transfer" },
      });
      expect(res.statusCode).toBe(200);
      const { roomId } = roomSchema.parse(res.json());
      const state = await deps.store.snapshot(roomId);
      for (const id of Object.keys(episode.knowledge)) expect(episodeStoryView(state, id)).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("剧情是独立动态段：不与世界设定混在一起", async () => {
    const { app, deps, close } = await setup();
    try {
      const room = await start(app, deps);
      const state = await deps.store.snapshot(room.roomId);
      const story = episodeStoryView(state, "npc_bai");
      expect(story).toBeDefined();
      const prompt = buildNpcPrompt(
        {
          npcId: "npc_bai",
          npcName: "白晓通",
          state,
          deliveries: [],
          sceneText: "",
          memoryText: "",
          streak: 0,
          playerPresent: true,
          hardCapReached: false,
          listening: false,
          world: { authorNote: "保持克制", entries: ["全局设定 A"] },
          story: story!,
        },
        modes,
        policy,
      );
      expect(prompt).toContain("【作者注】保持克制");
      expect(prompt).toContain("【世界设定·关键词触发】");
      expect(prompt).toContain("- 全局设定 A");
      for (const title of ["基础", "你的人物背景", "你知道的", "你只怀疑的", "你不知道的", "你知道但不能主动说"]) {
        expect(prompt).toContain(`【剧情·${title}】`);
      }
      expect(prompt).toContain("被问到时也不要确认或转述");
      expect(prompt.indexOf("【剧情·基础】")).toBeGreaterThan(prompt.indexOf("- 全局设定 A"));
      const worldBlock = prompt.slice(prompt.indexOf("【世界设定·关键词触发】"), prompt.indexOf("【剧情·基础】"));
      expect(worldBlock).not.toContain(episode.primer[0]);
      // 当前 NPC 的保密项出现在自己的剧情段；其他 NPC 的保密项不出现
      expect(prompt).toContain(episode.knowledge["npc_bai"].mustNotReveal[0]);
      for (const [npcId, profile] of Object.entries(episode.knowledge)) {
        if (npcId === "npc_bai") continue;
        for (const secret of profile.mustNotReveal) expect(prompt).not.toContain(secret);
      }
    } finally {
      await close();
    }
  });

  it.each(episodeCase.decision.options)("从开场调查到 $id，写入真实 FileStore", async (ending) => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { app, deps, directory, close } = await setup();
    try {
      const catalog = await app.inject({ method: "GET", url: "/api/v1/scenarios", headers: origin });
      const openings = z.object({ openings: z.array(z.object({ id: z.string(), opening: z.array(z.string()) })) });
      expect(openings.parse(catalog.json()).openings.some(({ id }) => id === episode.scenarioId)).toBe(false);
      const room = await start(app, deps);
      const opening = storySchema.parse(await room.request("story"));
      expect(opening).toMatchObject({ arcId: episode.arcId, step: episode.bootStep, route: "" });

      const early = await getBoard(room.request, "accuse", { question: episodeCase.decision.id, answer: ending.id });
      expect(early.panel.solved).toEqual([]);
      expect(early.panel.questions.map(({ id }) => id)).not.toContain(episodeCase.decision.id);

      const initialPanel = await getBoard(room.request, "board");
      expect(initialPanel.panel.evidence.map(({ id }) => id)).toEqual([episode.clues[0].id]);
      expect((await getBoard(room.request, "board")).applied).toBe(0);
      for (const clue of episode.clues.slice(1)) {
        await room.request("map/travel", { locId: clue.place });
        const observed = await getBoard(room.request, "board");
        expect(observed.panel.evidence.map(({ id }) => id)).toContain(clue.id);
      }
      await room.request("map/travel", { locId: episode.decisionPlace });
      const linked = await getBoard(room.request, "link");
      expect(linked.panel.facts.map(({ id }) => id)).toEqual(episodeCase.proofs.map(({ id }) => id));

      for (const proof of episodeCase.proofs) {
        now += 4500;
        const solved = await getBoard(room.request, "accuse", { question: proof.id, answer: proof.answer });
        expect(solved.panel.solved).toContain(proof.id);
      }
      now += 4500;
      const decision = await getBoard(room.request, "accuse", { question: episodeCase.decision.id, answer: ending.id });
      expect(decision.panel.solved).toContain(episodeCase.decision.id);
      expect(decision.panel.facts.map(({ id }) => id)).toContain(ending.id);
      const expected = { arcId: episode.arcId, step: `end_${ending.id}`, route: ending.id };
      expect(storySchema.parse(await room.request("story"))).toEqual(expected);
      expect((await getBoard(room.request, "board")).applied).toBe(0);

      const restarted = await createApp(config(directory));
      expect((await restarted.store.snapshot(room.roomId)).entities[room.actorId].attrs[episode.keys.route]).toBe(ending.id);
    } finally {
      await close();
    }
  });
});
