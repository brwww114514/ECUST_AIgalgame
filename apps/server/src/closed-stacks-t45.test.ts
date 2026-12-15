import { describe, expect, it } from "vitest";
import {
  T45_QUESTIONS,
  buildT45Context,
  decodeT45Answers,
  parseT45Goal,
  parseT45Prior,
  parseT45State,
  serializeT45State,
  transitionT45,
  type T45ContextInput,
  type T45HistoryTurn,
} from "../../../content/story/closed-stacks/closed-stacks-t45.js";
import type { T3Answer } from "../../../content/story/closed-stacks/closed-stacks-t3.js";

const hit = (): T3Answer => ({ choice: "hit", probabilities: { hit: 0.92, miss: 0.08 } });
const miss = (): T3Answer => ({ choice: "miss", probabilities: { hit: 0.08, miss: 0.92 } });
const low = (choice: "hit" | "miss"): T3Answer => ({ choice, probabilities: { hit: 0.55, miss: 0.45 } });
const tie = (): T3Answer => ({ choice: "hit", probabilities: { hit: 0.5, miss: 0.5 } });

function ctx(over: Partial<T45ContextInput> = {}): T45ContextInput {
  return {
    goal: "t4",
    playerLabel: "林晓（图书馆学生助理）",
    npc: { id: "npc_closed_bai", name: "老许（刑警）", address: "你" },
    locationLabel: "校医院",
    evidence: [{ id: "ev_door_lock", name: "闭架库门锁划痕", text: "锁孔里有新鲜黄铜划痕；周文英口袋里的钥匙是书柜钥匙，不是门钥匙。" }],
    delivered: [{ ref: "t3", text: "陈默承认借卡，17:25 进侧门拿复本。" }],
    history: [],
    prior: "",
    utterance: "锁孔里有新鲜黄铜划痕，她口袋里的钥匙是书柜钥匙，不是门钥匙；法医说她几秒就失去意识，不可能自己锁门。",
    ...over,
  };
}

const ans = (first: T3Answer, second: T3Answer, contradiction: T3Answer = miss()) => ({ first, second, contradiction });

describe("t4/t5 目标序列化", () => {
  it("只接受 t4/t5 与空/A/B；单串序列化可往返", () => {
    expect(parseT45Goal("t4")).toBe("t4");
    expect(parseT45Goal("t5")).toBe("t5");
    expect(() => parseT45Goal("t3")).toThrow("bad goal");
    expect(() => parseT45Prior("AB")).toThrow("bad prior");
    const state = { goal: "t4" as const, prior: "A" as const, nextGoal: "t5" as const };
    expect(serializeT45State(state)).toEqual({ goal: "t4", prior: "A", next_goal: "t5" });
    expect(parseT45State(serializeT45State(state))).toEqual(state);
    expect(parseT45State(serializeT45State({ goal: "t5", prior: "", nextGoal: "t6" }))).toEqual({ goal: "t5", prior: "", nextGoal: "t6" });
    expect(() => parseT45State({ goal: "t4", prior: "", next_goal: "done" })).toThrow("bad nextGoal");
    expect(() => parseT45State({ goal: "t4", prior: "", next_goal: "t5", extra: 1 })).toThrow("bad state keys");
    expect(() => parseT45State([])).toThrow("bad state");
    expect(() => serializeT45State({ goal: "t5", prior: "AB" as never, nextGoal: "t6" })).toThrow("bad prior");
  });
  it("complete 后交棒：t4→t5、t5→t6；partial 保留本题", () => {
    expect(transitionT45("t4", "", ans(hit(), hit()), { hitThreshold: 0.7 }).nextGoal).toBe("t5");
    expect(transitionT45("t5", "", ans(hit(), hit()), { hitThreshold: 0.7 }).nextGoal).toBe("t6");
    expect(transitionT45("t4", "", ans(hit(), miss()), { hitThreshold: 0.7 }).nextGoal).toBe("t4");
  });
});

