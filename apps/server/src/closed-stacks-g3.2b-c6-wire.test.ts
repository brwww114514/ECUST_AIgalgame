/** C6-R1d：五例生产 HTTP 请求体回归；真实路由 + 真实 OpenRouterDecisionsClient 序列化，受控 fetch。 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  boot, setupT3, post, verify, closeAndRemove, answers, hit, miss, none, supportHit, supportMiss, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { VERIFY_RECEIPT_ATTR } from "./story-verify-receipt.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";
import { OpenRouterDecisionsClient } from "./jev-client.ts";
import { recentOf } from "../../../packages/engine/src/v2/conversation.step.ts";

const JIN = "npc_closed_jin";
const JIN_TEXT = "我只看见他往侧门那边走，别的没瞧见。";
const JIN_ADDRESSED = "你问这个我可听见了，别把我扯进去。";

type Body = { state: { latest: { lines: Array<{ speaker: string; text: string }> } | null; earlier: unknown[]; utterance: string } };

function installMulti(f: Fx, jinText = JIN_TEXT, addressed?: string): void {
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    const utterance = actor === T3_TARGET_ID
      ? { mode: "addressed", target: "林晓", content: "我下午只是去还书。" }
      : actor === JIN
        ? (addressed ? { mode: "addressed", target: addressed, content: jinText } : { mode: "broadcast", content: jinText })
        : undefined;
    const raw = JSON.stringify(utterance ? { kind: "speak", utterance: { speaker: actor, ...utterance } } : { kind: "silent" });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
}

async function chat(f: Fx, id: string, content: string): Promise<string> {
  const res = await post(f, `${f.path}/conversation`, {
    actorId: f.actorId, clientTurnId: id,
    utterance: { id: `utt_${id}`, mode: "addressed", target: T3_TARGET_ID, content },
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.body;
}

function installClient(f: Fx, queue: unknown[], bodies: Body[], keyFile: string) {
  f.deps.storyJudge = new OpenRouterDecisionsClient({
    keyFile: join(keyFile, "key"),
    timeoutMs: 1000,
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Body);
      return new Response(JSON.stringify({ model: "virtual", answers: queue.shift() ?? answers(miss, miss, none, supportMiss), usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
}

async function assertChat(f: Fx, body: string, expected?: { mode: string; target: string; text: string }): Promise<void> {
  expect(body).toContain(JIN);
  const session = f.deps.conversation?.host.getByRoom(f.roomId);
  const delivery = recentOf(session!).at(-1)?.deliveries.find((d) => d.speaker === JIN && typeof d.content === "string");
  expect(delivery).toBeTruthy();
  if (expected) {
    expect(delivery!.mode).toBe(expected.mode);
    expect(delivery!.target).toBe(expected.target);
    expect(delivery!.to).toBe(f.actorId);
    expect(delivery!.content).toBe(expected.text);
    expect(body).toContain(expected.text);
  }
  const ev = await f.deps.store.events(f.roomId, 0);
  expect(ev.some((e) => e.type === "memory.written" && (e.payload as { ownerId?: string }).ownerId === JIN && (e.payload as { tags?: string[] }).tags?.includes("dialogue") === true)).toBe(true);
}

async function room<T>(fn: (f: Fx) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "galgame-c6-wire-"));
  const f = await boot(dir);
  (f as Fx & { dir?: string }).dir = dir;
  (f as Fx & { keyFile?: string }).keyFile = await mkdtemp(join(tmpdir(), "galgame-c6-key-"));
  await writeFile(join((f as Fx & { keyFile: string }).keyFile, "key"), "virtual-key\n");
  try { return await fn(f); } finally { await f.close().catch(() => {}); await rm(dir, { recursive: true, force: true }); await rm((f as Fx & { keyFile: string }).keyFile, { recursive: true, force: true }); }
}

describe("G3.2b-C6-R1d 生产 HTTP body 五例", () => {
  it.each([
    ["T21", async (f: Fx, bodies: Body[]) => {
      installMulti(f, JIN_ADDRESSED, "那位学生（不知道名字）");
      const q = await chat(f, "w-t21-q", "你进侧门是去做什么？"); await assertChat(f, q, { mode: "addressed", target: f.actorId, text: JIN_ADDRESSED });
      installClient(f, [answers(miss, hit, none, supportHit), answers(hit, miss, none, supportHit)], bodies, (f as Fx & { keyFile: string }).keyFile);
      const p = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "你进侧门是去做什么？", clientTurnId: "w-t21-p" });
      if (p.json().result !== "partial") throw new Error(`T21 partial: ${p.body}`);
      const c = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "是你刷的我的卡吧？", clientTurnId: "w-t21-c" });
      if (c.json().result !== "complete") throw new Error(`T21 complete: ${c.body}`);
      if (bodies[1]!.state.latest?.lines[0]?.text !== "你进侧门是去做什么？") throw new Error("T21 latest lost");
    }],
    ["T24", async (f: Fx, bodies: Body[]) => {
      const q = await chat(f, "w-t24-q", "是你刷了我的卡吗？"); await assertChat(f, q);
      installClient(f, [answers(hit, miss, none, supportHit), answers(miss, hit, none, supportMiss)], bodies, (f as Fx & { keyFile: string }).keyFile);
      const p = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "是你刷了我的卡吗？", clientTurnId: "w-t24-p" });
      if (p.json().result !== "partial") throw new Error(`T24 partial: ${p.body}`);
      await chat(f, "w-t24-food", "先去吃饭吧。");
      const c = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "那你进去干嘛了？", clientTurnId: "w-t24-c" });
      if (c.json().result !== "unchanged") throw new Error(`T24 unchanged: ${c.body}`);
      if (bodies[1]!.state.latest?.lines[0]?.text !== "先去吃饭吧。") throw new Error("T24 latest not meal");
    }],
    ["NAT", async (f: Fx, bodies: Body[]) => {
      installMulti(f, JIN_ADDRESSED, "那个学生助理");
      const q = await chat(f, "w-nat", "是你刷了我的卡吗？你进去干嘛了？"); await assertChat(f, q, { mode: "addressed", target: T3_TARGET_ID, text: JIN_ADDRESSED });
      installClient(f, [answers(hit, hit, none, supportHit)], bodies, (f as Fx & { keyFile: string }).keyFile);
      const c = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "是你刷了我的卡吗？你进去干嘛了？", clientTurnId: "w-nat-c" });
      if (c.json().result !== "complete") throw new Error(`NAT complete: ${c.body}`);
      if (bodies[0]!.state.utterance !== "是你刷了我的卡吗？你进去干嘛了？") throw new Error("NAT utterance");
    }],
    ["PURE", async (f: Fx, bodies: Body[]) => {
      installClient(f, [answers(hit, miss, none, supportHit), answers(miss, hit, none, supportHit)], bodies, (f as Fx & { keyFile: string }).keyFile);
      const p = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "是你刷了我的卡吗？", clientTurnId: "w-pure-p" });
      if (p.json().result !== "partial") throw new Error(`PURE partial: ${p.body}`);
      const c = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "那你进去干嘛了？", clientTurnId: "w-pure-c" });
      if (c.json().result !== "complete") throw new Error(`PURE complete: ${c.body}`);
      if (bodies[1]!.state.latest !== null) throw new Error("PURE latest not null");
    }],
    ["T37", async (f: Fx, bodies: Body[]) => {
      const q = await chat(f, "w-t37-q", "是你刷了我的卡吗？"); await assertChat(f, q);
      installClient(f, [answers(hit, miss, none, supportHit)], bodies, (f as Fx & { keyFile: string }).keyFile);
      const p = await verify(f, { step: "t3", target: T3_TARGET_ID, text: "是你刷了我的卡吗？", clientTurnId: "w-t37-p" });
      if (p.json().result !== "partial") throw new Error(`T37 partial: ${p.body}`);
      const dir = (f as Fx & { dir: string }).dir;
      await f.close();
      const f2 = await boot(dir, { roomId: f.roomId, actorId: f.actorId });
      (f2 as Fx & { keyFile?: string }).keyFile = (f as Fx & { keyFile: string }).keyFile;
      try {
        const before = (await f2.deps.store.events(f2.roomId, 0)).length;
        const replay = await verify(f2, { step: "t3", target: T3_TARGET_ID, text: "是你刷了我的卡吗？", clientTurnId: "w-t37-p" });
        expect((await f2.deps.store.events(f2.roomId, 0)).length).toBe(before);
        if (replay.json().replay !== true) throw new Error("T37 replay not typed");
        installClient(f2, [answers(miss, hit, none, supportHit)], bodies, (f as Fx & { keyFile: string }).keyFile);
        const c = await verify(f2, { step: "t3", target: T3_TARGET_ID, text: "那你进去干嘛了？", clientTurnId: "w-t37-c" });
        if (c.json().result !== "complete") throw new Error(`T37 complete: ${c.body}`);
        if (bodies.at(-1)!.state.latest?.lines[0]?.text !== "是你刷了我的卡吗？") throw new Error("T37 latest not restored");
      } finally { await f2.close().catch(() => {}); }
    }],
  ])("%s", async (_name, run) => {
    await room(async (f) => {
      await setupT3(f);
      installMulti(f);
      const bodies: Body[] = [];
      await run(f, bodies);
      const storeEvents = await f.deps.store.events(f.roomId, 0);
      expect(storeEvents.some((e) => e.type === "attr.changed" && (e.payload as { key?: string }).key === VERIFY_RECEIPT_ATTR)).toBe(true);
      for (const body of bodies) {
        expect(body.state.earlier ?? []).toEqual([]);
        expect(JSON.stringify(body.state)).not.toContain("我只看见他往侧门");
      }
    });
  });
});
