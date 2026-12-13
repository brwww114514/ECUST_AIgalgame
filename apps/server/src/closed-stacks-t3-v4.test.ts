/**
 * G3.1c v4 离线原型测试：语义抽取 + 本地集合合并。
 * 先红后绿；不接生产、零真实请求；反例只验证协议与转移语义，不宣称模型校准。
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  V4_QUESTIONS, buildV4Context, decodeV4Answers, optionState, transitionV4,
  type V4Answer, type V4ContextInput, type V4HistoryLine, type V4Point, type V4Prior, type V4QuestionKey,
} from "../../../content/story/closed-stacks/closed-stacks-t3-v4.ts";

const AB = 0.7, X = 0.5;
const hit = (choice: string, prob = 0.92): V4Answer => ({ choice, probabilities: { [choice]: prob, ...Object.fromEntries({ self: 0, linked: 0, none: 0, card: 0, entry: 0, both: 0, neither: 0, reverse: 0, deny: 0 }.constructor ? [] : []) } });

/** 生成严格分布：选中项 p，其余按剩余均分（两位小数，保证和=1）。 */
function answer(choice: string, p: number, options: string[]): V4Answer {
  const rest = Math.round(((1 - p) / (options.length - 1)) * 100) / 100;
  const probs: Record<string, number> = {};
  let left = 1;
  for (const o of options) if (o !== choice) { probs[o] = rest; left = Math.round((left - rest) * 100) / 100; }
  probs[choice] = Math.round(left * 100) / 100;
  return { choice, probabilities: probs };
}
const A = (c: string, p = 0.92) => answer(c, p, ["self", "linked", "none"]);
const B = (c: string, p = 0.92) => answer(c, p, ["self", "linked", "none"]);
const C = (c: string, p = 0.92) => answer(c, p, ["card", "entry", "both", "neither"]);
const Xa = (c: string, p = 0.92) => answer(c, p, ["reverse", "deny", "none"]);
const answers = (a: V4Answer, b: V4Answer, c: V4Answer, x: V4Answer) => ({ A: a, B: b, C: c, X: x });
const opts = { pointThreshold: AB, xThreshold: X };
const line = (round: number, speaker: "player" | "npc", text: string, loc = "loc_canteen", target = "npc_closed_ma"): V4HistoryLine => ({ round, speaker, text, targetId: target, locationId: loc });
const ctx = (over: Partial<V4ContextInput> = {}): V4ContextInput => ({
  speakerLabel: "林晓（图书馆学生助理）", targetLabel: "陈默（同寝室学生）", utterance: "你借我的卡了吧？",
  targetId: "npc_closed_ma", locationId: "loc_canteen",
  history: [line(1, "player", "你借我的卡了吧？")], ...over,
});

/** 独立真值表（规格，不引用实现）。 */
function spec(prior: V4Prior, a: string, b: string, c: string, x: string, hasHistory: boolean) {
  const st = (s: string) => s;
  if (st(x) === "reverse" || st(x) === "deny") return { result: "conflict", points: prior, hit: "" };
  if (st(x) === "undecided") return { result: "clarify", points: prior, hit: "" };
  let clarify = false;
  const support = (kind: string, point: V4Point): boolean => {
    if (kind === "self") return true;
    if (kind !== "linked") return false;
    if (!hasHistory) return false;
    if (c === "undecided") { clarify = true; return false; }
    if (point === "A") return c === "card" || c === "both";
    return c === "entry" || c === "both";
  };
  const got = new Set<string>(prior);
  if (support(a, "A")) got.add("A");
  if (support(b, "B")) got.add("B");
  if (clarify) return { result: "clarify", points: prior, hit: "" };
  const grew = got.size > (prior === "" ? 0 : 1);
  if (!grew) return { result: a === "undecided" || b === "undecided" ? "clarify" : "unchanged", points: prior, hit: "" };
  if (got.size === 2) return { result: "complete", points: "", hit: prior === "" ? "AB" : [...got].filter((p) => !prior.includes(p)).join("") };
  const point = got.has("A") ? "A" : "B";
  return { result: "partial", points: point, hit: [...got].filter((p) => !prior.includes(p)).join("") };
}

