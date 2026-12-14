/** C6-R1d：五例生产 HTTP 请求体回归；真实路由 + 真实 OpenRouterDecisionsClient 序列化，受控 fetch。 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  boot, setupT3, post, verify, answers, hit, miss, none, supportHit, supportMiss, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { VERIFY_RECEIPT_ATTR } from "./story-verify-receipt.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";
import { OpenRouterDecisionsClient } from "./jev-client.ts";
import { recentOf } from "../../../packages/engine/src/v2/conversation.step.ts";
import { readT3BridgeSource } from "./story-t3-bridge-source.ts";
import { readT3BridgeHistory } from "./story-t3-bridge.ts";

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
  const deliveries = recentOf(session!).at(-1)!.deliveries;
  const delivery = deliveries.find(d => d.speaker === JIN && d.to === f.actorId && typeof d.content === "string");
  expect(delivery).toBeTruthy();
  expect(body).toContain(expected?.text ?? JIN_TEXT);
  if (expected) {
    expect(delivery!.mode).toBe(expected.mode);
    expect(delivery!.target).toBe(expected.target);
    expect(delivery!.to).toBe(f.actorId);
    expect(delivery!.content).toBe(expected.text);
    expect(body).toContain(expected.text);
  }
  const ev = await f.deps.store.events(f.roomId, 0);
  const memory = (speaker: string) => {
    const id = deliveries.find(d => d.speaker === speaker)?.memoryId;
    expect(id).toBeTruthy();
    const event = ev.find(e => e.type === "memory.written" && (e.payload as { memoryId?: string }).memoryId === id);
    expect(event?.payload).toMatchObject({ ownerId: speaker, tags: expect.arrayContaining(["dialogue"]) });
    expect(event?.causedBy).toBeTruthy();
    return event!;
  };
  const player = memory(f.actorId);
  for (const speaker of [JIN, T3_TARGET_ID]) {
    const npc = memory(speaker);
    expect(npc.causedBy).toBe(player.causedBy);
    expect(npc.seq).toBeGreaterThan(player.seq);
  }
}

// 仅在真实提交的副本上交换两条 NPC 记忆的顺序，保留玩家句、身份和提交来源。
async function checkCommitOrder(f: Fx) {
  const source = await readT3BridgeSource(f.deps, {
    roomId: f.roomId, playerId: f.actorId, targetId: T3_TARGET_ID, locationId: "loc_canteen",
  });
  if (!source.ok) throw new Error(source.code);
  const input = source.input;
  const events = input.events;
  const replies = events.filter(e => {
    const data = e.payload as { ownerId?: string; tags?: string[] };
    return e.type === "memory.written" && data.tags?.includes("dialogue") && data.ownerId !== f.actorId;
  });
  expect(replies).toHaveLength(2);
  const first = replies[0]!, last = replies[1]!;
  const read = (copy: typeof events) => readT3BridgeHistory({ ...input, events: copy, utterance: short });
  const original = read(events);
  expect(original.history).toHaveLength(2);
  const swapped = events.map(e => e === first ? { ...last, seq: first.seq }
    : e === last ? { ...first, seq: last.seq } : e);
  expect(read(swapped)).toEqual(original);
  expect(read(events.map(e => e === last ? { ...e, causedBy: "evt_conv_other" } : e)).history).toEqual([]);
  const gap = events.map(e => e.seq >= last.seq ? { ...e, seq: e.seq + 1 } : e);
  const altered = { ...input, utterance: short, currentSeq: input.currentSeq + 1 };
  expect(readT3BridgeHistory({ ...altered, events: gap }).history).toEqual([]);
  if (!first.payload || typeof first.payload !== "object") throw new Error("Missing dialogue payload");
  const extra = { ...first, seq: last.seq, payload: { ...first.payload, memoryId: "untracked" } };
  expect(readT3BridgeHistory({ ...altered, events: [...gap, extra] }).history).toEqual([]);
}

const card = "是你刷了我的卡吗？";
const purpose = "你进侧门是去做什么？";
const short = "那你进去干嘛了？";
const both = "是你刷了我的卡吗？你进去干嘛了？";
const meal = "先去吃饭吧。";
const A = answers(hit, miss, none, supportHit);
const B = answers(miss, hit, none, supportHit);
const unsupported = answers(miss, hit, none, supportMiss);

interface Check {
  text: string;
  reply: typeof A;
  result: "complete" | "partial" | "unchanged";
  points: "" | "A" | "B";
  latest: string | null;
}

async function checkVerify(f: Fx, bodies: Body[], check: Check, id: string, replay = false) {
  const count = bodies.length;
  const before = (await f.deps.store.events(f.roomId, 0)).length;
  const res = await verify(f, { step: "t3", target: T3_TARGET_ID, text: check.text, clientTurnId: id });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json()).toMatchObject({ result: check.result, accepted: check.result === "complete" });
  const added = (await f.deps.store.events(f.roomId, 0)).slice(before);
  if (replay) {
    expect(res.json().replay).toBe(true);
    expect(bodies).toHaveLength(count);
    expect(added).toHaveLength(0);
    return;
  }
  expect(bodies).toHaveLength(count + 1);
  const state = bodies[count]!.state;
  expect(state.utterance).toBe(check.text);
  expect(state.earlier).toEqual([]);
  if (check.latest === null) expect(state.latest).toBeNull();
  else expect(state.latest?.lines).toEqual([
    { speaker: "林晓", text: check.latest },
    { speaker: "陈默", text: "我下午只是去还书。" },
  ]);
  for (const secret of [JIN, JIN_TEXT, JIN_ADDRESSED, VERIFY_RECEIPT_ATTR, T3_POINTS_ATTR, "memoryId"]) {
    expect(JSON.stringify(state)).not.toContain(secret);
  }
  const attrs = (await f.deps.store.snapshot(f.roomId)).entities[f.actorId]!.attrs;
  expect(attrs[T3_POINTS_ATTR] ?? "").toBe(check.points);
  const receipts = added.filter(e => e.type === "attr.changed" && (e.payload as { key?: string }).key === VERIFY_RECEIPT_ATTR);
  expect(receipts).toHaveLength(1);
  const raw = (receipts[0]!.payload as { to: string }).to;
  expect(raw).toBe(attrs[VERIFY_RECEIPT_ATTR]);
  expect(JSON.parse(raw)).toMatchObject({ v: 2, step: "t3", r: check.result });
}

const firstCard: Check = { text: card, reply: A, result: "partial", points: "A", latest: card };
const cases: { name: string; checks: Check[]; address?: string }[] = [
  { name: "T21", address: "那位学生（不知道名字）", checks: [
    { text: purpose, reply: B, result: "partial", points: "B", latest: purpose },
    { text: "是你刷的我的卡吧？", reply: A, result: "complete", points: "", latest: purpose },
  ] },
  { name: "T24", checks: [firstCard, { text: short, reply: unsupported, result: "unchanged", points: "A", latest: meal }] },
  { name: "NAT", address: "那个学生助理", checks: [
    { text: both, reply: answers(hit, hit, none, supportHit), result: "complete", points: "", latest: both },
  ] },
  { name: "PURE", checks: [
    { ...firstCard, latest: null },
    { text: short, reply: unsupported, result: "unchanged", points: "A", latest: null },
    { text: purpose, reply: B, result: "complete", points: "", latest: null },
  ] },
  { name: "T37", checks: [firstCard, { text: short, reply: B, result: "complete", points: "", latest: card }] },
];

describe("G3.2b-C6 生产 HTTP 请求与持久化", () => {
  it.each(cases)("$name", async ({ name, checks, address }) => {
    const dir = await mkdtemp(join(tmpdir(), "galgame-c6-wire-"));
    let f = await boot(dir);
    try {
      await setupT3(f);
      const bodies: Body[] = [];
      const queue = checks.map(c => c.reply);
      await writeFile(join(dir, "key"), "virtual-key\n");
      installClient(f, queue, bodies, dir);
      if (name !== "PURE") {
        installMulti(f, address ? JIN_ADDRESSED : JIN_TEXT, address);
        const turn = await chat(f, name + "-q", checks[0]!.text);
        await assertChat(f, turn, address ? {
          mode: "addressed", target: name === "T21" ? f.actorId : T3_TARGET_ID, text: JIN_ADDRESSED,
        } : undefined);
        if (name === "T21") await checkCommitOrder(f);
      }
      for (const [i, check] of checks.entries()) {
        const id = name + "-v" + i;
        if (name === "T24" && i === 1) await chat(f, "t24-food", meal);
        await checkVerify(f, bodies, check, id);
        if (name === "T37") {
          if (i === 0) {
            await f.close();
            f = await boot(dir, { roomId: f.roomId, actorId: f.actorId });
            installClient(f, queue, bodies, dir);
          }
          await checkVerify(f, bodies, check, id, true);
        }
      }
      expect(bodies).toHaveLength(checks.length);
      expect(queue).toHaveLength(0);
    } finally {
      await f.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
