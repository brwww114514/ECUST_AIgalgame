/**
 * 《闭架》道具/结局 UI 离线验收样本。默认不写文件；设置 CLOSED_STACKS_UI_SAMPLE_EXPORT=1
 * 时把公开面板所需的脱敏 JSON 写到新建临时目录：
 *   CLOSED_STACKS_UI_SAMPLE_EXPORT=1 npx vitest run apps/server/src/closed-stacks-ui-samples.test.ts
 * 样本不含 roomId/actorId、凭据、事件日志、内部 attrs 或路径；结局房间用测试夹具经生产
 * Arbiter 置到 t15，POST/GET 仍走真实路由。
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { expect, it } from "vitest";
import { closedCase, closedProps, closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { createApp, type App } from "./bootstrap.ts";
import { registerRoutes } from "./routes.ts";

const headers = { origin: "https://galgame.test" };
const SAMPLE_EXPORT_ENV = "CLOSED_STACKS_UI_SAMPLE_EXPORT";

type PropView = { id: string; name: string; action: string; x: number; y: number; locId: string };
type EvidenceView = { id: string; name: string; text: string; source: string; showTo: string[] };
type EndingChoice = { id: string; label: string; confirm: string };
type InvestigationView = {
  step: string;
  completed: number;
  total: number;
  briefing: { identity: string; situation: string; objective: string };
  current: null | {
    title: string; detail: string; location: string; locId: string; clue: string;
    target?: string; props: PropView[];
  };
  evidence: EvidenceView[];
  verify: null | {
    ready: boolean; missing: Array<{ id: string; name: string }>;
    target?: string; atLocation?: boolean; targetPresent?: boolean;
  };
  endings: EndingChoice[];
  journal: string[];
};
type StoryGet = { ok: boolean; roomId: string; arcId: string; step: string; route: string; investigation: InvestigationView };
type InspectResponse = { ok: boolean; facts: string[]; investigation: InvestigationView };
type EndingResponse = {
  ok: boolean;
  ending?: { id: string; label: string; reply: string };
  investigation: InvestigationView;
};
type RoomOpen = { roomId: string; actorId: string };
type Setup = { app: FastifyInstance; deps: App };

async function setup(dataDir: string): Promise<Setup> {
  const app = Fastify();
  const deps = await createApp({
    port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "test", trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  });
  registerRoutes(app, deps);
  return { app, deps };
}

function pathOf(roomId: string): string {
  return `/api/v1/rooms/${roomId}`;
}

async function openRoom(app: FastifyInstance): Promise<RoomOpen> {
  const res = await app.inject({
    method: "POST", url: "/api/v1/rooms", headers,
    payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<RoomOpen>();
}

async function storyOf(app: FastifyInstance, roomId: string): Promise<StoryGet> {
  const res = await app.inject({ url: `${pathOf(roomId)}/story` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<StoryGet>();
}

async function moveTo(app: FastifyInstance, roomId: string, actorId: string, locId: string): Promise<void> {
  const res = await app.inject({
    method: "POST", url: `${pathOf(roomId)}/map/travel`, headers,
    payload: { actorId, locId },
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().ok, res.body).toBe(true);
}

/** 测试夹具：用生产 Arbiter 把房间快速置到 t15，不伪造 HTTP 响应。 */
async function seedEndingSelection(app: FastifyInstance, deps: App): Promise<RoomOpen & { story: StoryGet }> {
  const room = await openRoom(app);
  const last = closedTasks.at(-1)!;
  const store = deps.store as typeof deps.store & { load(roomId: string): Promise<number> };
  const seq = await store.load(room.roomId);
  const applied = await deps.arbiter.apply(room.roomId, [
    {
      op: "attr.set", args: { entityId: room.actorId, key: closedStacks.keys.step, value: last.id },
      by: "test", reason: "UI 样本夹具：置到结局选择",
    },
    {
      op: "attr.set", args: { entityId: room.actorId, key: "story_evidence", value: last.requires.join(",") },
      by: "test", reason: "UI 样本夹具：置入结局所需证据",
    },
  ], {
    v: 1, id: `evt_ui_seed_${room.roomId}`, roomId: room.roomId, seq: seq + 1, ts: Date.now(),
    actorId: "system", type: "room.bootstrap", payload: {},
  }, { expectedSeq: seq });
  expect(applied.ok, JSON.stringify(applied)).toBe(true);
  await moveTo(app, room.roomId, room.actorId, last.doneAtLoc);
  return { ...room, story: await storyOf(app, room.roomId) };
}