describe("v4 上下文投影", () => {
  it("不含 prior/progress/证据/目标/答案；同话语不同 prior 逐字相同", () => {
    const built = buildV4Context(ctx());
    expect(JSON.stringify(built)).not.toMatch(/prior|progress|evidence|goal|score|expected|label|verdict/i);
    expect(built.latest!.round).toBe(1);
    expect(built.latest!.lines).toEqual([{ speaker: "林晓（图书馆学生助理）", text: "你借我的卡了吧？" }]);
    const one = JSON.stringify(buildV4Context(ctx()));
    const two = JSON.stringify(buildV4Context(ctx({ prior: "A" } as never)));
    expect(two).toBe(one);
  });
  it("最近至多 3 轮、同轮分组、无效行屏障、最近一轮单列且不重复", () => {
    const built = buildV4Context(ctx({ history: [
      line(1, "player", "旧"), line(2, "player", "中"), line(3, "npc", "近一"), line(3, "player", "近一附"), line(4, "player", "最新"),
    ] }));
    expect(built.earlier.map((r) => r.round)).toEqual([2, 3]);
    expect(built.latest!.round).toBe(4);
    expect(built.latest!.lines).toEqual([{ speaker: "林晓（图书馆学生助理）", text: "最新" }]);
    const barrier = buildV4Context(ctx({ history: [line(1, "player", "旧"), line(2, "player", ""), line(2, "npc", "同轮"), line(3, "player", "新")] }));
    expect(barrier.latest?.lines.map((l) => l.text)).toEqual(["新"]);
    expect(barrier.earlier).toEqual([]);
    const dup = buildV4Context(ctx({ history: [line(1, "player", "同"), line(1, "player", "同"), line(2, "player", "新")] }));
    expect(dup.earlier.flatMap((r) => r.lines.map((l) => l.text))).toEqual(["同", "同"]);
    expect(dup.latest?.lines.map((l) => l.text)).toEqual(["新"]);
  });
  it("换对象/换场中断旧指代，不能把别人的历史改名续接", () => {
    const built = buildV4Context(ctx({ history: [line(1, "player", "你借我的卡", "loc_library"), line(2, "npc", "别的对象", "loc_canteen", "npc_closed_lin")] }));
    expect(built.latest).toBeNull();
    expect(built.earlier).toEqual([]);
  });
});

describe("v4 严格解码", () => {
  it("四题枚举完整、分布合法、最大项一致、容差按选项数", () => {
    const good = answers(A("self"), B("none"), C("both"), Xa("none"));
    expect(decodeV4Answers(good).ok).toBe(true);
    const tie = C("card"); tie.probabilities = { card: 0.5, entry: 0.5, both: 0, neither: 0 };
    expect(optionState(tie, ["card", "entry", "both", "neither"], 0.5)).toBe("undecided");
    expect(optionState(A("self", 0.69), ["self", "linked", "none"], 0.7)).toBe("undecided");
    expect(optionState(A("self", 0.7), ["self", "linked", "none"], 0.7)).toBe("self");
    const tieA = A("self"); tieA.probabilities = { self: 0.5, linked: 0.5, none: 0 };
    expect(optionState(tieA, ["self", "linked", "none"], 0.7)).toBe("undecided");
    const bad = [
      {}, { A: A("self"), B: B("none"), C: C("both") },
      answers(A("self"), B("none"), { choice: "both", probabilities: { card: 0.2, entry: 0.2, both: 0.2, neither: 0.4 } } as never, Xa("none")),
    ] as unknown[];
    for (const raw of bad) expect(decodeV4Answers(raw).ok).toBe(false);
    const nan = answers(A("self"), B("none"), C("both"), Xa("none")) as Record<string, V4Answer>;
    nan.C.probabilities = { card: Number.NaN, entry: 0.1, both: 0.6, neither: 0.3 };
    expect(decodeV4Answers(nan).ok).toBe(false);
  });
  it("题面为自然通用语义，不粘贴测试原句", () => {
    for (const key of ["A", "B", "C", "X"] as V4QuestionKey[]) {
      const text = JSON.stringify(V4_QUESTIONS[key]);
      expect(text).not.toContain("你借我的卡了吧");
      expect(text).not.toContain("T01");
    }
  });
});
function bothBad() { return { choice: "both", probabilities: { card: 0.2, entry: 0.2, both: 0.2, neither: 0.4 } }; }