describe("t4/t5 上下文投影", () => {
  it("别名只投影安全称呼，历史原文不改写", () => {
    const built = buildT45Context(ctx({
      aliases: { npc_closed_bai: "老许（刑警）", npc_closed_ma: "陈默", npc_closed_yan: "顾老师", bad: "x".repeat(41) },
      history: [{ speaker: "player", text: "他说他借了卡。", at: 1 }, { speaker: "npc", text: "他说的那件事，我不知道。", at: 1 }],
    }));
    expect(built.addresses).toEqual([
      { id: "npc_closed_bai", address: "老许（刑警）" },
      { id: "npc_closed_ma", address: "陈默" },
      { id: "npc_closed_yan", address: "顾老师" },
    ]);
    expect(built.history).toEqual([
      { speaker: "player", text: "他说他借了卡。" },
      { speaker: "npc", text: "他说的那件事，我不知道。" },
    ]);
    expect(built.addresses.map((entry) => entry.address)).toEqual(["老许（刑警）", "陈默", "顾老师"]);
  });
  it("模糊指代不清空上下文；模型未决时只澄清不推进", () => {
    const built = buildT45Context(ctx({
      history: [{ speaker: "player", text: "那张表呢？", at: 1 }, { speaker: "npc", text: "哪张？老许和顾老师都提过表。", at: 1 }],
      utterance: "他说的那个表呢？",
    }));
    expect(built.history.length).toBe(2);
    const tr = transitionT45("t4", "A", ans(low("hit"), low("hit")), { hitThreshold: 0.7 });
    expect(tr.result).toBe("clarify");
    expect(tr.points).toBe("A");
    expect(tr.nextGoal).toBe("t4");
  });
  it("多余/坏行按屏障丢弃，最近 N 轮截断", () => {
    const turns: T45HistoryTurn[] = [
      { speaker: "player", text: "第一轮", at: 1 },
      { speaker: "npc", text: "第二轮", at: 2 },
      { speaker: "player", text: "", at: 3 },
      { speaker: "npc", text: "第三轮同轮", at: 3 },
      { speaker: "player", text: "第四轮", at: 4 },
      { speaker: "npc", text: "x".repeat(200), at: 5 },
    ];
    const built = buildT45Context(ctx({ history: turns, utterance: "接着说。" }));
    expect(built.history.map((t) => t.text)).toEqual(["第四轮", "x".repeat(200)]);
    const onlyWindow = buildT45Context(ctx({ history: [{ speaker: "player", text: "旧", at: 1 }, { speaker: "npc", text: "中", at: 2 }, { speaker: "player", text: "近一", at: 3 }, { speaker: "npc", text: "近二", at: 4 }, { speaker: "player", text: "最新", at: 5 }], utterance: "嗯。" }));
    expect(onlyWindow.history.map((t) => t.text)).toEqual(["近一", "近二", "最新"]);
  });
});

describe("t4/t5 解码", () => {
  const good = { first: hit(), second: hit(), contradiction: miss() };
  it("接受严格三键并校验分布", () => {
    expect(decodeT45Answers(good)).toEqual({ ok: true, answers: good });
    const withMeta = { first: { ...hit(), type: "choice", confidence: 0.9 }, second: hit(), contradiction: miss() };
    expect(decodeT45Answers(withMeta).ok).toBe(true);
  });
  it("坏包一律 invalid_response，不当 miss", () => {
    const bad: unknown[] = [
      null, [], {}, { first: hit(), second: hit() }, { ...good, extra: 1 },
      { a: hit(), b: hit(), x: miss() },
      { first: { choice: "hit", probabilities: { hit: Number.NaN, miss: 0.2 } }, second: hit(), contradiction: miss() },
      { first: { choice: "hit", probabilities: { hit: Infinity, miss: 0.2 } }, second: hit(), contradiction: miss() },
      { first: { choice: "hit", probabilities: { hit: 1.2, miss: -0.2 } }, second: hit(), contradiction: miss() },
      { first: { choice: "hit", probabilities: { hit: 0.6, miss: 0.2 } }, second: hit(), contradiction: miss() },
      { first: { choice: "hit", probabilities: { hit: 0.4, miss: 0.6 } }, second: hit(), contradiction: miss() },
      { first: { choice: "maybe", probabilities: { hit: 0.6, miss: 0.4 } }, second: hit(), contradiction: miss() },
      { first: { type: "number", choice: "hit", probabilities: { hit: 0.6, miss: 0.4 } }, second: hit(), contradiction: miss() },
      { first: { choice: "hit", probabilities: { hit: 0.6, miss: 0.4 }, confidence: 1.5 }, second: hit(), contradiction: miss() },
      { first: { choice: "hit", probabilities: { hit: 0.6 } }, second: hit(), contradiction: miss() },
    ];
    for (const raw of bad) {
      const decoded = decodeT45Answers(raw);
      expect(decoded.ok).toBe(false);
      if (!decoded.ok) expect(decoded.code).toBe("invalid_response");
    }
  });
});