function cleanCurrent(current: InvestigationView["current"]): InvestigationView["current"] {
  if (!current) return null;
  return {
    title: current.title, detail: current.detail, location: current.location, locId: current.locId,
    clue: current.clue,
    ...(current.target !== undefined ? { target: current.target } : {}),
    props: current.props.map(({ id, name, action, x, y, locId }) => ({ id, name, action, x, y, locId })),
  };
}

function cleanVerify(verify: InvestigationView["verify"]): InvestigationView["verify"] {
  if (!verify) return null;
  return {
    ready: verify.ready,
    missing: verify.missing.map(({ id, name }) => ({ id, name })),
    ...(verify.target !== undefined ? { target: verify.target } : {}),
    ...(verify.atLocation !== undefined ? { atLocation: verify.atLocation } : {}),
    ...(verify.targetPresent !== undefined ? { targetPresent: verify.targetPresent } : {}),
  };
}

/** 只保留公开面板字段；不把 roomId/actorId/事件/内部 attrs 带进样本。 */
function cleanInvestigation(inv: InvestigationView) {
  return {
    step: inv.step, completed: inv.completed, total: inv.total,
    briefing: {
      identity: inv.briefing.identity,
      situation: inv.briefing.situation,
      objective: inv.briefing.objective,
    },
    current: cleanCurrent(inv.current),
    evidence: inv.evidence.map(({ id, name, text, source, showTo }) => ({ id, name, text, source, showTo })),
    verify: cleanVerify(inv.verify),
    endings: inv.endings.map(({ id, label, confirm }) => ({ id, label, confirm })),
    journal: [...inv.journal],
  };
}

function cleanStory(body: StoryGet) {
  return {
    ok: body.ok, arcId: body.arcId, step: body.step, route: body.route,
    investigation: cleanInvestigation(body.investigation),
  };
}

function cleanInspect(body: InspectResponse) {
  return { ok: body.ok, facts: [...body.facts], investigation: cleanInvestigation(body.investigation) };
}

function cleanEnding(body: EndingResponse) {
  return {
    ok: body.ok,
    ...(body.ending ? { ending: { id: body.ending.id, label: body.ending.label, reply: body.ending.reply } } : {}),
    investigation: cleanInvestigation(body.investigation),
  };
}