describe("v4 转移真值表", () => {
  const priors: V4Prior[] = ["", "A", "B"];
  const ab = ["self", "linked", "none", "undecided"] as const;
  const cs = ["card", "entry", "both", "neither", "undecided"] as const;
  const xs = ["reverse", "deny", "none", "undecided"] as const;
  it("3×4×4×5×4=960 组合与独立真值一致（有历史）", () => {
    const get = (state: string, options: string[], th: number): V4Answer => state === "undecided" ? { choice: options[0]!, probabilities: Object.fromEntries(options.map((o, i) => [o, i === 0 ? 0.45 : Number(((0.55 / (options.length - 1))).toFixed(2))])) } : answer(state, 0.92, options);
    for (const prior of priors) for (const a of ab) for (const b of ab) for (const c of cs) for (const x of xs) {
      const ans = answers(get(a, ["self", "linked", "none"], AB), get(b, ["self", "linked", "none"], AB), get(c, ["card", "entry", "both", "neither"], AB), get(x, ["reverse", "deny", "none"], X));
      const real = transitionV4(prior, ans, opts, true);
      const exp = spec(prior, a, b, c, x, true);
      expect({ result: real.result, points: real.points, hit: real.hitThisRound }, `prior=${prior} a=${a} b=${b} c=${c} x=${x}`).toEqual(exp);
    }
  });
  it("无历史时 linked 即使 C 命中也不能加点；self 不依赖 C", () => {
    const tr = transitionV4("", answers(A("linked"), B("linked"), C("both"), Xa("none")), opts, false);
    expect(tr).toMatchObject({ result: "unchanged", points: "" });
    const self = transitionV4("", answers(A("self"), B("none"), C("neither"), Xa("none")), opts, false);
    expect(self).toMatchObject({ result: "partial", points: "A", hitThisRound: "A" });
  });
  it("C 不确定时澄清；C 明确不匹配不加点但 self 仍可加", () => {
    expect(transitionV4("", answers(A("linked"), B("none"), C("undecided"), Xa("none")), opts, true).result).toBe("clarify");
    expect(transitionV4("", answers(A("linked"), B("none"), C("neither"), Xa("none")), opts, true).result).toBe("unchanged");
    expect(transitionV4("", answers(A("linked"), B("self"), C("neither"), Xa("none")), opts, true)).toMatchObject({ result: "partial", points: "B" });
  });
  it("X reverse/deny 冲突优先，A 命中不能冲掉；未决不抹旧分", () => {
    expect(transitionV4("A", answers(A("self"), B("self"), C("both"), Xa("reverse")), opts, true)).toMatchObject({ result: "conflict", points: "A" });
    expect(transitionV4("A", answers(A("self"), B("self"), C("both"), Xa("undecided")), opts, true)).toMatchObject({ result: "clarify", points: "A" });
    expect(transitionV4("A", answers(A("self"), B("none"), C("both"), Xa("none")), opts, true)).toMatchObject({ result: "unchanged", points: "A" });
  });
  it("两种分轮顺序与首轮双问；重复点不重复计", () => {
    expect(transitionV4("", answers(A("self"), B("self"), C("neither"), Xa("none")), opts, true)).toMatchObject({ result: "complete", points: "" });
    const order1 = transitionV4("A", answers(A("none"), B("self"), C("neither"), Xa("none")), opts, true);
    const order2 = transitionV4("B", answers(A("self"), B("none"), C("neither"), Xa("none")), opts, true);
    expect(order1.result).toBe("complete");
    expect(order2.result).toBe("complete");
  });
});

