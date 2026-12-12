import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { closedProfiles, closedProps, closedStacks, closedTasks } from "../../../content/modules/story/closed-stacks-data.ts";
import type { closedInvestigation } from "../../../content/modules/story/closed-stacks.ts";
import { createApp } from "./bootstrap.ts";
import { registerRoutes } from "./routes.ts";

type Investigation = ReturnType<typeof closedInvestigation>;
const headers = { origin: "https://galgame.test" };

async function setup(dataDir: string) {
  const app = Fastify();
  const deps = await createApp({
    port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "test", trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  });
  registerRoutes(app, deps);
  return app;
}

it.each([0, 1, 2, 3])("《闭架》经真实 HTTP 和 FileStore 完成十五步并恢复结局 %i", async (ending) => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-closed-stacks-"));
  let app = await setup(dataDir);
  try {
    const catalog = await app.inject({ url: "/api/v1/scenarios" });
    expect(catalog.json().openings.map((opening: { id: string }) => opening.id)).toEqual([closedStacks.scenarioId]);
    expect(catalog.json().npcs.map((npc: { id: string }) => npc.id)).toEqual(expect.arrayContaining(closedProfiles.map(({ id }) => id)));
    const opening = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers, payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    expect(opening.statusCode, opening.body).toBe(200);
    const { roomId, actorId } = opening.json<{ roomId: string; actorId: string }>();
    const path = `/api/v1/rooms/${roomId}`;
    const get = () => app.inject({ url: `${path}/story` });
    const post = (payload: object) => app.inject({ method: "POST", url: `${path}/story`, headers, payload });
    const move = async (locId: string) => {
      const travel = () => app.inject({ method: "POST", url: `${path}/map/travel`, headers, payload: { actorId, locId } });
      let result = await travel();
      if (result.json().code === "E_PRECONDITION") {
        const rest = await app.inject({ method: "POST", url: `${path}/map/tick`, headers, payload: { advance: true } });
        expect(rest.json().ok, rest.body).toBe(true);
        result = await travel();
      }
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().ok, result.body).toBe(true);
    };
    const t1 = closedTasks[0]!;
    const prop = closedProps.find((entry) => entry.taskIds.includes(t1.id))!;
    const first = await get();
    expect(first.json().investigation).toMatchObject({ step: t1.id, completed: 0, total: 15, journal: [] });
    expect(first.json().investigation.current).not.toHaveProperty("gateGroups");
    expect(first.json().investigation.current.props[0]).not.toHaveProperty("inspect");
    expect(first.json().investigation).not.toHaveProperty("choiceReplies");
    const inspected = await post({ step: t1.id, propId: prop.id });
    expect(inspected.json().facts).toHaveLength(1);
    expect(inspected.json().investigation.completed).toBe(0);
    const failed = await post({ step: t1.id, target: t1.doneOnTalk, text: "你好" });
    expect(failed.json().investigation.completed).toBe(0);
    expect(failed.json().facts).toHaveLength(1);
    const wrongTarget = await post({ step: t1.id, target: closedProfiles[1]!.id, text: t1.gateGroups.map(([word]) => word).join("，") });
    expect(wrongTarget.json().investigation.completed).toBe(0);

    let lastLoc = prop.locId;
    for (const [index, task] of closedTasks.entries()) {
      if (lastLoc !== task.doneAtLoc) await move(task.doneAtLoc);
      lastLoc = task.doneAtLoc;
      const text = task.choiceReplies?.[ending]?.match[0] ?? task.gateGroups.map(([word]) => word).join("，");
      const payload = { step: task.id, text, ...(task.doneOnTalk ? { target: task.doneOnTalk } : {}) };
      if (index === 0) {
        const responses = await Promise.all([post(payload), post(payload)]);
        expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
      } else {
        const res = await post(payload);
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().facts).toHaveLength(2);
      }
      const view = (await get()).json<{ investigation: Investigation }>().investigation;
      expect(view.completed).toBe(index + 1);
      expect(view.current?.title).toBe(closedTasks[index + 1]?.title);
      if (index === 4) {
        await app.close();
        app = await setup(dataDir);
        const resumed = (await get()).json<{ investigation: Investigation }>();
        expect(resumed.investigation).toEqual(view);
      }
    }
    await app.close();
    app = await setup(dataDir);
    const end = (await get()).json<{ investigation: Investigation; route: string }>();
    expect(end.route).toBe(String(ending + 1));
    expect(end.investigation).toMatchObject({ completed: 15, current: null });
    expect(end.investigation.journal).toHaveLength(16);
    expect((await post({ step: t1.id, text: "重复提交" })).statusCode).toBe(409);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