it("真实 HTTP 生成道具与四结局 UI 验收样本", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-closed-ui-samples-"));
  let runtime = await setup(dataDir);
  let judgeCalls = 0;
  const noJudge = { decide: async () => { judgeCalls += 1; throw new Error("UI 样本不应调用 Jev"); } };
  runtime.deps.storyJudge = noJudge;
  try {
    const { app, deps } = runtime;

    // ---- 道具：GET 出现 → POST 查看成功 → GET 回读证据。
    const room = await openRoom(app);
    const initial = await storyOf(app, room.roomId);
    const prop = initial.investigation.current?.props.find((entry) => entry.id === "lib_stretcher");
    expect(prop, "t1 应出现担架道具").toBeDefined();
    expect(prop).not.toHaveProperty("inspect");
    await moveTo(app, room.roomId, room.actorId, prop!.locId);
    const inspectedRes = await app.inject({
      method: "POST", url: `${pathOf(room.roomId)}/story/inspect`, headers,
      payload: { step: initial.investigation.step, propId: prop!.id },
    });
    expect(inspectedRes.statusCode, inspectedRes.body).toBe(200);
    const inspected = inspectedRes.json<InspectResponse>();
    expect(inspected.ok).toBe(true);
    const contentProp = closedProps.find((entry) => entry.id === prop!.id);
    expect(inspected.facts[0]).toBe(contentProp?.inspect);
    const evidenceForProp = closedCase.evidence.find((entry) =>
      entry.from.kind === "prop" && entry.from.propId === prop!.id);
    if (evidenceForProp) {
      expect(inspected.investigation.evidence.map((entry) => entry.id)).toContain(evidenceForProp.id);
    }
    const afterInspect = await storyOf(app, room.roomId);
    expect(afterInspect.investigation).toEqual(inspected.investigation);
    expect(afterInspect).not.toHaveProperty("facts");

    // ---- 结局：四个房间在真实 GET 进入选择点后，各 POST 一次。
    const endingRooms: Array<{
      ended: typeof closedCase.endings[number];
      roomId: string; actorId: string;
      selection: StoryGet; post: EndingResponse; afterPost: StoryGet; restart?: StoryGet;
      publicReply: string;
    }> = [];
    for (const ended of closedCase.endings) {
      const seeded = await seedEndingSelection(app, deps);
      expect(seeded.story.investigation.endings.map(({ id }) => id).sort())
        .toEqual(["broker", "keep", "police", "principal"]);
      const postRes = await app.inject({
        method: "POST", url: `${pathOf(seeded.roomId)}/story/ending`, headers,
        payload: { choice: ended.id, confirm: true, clientTurnId: `ui-sample-${ended.id}` },
      });
      expect(postRes.statusCode, postRes.body).toBe(200);
      const post = postRes.json<EndingResponse>();
      expect(post.ok).toBe(true);
      const postEnding = post.ending;
      expect(postEnding).toBeDefined();
      expect(postEnding!.id).toBe(ended.id);
      expect(postEnding!.label).toBeTypeOf("string");
      expect(postEnding!.reply).toBeTypeOf("string");
      const publicReply = postEnding!.reply;
      expect(post.investigation.step).toBe(`end_${ended.route}`);
      expect(post.investigation.completed).toBe(15);
      expect(post.investigation.current).toBeNull();
      expect(post.investigation.journal.at(-1)).toBe(publicReply);
      const afterPost = await storyOf(app, seeded.roomId);
      expect(afterPost.route).toBe(ended.route);
      expect(afterPost.step).toBe(`end_${ended.route}`);
      expect(afterPost).not.toHaveProperty("ending");
      endingRooms.push({
        ended, roomId: seeded.roomId, actorId: seeded.actorId,
        selection: seeded.story, post, afterPost, publicReply,
      });
    }
    expect(judgeCalls).toBe(0);

    // ---- 重启：同一 dataDir 重新 createApp/registerRoutes，GET 必须可恢复结局字段。
    await app.close();
    runtime = await setup(dataDir);
    runtime.deps.storyJudge = noJudge;
    for (const item of endingRooms) {
      const restarted = await storyOf(runtime.app, item.roomId);
      expect(restarted.step).toBe(`end_${item.ended.route}`);
      expect(restarted.route).toBe(item.ended.route);
      expect(restarted.investigation.completed).toBe(15);
      expect(restarted.investigation.current).toBeNull();
      expect(restarted.investigation.endings).toEqual([]);
      expect(restarted.investigation.journal.at(-1)).toBe(item.publicReply);
      item.restart = restarted;
    }
    expect(judgeCalls).toBe(0);

    const inspectionSample = {
      schemaVersion: 1,
      scenarioId: closedStacks.scenarioId,
      request: { step: initial.investigation.step, propId: prop!.id },
      getBefore: cleanStory(initial),
      post: cleanInspect(inspected),
      getAfter: cleanStory(afterInspect),
      postOnly: ["facts"],
    };
    const endingSample = {
      schemaVersion: 1,
      scenarioId: closedStacks.scenarioId,
      selection: cleanStory(endingRooms[0]!.selection),
      choices: Object.fromEntries(endingRooms.map((item) => [item.ended.id, {
        request: { choice: item.ended.id, confirm: true, clientTurnId: `ui-sample-${item.ended.id}` },
        post: cleanEnding(item.post),
        restartGet: cleanStory(item.restart!),
        postOnly: ["ending"],
      }])),
      postOnly: ["ending"],
    };

    const serialized = JSON.stringify({ inspectionSample, endingSample });
    for (const secret of [room.roomId, room.actorId, dataDir]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain("roomId");
    expect(serialized).not.toContain("actorId");
    expect(inspectionSample.postOnly).toEqual(["facts"]);
    expect(endingSample.postOnly).toEqual(["ending"]);

    if (process.env[SAMPLE_EXPORT_ENV] === "1") {
      const exportDir = await mkdtemp(join(tmpdir(), "closed-stacks-ui-samples-"));
      await writeFile(join(exportDir, "props-inspect.json"), `${JSON.stringify(inspectionSample, null, 2)}\n`, "utf8");
      await writeFile(join(exportDir, "endings.json"), `${JSON.stringify(endingSample, null, 2)}\n`, "utf8");
      console.log(`[closed-stacks-ui-samples] exported: ${exportDir}`);
    }
  } finally {
    await runtime.app.close().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);
