/**
 * G3.1 真实链路字段验证：只用真实 createApp/registerRoutes/FileStore 走到 t3，
 * 从真实房间取食堂现场、可见刷卡记录与称呼，喂给 t3 纯函数并捕获一次替身请求。
 * 本段不接生产路由；t3 的旧核对分支与普通聊天行为不变。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import type { Entity } from "../../../packages/shared/src/contract/types.ts";
import { closedEvidence, closedProps, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { closedStacksKnowledge } from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
import { evidenceViews, heldEvidence } from "../../../content/story/closed-stacks/closed-stacks.ts";
import {
  T3_QUESTIONS, buildT3Context, decideT3Once, planT3, transitionT3, type T3ContextInput,
} from "../../../content/story/closed-stacks/closed-stacks-t3.ts";
import {
  boot, deliveriesTo, headers, move, say, type Fx,
} from "./closed-stacks-g1b.fixture.ts";

const prevScan = process.env.GALGAME_GOSSIP_SCAN_MS;
afterAll(() => {
  if (prevScan === undefined) delete process.env.GALGAME_GOSSIP_SCAN_MS;
  else process.env.GALGAME_GOSSIP_SCAN_MS = prevScan;
  vi.restoreAllMocks();
});

const MA = "npc_closed_ma";
const hit = { choice: "hit", probabilities: { hit: 0.9, miss: 0.1 } };
const miss = { choice: "miss", probabilities: { hit: 0.1, miss: 0.9 } };

async function inspect(f: Fx, step: string, propId: string): Promise<void> {
  const res = await f.app.inject({ method: "POST", url: `${f.path}/story/inspect`, headers, payload: { step, propId } });
  expect(res.statusCode, res.body).toBe(200);
}

async function verify(f: Fx, step: string, clientTurnId: string): Promise<void> {
  const task = closedTasks.find((entry) => entry.id === step)!;
  await move(f, task.doneAtLoc);
  const res = await f.app.inject({
    method: "POST", url: `${f.path}/story/verify`, headers,
    payload: { step, text: task.verify.claims.join("；"), ...(task.doneOnTalk ? { target: task.doneOnTalk } : {}), clientTurnId },
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().accepted, res.body).toBe(true);
}

async function advance(f: Fx, from: number, to: number): Promise<void> {
  f.deps.storyJudge = {
    decide: async () => ({ answers: { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 1 } } }),
  };
  for (const task of closedTasks.slice(from, to)) {
    for (const prop of closedProps.filter((entry) => entry.taskIds.includes(task.id))) {
      await move(f, prop.locId);
      await inspect(f, task.id, prop.id);
    }
    await verify(f, task.id, `t3-advance-${task.id}`);
  }
}

it("真实路由到 t3：食堂现场与可见记录能构造纯函数请求，普通聊天零 Jev", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-t3-route-"));
  const f = await boot(dataDir);
  try {
    await advance(f, 0, 2); // t1/t2 已核对，当前 t3
    const before = await f.deps.store.snapshot(f.roomId);
    const player = before.entities[f.actorId]!;
    expect(player.attrs["story_step"]).toBe("t3");
    expect(player.attrs["story_testimony"]).toBeUndefined();

    await move(f, "loc_canteen");
    const state = await f.deps.store.snapshot(f.roomId);
    expect(state.room.scene.locId).toBe("loc_canteen");
    expect(state.room.scene.presentIds).toContain(MA);

    // 旧档回归：即使显式证据列表为空，heldEvidence 仍按 t2 yield 返回刷卡记录。
    const legacy = { id: player.id, attrs: { story_step: "t3", story_evidence: "" } } as unknown as Entity;
    expect(heldEvidence(legacy).has("ev_card_record")).toBe(true);

    // 普通聊天：真实路由走一次；判分替身计数保持 0（聊天不调 Jev）。
    let judgeCalls = 0;
    const captured: Array<{ context: unknown; questions: unknown }> = [];
    f.deps.storyJudge = {
      decide: async (context: unknown, questions: unknown) => {
        judgeCalls += 1;
        captured.push({ context, questions });
        return { answers: { a: hit, b: miss, x: miss } };
      },
    };
    f.replies.set(MA, JSON.stringify({ kind: "speak", utterance: { content: "我在食堂。", mode: "addressed", target: "林晓（同寝室室友）" } }));
    const chat = await say(f, MA, "你下午去哪了？", "addressed", "t3-route-chat");
    expect(judgeCalls).toBe(0);
    // 老赵真实插话（公开广播，不需要他知道玩家真名）：不得混入陈默的消歧历史。
    f.replies.set("npc_closed_jin", JSON.stringify({ kind: "speak", utterance: { content: "我什么也没看见。", mode: "broadcast" } }));
    const jinChat = await say(f, "npc_closed_jin", "老赵，你刚才听说了什么？", "addressed", "t3-route-jin");
    expect(judgeCalls).toBe(0);

    // 兼容入口 /conversation/turns 也只走普通对话，不调用 Jev。
    f.replies.set(MA, JSON.stringify({ kind: "speak", utterance: { content: "在。", mode: "addressed", target: "林晓（同寝室室友）" } }));
    const alias = await f.app.inject({
      method: "POST", url: `${f.path}/conversation/turns`, headers,
      payload: { actorId: f.actorId, input: "兼容入口问一句。", clientTurnId: "t3-route-alias", targetNpcId: MA },
    });
    expect(alias.statusCode, alias.body).toBe(200);
    expect(judgeCalls).toBe(0);

    // 先证明老赵确实投递，再证明它不会进入陈默的直问历史。
    const jinDelivered = deliveriesTo(jinChat.events, f.actorId)
      .filter((delivery) => delivery.speaker === "npc_closed_jin" && String(delivery.content ?? "").includes("没看见"));
    expect(jinDelivered.length).toBeGreaterThan(0);
    // 同一回合按实际 turn 分组：陈默这一回合的玩家句与回复同属一轮。
    const pairs = [
      ...deliveriesTo(chat.events, f.actorId).map((delivery) => ({ delivery, at: 1 })),
      ...deliveriesTo(jinChat.events, f.actorId).map((delivery) => ({ delivery, at: 2 })),
    ];
    const history = pairs
      .filter(({ delivery }) => delivery.content)
      .filter(({ delivery }) =>
        (delivery.speaker === f.actorId && delivery.mode === "addressed" && delivery.target === MA) ||
        (delivery.speaker === MA && delivery.target === f.actorId),
      )
      .map(({ delivery, at }) => ({
        speaker: delivery.speaker === f.actorId ? "player" as const : "npc" as const,
        text: String(delivery.content),
        at,
      }));
    // 玩家自己的话不作为“已交付给玩家”的历史行；只保留陈默对本回合的回复，且属同一 turn。
    expect(history.length).toBe(1);
    expect(history[0]!.text).toBe("我在食堂。");
    expect(new Set(history.map((turn) => turn.at)).size).toBe(1);
    expect(history.some((turn) => turn.text.includes("没看见"))).toBe(false);
    expect(history.some((turn) => turn.text.includes("老赵"))).toBe(false);

    const knowledge = closedStacksKnowledge(state, MA)!;
    const playerLabel = knowledge.addresses?.[player.id] ?? player.name;
    const task = closedTasks.find((entry) => entry.id === "t3")!;
    const record = closedEvidence.get("ev_card_record")!;
    const deliveredCardFact = () => {
      const reveal = closedTasks[1]!.reveal;
      const sentence = reveal.split("。").map((part) => part.trim()).find((part) => part.includes("17:25 刷"));
      if (!sentence) throw new Error("t2 card sentence missing");
      return [{ ref: "t2", text: `${sentence}。` }];
    };
    const visible = evidenceViews(player).filter((entry) => entry.id === "ev_card_record");
    expect(visible).toHaveLength(1);
    expect(visible[0]!.text).toBe(record.text);

    const input: T3ContextInput = {
      playerLabel,
      npc: { id: MA, name: state.entities[MA]!.name, address: knowledge.addresses?.[MA] ?? state.entities[MA]!.name },
      locationLabel: task.location,
      evidence: visible.map((entry) => ({ id: entry.id, name: entry.name, text: entry.text })),
      delivered: deliveredCardFact(),
      history,
      prior: "",
      utterance: "你借我的卡进侧门做什么？",
    };
    const context = buildT3Context(input);
    expect(context.utterance).toBe(input.utterance);
    expect(context.evidence[0]!.text).toContain("17:25");
    expect(context.location).toContain("一食堂");
    expect(context.npc.address.length).toBeGreaterThan(0);
    expect(context.history.length).toBeGreaterThan(0);
    expect(context.history.length).toBeLessThanOrEqual(3);
    // 上下文不含标准答案、失败提示或未来证词。
    const joined = JSON.stringify(context);
    expect(joined).not.toContain("复本");
    expect(joined).not.toContain(task.failHint);
    expect(joined).not.toContain(task.gateReply);
    expect(joined).not.toContain(task.reveal);

    // 通过现有 judge 端口实调一次替身（复用离线调用函数），捕获实际 state/questions。
    // JSON 传输边界：上下文按普通对象序列化给判定端口，这与 Jeev 客户端实际发送形状一致。
    const called = await decideT3Once(f.deps.storyJudge!, context as unknown as Record<string, unknown>);
    expect(judgeCalls).toBe(1);
    expect(Object.keys(T3_QUESTIONS)).toEqual(["a", "b", "x"]);
    expect(JSON.stringify(captured[0]!.questions)).not.toContain(input.utterance);
    expect(called.ok).toBe(true);
    if (!called.ok) throw new Error(called.code);
    const transition = transitionT3("", called.answers, { hitThreshold: 0.6 });
    expect(transition).toEqual({ result: "partial", points: "A", hitThisRound: "A" });
    expect(planT3(transition)).toEqual({ stepDelta: 0, testimonyDelta: 0 });
    // 旧核对分支仍在：未核对前 t3 没有交付证词。
    const after = await f.deps.store.snapshot(f.roomId);
    expect(after.entities[MA]!.attrs["story_testimony"]).toBeUndefined();

    // 另起真实新房：t1 未检查所需道具就核对 → 缺证据前置 409，零调用。
    let preCalls = 0;
    f.deps.storyJudge = { decide: async () => { preCalls += 1; return { answers: { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 1 } } }; } };
    const second = await f.app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", scenarioId: "closed-stacks" },
    });
    const { roomId: room2, actorId: actor2 } = second.json<{ roomId: string; actorId: string }>();
    await f.app.inject({
      method: "POST", url: `/api/v1/rooms/${room2}/map/travel`, headers,
      payload: { actorId: actor2, locId: closedTasks[0]!.doneAtLoc },
    });
    const missing = await f.app.inject({
      method: "POST", url: `/api/v1/rooms/${room2}/story/verify`, headers,
      payload: { step: "t1", target: closedTasks[0]!.doneOnTalk, text: "两把钥匙", clientTurnId: "t3-missing" },
    });
    expect(missing.statusCode, missing.body).toBe(409);
    expect(preCalls).toBe(0);
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 60_000);