describe("v4 成对覆盖", () => {
  it("同句有借卡前文/无前文/换话题/第三人插话/换场", () => {
    const sentence = "你借我的卡了吧？";
    const withCard = buildV4Context(ctx({ history: [line(1, "player", "你借我的卡了吧？")] }));
    const noPrior = buildV4Context(ctx({ history: [] }));
    const topic = buildV4Context(ctx({ history: [line(1, "player", "先去吃饭吧。")] }));
    const third = buildV4Context(ctx({ history: [line(1, "npc", "他说他借了卡。")] }));
    const moved = buildV4Context(ctx({ history: [line(1, "player", sentence, "loc_library")] }));
    expect(withCard.latest?.lines[0]?.text).toBe(sentence);
    expect(noPrior.latest).toBeNull();
    expect(topic.latest!.lines[0]!.text).toBe("先去吃饭吧。");
    expect(third.latest!.lines[0]!.text).toBe("他说他借了卡。");
    expect(moved.latest).toBeNull();
  });
  it("纯转述与主动核实、颠倒卡主、否定问法只改本句语义，不改上下文", () => {
    for (const text of ["陈默说他借了我的卡。", "你借了我的卡，对吧？", "我刷了你的卡，对吧？", "你没借我的卡，不是吗？"]) {
      const built = buildV4Context(ctx({ utterance: text, history: [line(1, "player", "你借了我的卡吧？")] }));
      expect(built.utterance).toBe(text);
      expect(built.latest?.lines[0]?.text).toBe("你借了我的卡吧？");
    }
  });
});

describe("v4 真实投递夹具", () => {
  it("上下文来自双方实际接收的投递，而非手写事件", async () => {
    const { boot, say, move, deliveriesTo, only, SILENT } = await import("./closed-stacks-g1b.fixture.ts");
    const dataDir = mkdtempSync(join(tmpdir(), "v4-"));
    const f = await boot(dataDir);
    try {
      f.replies.set("npc_closed_ma", SILENT);
      await move(f, "loc_canteen");
      const r1 = await say(f, "npc_closed_ma", "你借我的卡了吧？", "addressed", "v4-turn-1");
      const r2 = await say(f, "npc_closed_ma", "那你进侧门干嘛？", "addressed", "v4-turn-2");
      const lines: V4HistoryLine[] = [];
      for (const [i, round] of [r1, r2].entries()) {
        for (const d of deliveriesTo(round.events, f.actorId)) {
          lines.push({ round: i + 1, speaker: "player", text: d.content ?? d.action ?? "", targetId: "npc_closed_ma", locationId: "loc_canteen" });
        }
        expect(only(round.calls, "npc_closed_ma").prompt).toContain(i === 0 ? "你借我的卡了吧？" : "那你进侧门干嘛？");
      }
      expect(lines.length).toBe(2);
      const built = buildV4Context({ speakerLabel: "林晓", targetLabel: "陈默", utterance: "那你进侧门干嘛？", history: lines, targetId: "npc_closed_ma", locationId: "loc_canteen" });
      expect(built.latest?.lines.map((l) => l.text)).toEqual([lines[1]!.text]);
      expect(built.earlier.flatMap((r) => r.lines.map((l) => l.text))).toEqual([lines[0]!.text]);
      expect(lines.map((l) => l.text)).toEqual(["你借我的卡了吧？", "那你进侧门干嘛？"]);
    } finally { await f.app.close(); f.restore(); }
  });
});

afterAll(() => { /* 夹具已在测试内关闭 */ });
