/**
 * G3.2b-C2a：真实房 HTTP 聊天 → host/recent + EventLog → 只读桥接 → 真实
 * OpenRouterDecisionsClient（虚拟 key + fetch 拦截）。不接生产、零真实请求。
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  boot, setupT3, post, move, verify, prepare, apply, events, closeAndRemove,
  answers, hit, miss, none, supportHit, expectation, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { verifyCauseId, verifyReceiptProposal } from "./story-verify-receipt.ts";
import { transitionCandidate, decideCandidate, CANDIDATE_QUESTIONS } from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import {
  readT3BridgeHistory, buildT3BridgeCandidateRequest, type T3BridgeInput, type T3BridgeResult,
} from "./story-t3-bridge.ts";
import { readT3BridgeSource } from "./story-t3-bridge-source.ts";
import { OpenRouterDecisionsClient } from "./jev-client.ts";

const LOC = "loc_canteen";

function installModel(f: Fx, mode: "reply" | "silent" | "broadcast" | "private" | "other", content = "我下午只是去还书。"): void {
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const actor = String((req as { actorId?: unknown }).actorId ?? T3_TARGET_ID);
    // 只让陈默发声；旁听的老赵沉默，避免把“旁人自己插话”误当合法直问的副本。
    const silent = mode === "silent" || actor !== T3_TARGET_ID;
    const utterance = silent ? undefined : {
      mode: mode === "broadcast" ? "broadcast" : mode === "private" ? "whisper" : "addressed",
      speaker: actor,
      ...(mode === "reply" || mode === "private" ? { target: "林晓" } : {}),
      ...(mode === "other" ? { target: "npc_closed_jin" } : {}),
      content,
      ...(mode === "private" ? { action: "把声音压低" } : {}),
    };
    const raw = JSON.stringify({ kind: silent ? "silent" : "speak", ...(utterance ? { utterance } : {}) });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
}

async function chat(f: Fx, content: string, id: string,
  opts: { mode?: string; target?: string; action?: string } = {}): Promise<void> {
  const res = await post(f, `${f.path}/conversation`, {
    actorId: f.actorId,
    clientTurnId: id,
    utterance: {
      id: `utt_${id}`,
      mode: opts.mode ?? "addressed",
      target: opts.target ?? T3_TARGET_ID,
      content,
      ...(opts.action ? { action: opts.action } : {}),
    },
  });
  expect(res.statusCode, res.body).toBe(200);
}

async function bridge(f: Fx, utterance = "那你进去做什么？"): Promise<{ result: T3BridgeResult; input: T3BridgeInput }> {
  const source = await readT3BridgeSource(f.deps, {
    roomId: f.roomId, playerId: f.actorId, targetId: T3_TARGET_ID, locationId: LOC,
  });
  expect(source.ok, JSON.stringify(source)).toBe(true);
  if (!source.ok) throw new Error(source.code);
  const input: T3BridgeInput = { ...source.input, utterance };
  return { result: readT3BridgeHistory(input), input };
}

function textOf(result: T3BridgeResult): string[] {
  return result.history.map((line) => line.text);
}

describe("G3.2b-C2a 只读桥接（真实 HTTP → host/recent + EventLog）", () => {
  it("T20：真实聊天一问一答保留；earlier 永远空，当前原话只进 utterance；普通聊天 0 Jev", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c2a-t20-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      let judgeCalls = 0;
      const judge = f.deps.storyJudge!;
      f.deps.storyJudge = { ...judge, decide: async (...args) => { judgeCalls += 1; return judge.decide(...args); } };
      installModel(f, "broadcast");

      await chat(f, "你下午是不是用我的卡进了侧门？", "c2a-t20");
      expect(judgeCalls).toBe(0);
      const b = await bridge(f, "那你进去做什么？");
      expect(b.result.barrier, JSON.stringify(b.result)).toBeNull();
      expect(b.result.source).toBe("latest_round");
      expect(b.result.history).toHaveLength(2);
      expect(b.result.history[0]).toMatchObject({ speaker: "player", text: "你下午是不是用我的卡进了侧门？" });
      expect(b.result.history[1]).toMatchObject({ speaker: "npc", text: "我下午只是去还书。" });

      const req = buildT3BridgeCandidateRequest(b.result.history, {
        targetId: T3_TARGET_ID, locationId: LOC, utterance: "那你进去做什么？",
      });
      expect(req.state.latest!.lines.map((line) => line.text)).toEqual([
        "你下午是不是用我的卡进了侧门？", "我下午只是去还书。",
      ]);
      expect(req.state.earlier).toEqual([]);
      expect(req.state.utterance).toBe("那你进去做什么？");
      expect(req.state.latest!.lines.some((line) => line.text === req.state.utterance)).toBe(false);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("T24 换吃饭后 latest 变化、旧问卡不进 earlier；T21 反序 recent 不改变结果", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c2a-t24-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installModel(f, "broadcast");
      await chat(f, "你下午是不是用我的卡进了侧门？", "c2a-t24-q");
      const before = await bridge(f);
      expect(before.result.history[0]!.text).toBe("你下午是不是用我的卡进了侧门？");

      await chat(f, "先去吃饭吧。", "c2a-t24-food");
      const after = await bridge(f);
      expect(after.result.barrier, JSON.stringify(after.result)).toBeNull();
      expect(after.result.history[0]!.text).toBe("先去吃饭吧。");
      expect(after.result.history.some((line) => line.text === "你下午是不是用我的卡进了侧门？")).toBe(false);

      const req = buildT3BridgeCandidateRequest(after.result.history, {
        targetId: T3_TARGET_ID, locationId: LOC, utterance: "那你进去做什么？",
      });
      expect(req.state.earlier).toEqual([]);
      expect(req.state.latest!.lines[0]!.text).toBe("先去吃饭吧。");

      const session = after.input.session!;
      const reversed: T3BridgeInput = {
        ...after.input,
        session: {
          ...session,
          recent: [...session.recent].reverse().map((round) => ({
            ...round, deliveries: [...round.deliveries].reverse(),
          })),
        },
      };
      const reversedResult = readT3BridgeHistory(reversed);
      expect(reversedResult.barrier).toBeNull();
      expect(textOf(reversedResult)).toEqual(textOf(after.result));
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("重启后同一 recent/EventLog 仍能重建，不依赖进程内 Map", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c2a-restart-"));
    const f = await boot(dataDir);
    const roomId = f.roomId;
    const actorId = f.actorId;
    try {
      await setupT3(f);
      installModel(f, "broadcast");
      await chat(f, "你下午是不是用我的卡进了侧门？", "c2a-restart-q");
      const before = await bridge(f);
      expect(before.result.barrier).toBeNull();

      await f.close();
      const restarted = await boot(dataDir, { roomId, actorId });
      try {
        const after = await bridge(restarted);
        expect(after.result.barrier, JSON.stringify(after.result)).toBeNull();
        expect(textOf(after.result)).toEqual(textOf(before.result));
      } finally {
        await closeAndRemove(restarted, dataDir);
      }
    } catch (error) {
      await f.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true });
      throw error;
    }
  }, 90_000);

  it("旁听副本/广播回应/沉默可判；老赵、私聊、玩家广播不产生历史", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c2a-qual-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installModel(f, "broadcast");
      await chat(f, "你下午是不是用我的卡进了侧门？", "c2a-eavesdrop");
      const eavesdrop = await bridge(f);
      expect(eavesdrop.result.barrier).toBeNull();
      expect(eavesdrop.result.history).toHaveLength(2);
      expect(eavesdrop.result.history.some((line) => line.text.includes("老赵"))).toBe(false);

      installModel(f, "silent");
      await chat(f, "我只想听你说。", "c2a-silent");
      const silent = await bridge(f);
      expect(silent.result.barrier).toBeNull();
      expect(silent.result.history).toHaveLength(1);
      expect(silent.result.history[0]!.speaker).toBe("player");

      installModel(f, "broadcast");
      await chat(f, "那你再说一遍。", "c2a-broadcast-response");
      const broadcastResponse = await bridge(f);
      expect(broadcastResponse.result.barrier).toBeNull();
      expect(broadcastResponse.result.history).toHaveLength(2);

      installModel(f, "private");
      await chat(f, "别让他们听见。", "c2a-private-response");
      const privateResponse = await bridge(f);
      expect(privateResponse.result.history).toEqual([]);
      expect(privateResponse.result.barrier?.code).toBe("private");

      installModel(f, "other");
      await chat(f, "你只回老赵一句。", "c2a-other-response");
      const otherResponse = await bridge(f);
      expect(otherResponse.result.history).toEqual([]);
      expect(["other_target", "invalid_round"]).toContain(otherResponse.result.barrier?.code);

      await chat(f, "老赵，你看见陈默了吗？", "c2a-jin", { target: "npc_closed_jin" });
      const jin = await bridge(f);
      expect(jin.result.history).toEqual([]);
      expect(jin.result.barrier?.code).toBe("other_target");

      await chat(f, "你听见陈默刚才说什么了吗？", "c2a-private", { mode: "whisper", target: T3_TARGET_ID, action: "把声音压低" });
      const priv = await bridge(f);
      expect(priv.result.history).toEqual([]);
      expect(priv.result.barrier?.code).toBe("private");

      await chat(f, "大家听我说。", "c2a-player-broadcast", { mode: "broadcast", target: T3_TARGET_ID });
      const broadcast = await bridge(f);
      expect(broadcast.result.history).toEqual([]);
      expect(broadcast.result.barrier?.code).toBe("broadcast");
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 90_000);

  it("换场离开再返回后旧轮不捞回；返回后新轮可重新建立", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c2a-scene-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installModel(f, "broadcast");
      await chat(f, "你下午是不是用我的卡进了侧门？", "c2a-scene-q");
      const before = await bridge(f);
      expect(before.result.barrier).toBeNull();

      await move(f, "loc_library");
      await move(f, LOC);
      const back = await bridge(f);
      expect(back.result.history).toEqual([]);
      expect(back.result.barrier?.code).toBe("latest_scene");

      await chat(f, "我回来了，你刚才去哪了？", "c2a-scene-back");
      const fresh = await bridge(f);
      expect(fresh.result.barrier, JSON.stringify(fresh.result)).toBeNull();
      expect(fresh.result.history[0]!.text).toBe("我回来了，你刚才去哪了？");
      expect(fresh.result.history.some((line) => line.text.includes("你下午是不是"))).toBe(false);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 90_000);

  it("显式核对屏障：v1 拒绝、v2 partial；同 ID 重放不产生新动作；上界含最后一条", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "galgame-g32b-c2a-v1-"));
    const f1 = await boot(dirA);
    try {
      await setupT3(f1);
      installModel(f1, "broadcast");
      await chat(f1, "你下午是不是用我的卡进了侧门？", "c2a-v1-q");
      const exp = expectation(f1, "c2a-v1", { text: "陈默，你下午到底做什么去了？" });
      const seq = await (f1.deps.store as unknown as { load(roomId: string): Promise<number> }).load(f1.roomId);
      const v1 = verifyReceiptProposal(exp, { accepted: false, feedback: "rejected" });
      const applied = await f1.deps.arbiter.apply(f1.roomId, [v1.proposal], {
        v: 1, id: verifyCauseId(f1.roomId, seq, 1_800_000_000_000 + seq), roomId: f1.roomId,
        seq: seq + 1, ts: 1_800_000_000_000 + seq, actorId: f1.actorId, type: "story.verify",
        payload: { step: "t3", target: T3_TARGET_ID, clientTurnId: "c2a-v1" },
      }, { expectedSeq: seq });
      expect(applied.ok, JSON.stringify(applied)).toBe(true);
      const last = await events(f1);
      const latest = last.at(-1)!;
      const b = await bridge(f1);
      expect(b.result.history).toEqual([]);
      expect(b.result.barrier?.code).toBe("latest_verify");
      expect(b.result.barrier?.detail).toContain("v1_rejected");
      expect(latest.seq).toBe(b.input.currentSeq);
    } finally {
      await closeAndRemove(f1, dirA);
    }

    const dirB = await mkdtemp(join(tmpdir(), "galgame-g32b-c2a-v2-"));
    const f2 = await boot(dirB);
    try {
      await setupT3(f2);
      installModel(f2, "broadcast");
      await chat(f2, "你下午是不是用我的卡进了侧门？", "c2a-v2-q");
      const transition = transitionCandidate("", answers(hit, miss, none, supportHit));
      expect(transition.result).toBe("partial");
      const prepared = await prepare(f2, "", transition, "c2a-v2");
      expect((await apply(f2, prepared)).ok).toBe(true);
      const count = (await events(f2)).length;
      const first = await bridge(f2);
      expect(first.result.history).toEqual([]);
      expect(first.result.barrier?.code).toBe("latest_verify");
      expect(first.result.barrier?.detail).toContain("v2_partial");
      const second = await bridge(f2);
      expect(second.result.barrier).toEqual(first.result.barrier);
      expect((await events(f2)).length).toBe(count);
    } finally {
      await closeAndRemove(f2, dirB);
    }
  }, 90_000);

  it("坏/旧/陈旧快照 fail-closed（模拟路径）；上界不含最后一条记忆时清空", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c2a-bad-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installModel(f, "broadcast");
      await chat(f, "你下午是不是用我的卡进了侧门？", "c2a-bad-q");
      const good = await bridge(f);
      expect(good.result.barrier).toBeNull();
      const lastMemorySeq = Math.max(...good.input.events
        .filter((event) => event.type === "memory.written")
        .map((event) => event.seq));
      const atLast = readT3BridgeHistory({ ...good.input, currentSeq: lastMemorySeq });
      expect(atLast.barrier).toBeNull();
      const beforeLast = readT3BridgeHistory({ ...good.input, currentSeq: lastMemorySeq - 1 });
      expect(beforeLast.history).toEqual([]);
      expect(beforeLast.barrier).not.toBeNull();

      // 模拟旧快照：投递缺 memoryId，不能靠正文猜。
      const session = good.input.session!;
      const noMemory: T3BridgeInput = {
        ...good.input,
        session: {
          ...session,
          recent: session.recent.map((round) => ({
            ...round,
            deliveries: round.deliveries.map((delivery) => {
              const { memoryId: _drop, ...rest } = delivery;
              return rest;
            }),
          })),
        },
      };
      expect(readT3BridgeHistory(noMemory).barrier?.code).toBe("missing_memory");

      // 模拟陈旧/坏 EventLog：删掉最后一条对话记忆，现有 recent 无法自洽。
      const latestMemory = good.input.events.filter((event) => event.type === "memory.written").at(-1)!;
      const stale = readT3BridgeHistory({
        ...good.input,
        events: good.input.events.filter((event) => event.seq !== latestMemory.seq),
      });
      expect(stale.history).toEqual([]);
      expect(stale.barrier).not.toBeNull();

      // 同房唯一 memoryId，但 owner 不是说话人：不能把记忆正文当可见投递。
      const ownerBad = readT3BridgeHistory({
        ...good.input,
        events: good.input.events.map((event) => {
          if (event.seq !== latestMemory.seq) return event;
          const payload = event.payload as Record<string, unknown>;
          return { ...event, payload: { ...payload, ownerId: "npc_closed_jin" } };
        }),
      });
      expect(ownerBad.history).toEqual([]);
      expect(ownerBad.barrier?.code).toBe("missing_memory");

      // 同一 memoryId 但 cause 不是同一次真实对话：不能跨 cause 合轮。
      const playerDelivery = good.input.session!.recent.at(-1)!.deliveries.find((delivery) =>
        delivery.speaker === f.actorId && delivery.to === f.actorId && delivery.memoryId)!;
      const playerMemory = good.input.events.find((event) => {
        if (event.type !== "memory.written") return false;
        return (event.payload as Record<string, unknown>).memoryId === playerDelivery.memoryId;
      })!;
      const causeBad = readT3BridgeHistory({
        ...good.input,
        events: good.input.events.map((event) => event.seq === playerMemory.seq
          ? { ...event, causedBy: "evt_conv_other" }
          : event),
      });
      expect(causeBad.history).toEqual([]);
      expect(causeBad.barrier?.code).toBe("invalid_round");
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 90_000);

  it("兼容入口 /conversation/turns 与规范 /conversation 共用同一 recent 视图", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c2a-alias-"));
    const f = await boot(dataDir);
    try {
      await setupT3(f);
      installModel(f, "broadcast");
      const res = await post(f, `${f.path}/conversation/turns`, {
        actorId: f.actorId, input: "你下午是不是用我的卡进了侧门？", clientTurnId: "c2a-alias", targetNpcId: T3_TARGET_ID,
      });
      expect(res.statusCode, res.body).toBe(200);
      const b = await bridge(f);
      expect(b.result.barrier, JSON.stringify(b.result)).toBeNull();
      expect(b.result.history[0]!.text).toBe("你下午是不是用我的卡进了侧门？");
      expect(b.result.history).toHaveLength(2);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("同房锁被占用时只读适配器返回 E_TURN_BUSY，不读半截快照", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c2a-lock-"));
    const f = await boot(dataDir);
    try {
      const leave = f.deps.roomActivity!.tryAcquire(f.roomId);
      expect(leave).not.toBeNull();
      const busy = await readT3BridgeSource(f.deps, {
        roomId: f.roomId, playerId: f.actorId, targetId: T3_TARGET_ID, locationId: LOC,
      });
      expect(busy).toEqual({ ok: false, code: "E_TURN_BUSY" });
      leave!();
      const free = await readT3BridgeSource(f.deps, {
        roomId: f.roomId, playerId: f.actorId, targetId: T3_TARGET_ID, locationId: LOC,
      });
      expect(free.ok).toBe(true);
    } finally {
      await closeAndRemove(f, dataDir);
    }
  }, 60_000);

  it("真实 OpenRouterDecisionsClient 路径：虚拟 key + fetch 拦截，只验证序列化与边界，不把假回答当语义通过", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c2a-client-"));
    const keyDir = await mkdtemp(join(tmpdir(), "galgame-g32b-c2a-key-"));
    const f = await boot(dataDir);
    const savedKey = process.env.OPENROUTER_API_KEY;
    try {
      await setupT3(f);
      installModel(f, "broadcast");
      await chat(f, "你下午是不是用我的卡进了侧门？", "c2a-client-q");
      const b = await bridge(f, "那你进去做什么？");
      expect(b.result.barrier).toBeNull();
      const ctx = {
        speakerLabel: "林晓", targetLabel: "陈默", utterance: "那你进去做什么？",
        targetId: T3_TARGET_ID, locationId: LOC, history: b.result.history,
      };
      const req = buildT3BridgeCandidateRequest(b.result.history, {
        targetId: T3_TARGET_ID, locationId: LOC, utterance: "那你进去做什么？",
      });
      expect(req.state).toEqual({ ...req.state });

      delete process.env.OPENROUTER_API_KEY;
      const keyFile = join(keyDir, "api_key");
      await writeFile(keyFile, "sk-c2a-virtual-only\n");
      const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        calls.push({ url: String(url), body });
        return new Response(JSON.stringify({ answers: answers(hit, miss, none, supportHit), model: "fake" }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      const client = new OpenRouterDecisionsClient({ fetchImpl: fakeFetch, keyFile });
      const decided = await decideCandidate(client, ctx);
      expect(decided.ok, JSON.stringify(decided)).toBe(true);
      expect(calls).toHaveLength(1);
      const body = calls[0]!.body;
      expect(Object.keys(body).sort()).toEqual(["model", "questions", "state"]);
      const state = body.state as Record<string, unknown>;
      expect(Object.keys(state).sort()).toEqual(["cut", "earlier", "latest", "speaker", "target", "utterance"]);
      expect(state.latest).toEqual(req.state.latest);
      expect(state.earlier).toEqual([]);
      expect(state.speaker).toBe("林晓");
      expect(state.target).toBe("陈默");
      expect(state.utterance).toBe("那你进去做什么？");
      expect(Object.keys(body.questions as object).sort()).toEqual(["A", "B", "X", "support"]);
      expect(body.questions).toEqual(CANDIDATE_QUESTIONS);
      const wire = JSON.stringify(body);
      expect(wire).not.toContain("story_t3_points");
      expect(wire).not.toContain("story_verify_receipt");
      expect(wire).not.toContain("story.verify.v1");
      expect(wire).not.toContain("evt_conv_");
      expect(wire).not.toContain("barrier");
      expect(wire).not.toContain("feedback");
      expect(wire).not.toContain("prior");
      expect(wire).not.toContain("memoryId");
      expect(wire).not.toContain("npc_closed_jin");
      expect(wire).not.toContain("老赵");
      expect(wire.split("那你进去做什么？").length - 1).toBe(1);
    } finally {
      if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = savedKey;
      await rm(keyDir, { recursive: true, force: true });
      await closeAndRemove(f, dataDir);
    }
  }, 90_000);
});