describe("t4/t5 转移与去重", () => {
  it("阈值边界：平局/低于阈值未决；命中与阈值相等算命中", () => {
    expect(transitionT45("t4", "", ans(tie(), miss()), { hitThreshold: 0.7 }).result).toBe("clarify");
    expect(transitionT45("t4", "", ans({ choice: "hit", probabilities: { hit: 0.7, miss: 0.3 } }, miss()), { hitThreshold: 0.7 }).result).toBe("partial");
    expect(transitionT45("t4", "", ans({ choice: "hit", probabilities: { hit: 0.69, miss: 0.31 } }, miss()), { hitThreshold: 0.7 }).result).toBe("clarify");
    expect(() => transitionT45("t4", "", ans(hit(), hit()), { hitThreshold: 0 })).toThrow("bad threshold");
    expect(() => transitionT45("t4", "", ans(hit(), hit()), { hitThreshold: Number.NaN })).toThrow("bad threshold");
  });
  it("重复提交同一句不重复推进；已有点再命中不升格", () => {
    const first = transitionT45("t4", "", ans(hit(), miss()), { hitThreshold: 0.7 });
    expect(first).toMatchObject({ result: "partial", points: "A", hitThisRound: "A" });
    const again = transitionT45("t4", "A", ans(hit(), miss()), { hitThreshold: 0.7 });
    expect(again).toMatchObject({ result: "unchanged", points: "A", hitThisRound: "" });
    const other = transitionT45("t4", "A", ans(miss(), miss()), { hitThreshold: 0.7 });
    expect(other).toMatchObject({ result: "unchanged", points: "A" });
    const cross = transitionT45("t4", "A", ans(miss(), hit()), { hitThreshold: 0.7 });
    expect(cross).toMatchObject({ result: "complete", nextGoal: "t5", points: "" });
  });
  it("冲突优先：即使两点都命中也不推进、不完成", () => {
    const tr = transitionT45("t4", "A", ans(hit(), hit(), hit()), { hitThreshold: 0.7 });
    expect(tr).toMatchObject({ result: "conflict", points: "A", nextGoal: "t4", hitThisRound: "" });
    const clarify = transitionT45("t4", "", ans(hit(), hit(), tie()), { hitThreshold: 0.7, contradictionThreshold: 0.5 });
    expect(clarify.result).toBe("clarify");
  });
});

describe("t4/t5 题面与旧键隔离", () => {
  it("题面键为 first/second/contradiction，不含 t3 的 a/b/x，也不含玩家样本", () => {
    for (const goal of ["t4", "t5"] as const) {
      const questions = T45_QUESTIONS[goal];
      expect(Object.keys(questions).sort()).toEqual(["contradiction", "first", "second"]);
      expect(questions.first.instructions.length).toBeGreaterThan(20);
      expect(JSON.stringify(questions)).not.toContain("林晓那张");
      expect(JSON.stringify(questions)).not.toMatch(/"a"\s*:/);
    }
  });
});
