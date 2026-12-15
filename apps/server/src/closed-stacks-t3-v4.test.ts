/**
 * G3.1c-R1 v4 离线原型测试：连续后缀截断 + 逐点收下确定部分。
 * 不接生产、零真实请求；反例只验证协议与转移语义，不宣称模型校准。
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
const SPEAKER = "林晓";
const TARGET = "陈默";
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
  speakerLabel: SPEAKER, targetLabel: TARGET, utterance: "你借我的卡了吧？",
  targetId: "npc_closed_ma", locationId: "loc_canteen",
  history: [line(1, "player", "你借我的卡了吧？")], ...over,
});

/** 独立真值表：self 必得；linked 需紧邻玩家历史且 C 匹配；C 未决只在无增长时澄清。 */
function spec(prior: V4Prior, a: string, b: string, c: string, x: string, hasPlayerHistory: boolean) {
  if (x === "reverse" || x === "deny") return { result: "conflict", points: prior, hit: "" };
  if (x === "undecided") return { result: "clarify", points: prior, hit: "" };
  const got = new Set<string>(prior);
  let undecided = false;
  const support = (state: string, point: V4Point): boolean => {
    if (state === "self") return true;
    if (state !== "linked") return false;
    if (!hasPlayerHistory) return false;
    if (c === "undecided") { undecided = true; return false; }
    return point === "A" ? c === "card" || c === "both" : c === "entry" || c === "both";
  };
  if (support(a, "A")) got.add("A");
  if (support(b, "B")) got.add("B");
  const grew = got.size > (prior === "" ? 0 : 1);
  if (!grew) return { result: undecided || a === "undecided" || b === "undecided" ? "clarify" : "unchanged", points: prior, hit: "" };
  if (got.size === 2) return { result: "complete", points: "", hit: [...got].filter((p) => !prior.includes(p)).sort().join("") };
  return { result: "partial", points: got.has("A") ? "A" : "B", hit: [...got].filter((p) => !prior.includes(p)).sort().join("") };
}

describe("v4-R1 连续后缀与截断", () => {
  it("中断后返回：只保留最后一个连续段，并带明确 cut", () => {
    const built = buildV4Context(ctx({ history: [
      line(1, "player", "你借我的卡了吧？"),
      line(2, "player", "老赵，你看见了吗？", "loc_canteen", "npc_closed_jin"),
      line(3, "player", "那你进侧门干嘛？"),
    ] }));
    expect(built.latest!.round).toBe(3);
    expect(built.earlier).toEqual([]);
    expect(built.cut).toEqual({ afterRound: 2, reason: "target" });
  });
  it("换人后返回、离开重返、轮次缺口都截断并给 cut", () => {
    const other = buildV4Context(ctx({ history: [line(1, "player", "旧", "loc_canteen", "npc_closed_jin"), line(2, "player", "新")] }));
    expect(other.latest!.round).toBe(2);
    expect(other.cut).toEqual({ afterRound: 1, reason: "target" });
    const move = buildV4Context(ctx({ history: [line(1, "player", "旧", "loc_library"), line(2, "player", "回")] }));
    expect(move.cut).toEqual({ afterRound: 1, reason: "location" });
    const gap = buildV4Context(ctx({ history: [line(1, "player", "旧"), line(3, "player", "新")] }));
    expect(gap.latest!.round).toBe(3);
    expect(gap.cut).toEqual({ afterRound: 2, reason: "gap" });
  });
  it("同轮合法直问 + 旁听副本只过滤，不切断", () => {
    const built = buildV4Context(ctx({ history: [
      line(1, "player", "你借我的卡了吧？"),
      line(1, "player", "老赵你也听听。", "loc_canteen", "npc_closed_jin"),
    ] }));
    expect(built.latest!.lines).toEqual([{ speaker: SPEAKER, text: "你借我的卡了吧？" }]);
    expect(built.cut).toBeNull();
  });
  it("调用方已裁剪时必须显式 cut：有缺口/早于 cut 的行拒绝，不猜", () => {
    expect(() => buildV4Context(ctx({ history: [line(2, "player", "a"), line(4, "player", "b")], cut: { afterRound: 1, reason: "gap" } }))).toThrow("gap");
    expect(() => buildV4Context(ctx({ history: [line(1, "player", "a")], cut: { afterRound: 1, reason: "target" } }))).toThrow("before");
    const ok = buildV4Context(ctx({ history: [line(3, "player", "新"), line(4, "npc", "新二")], cut: { afterRound: 2, reason: "gap" } }));
    expect(ok.cut).toEqual({ afterRound: 2, reason: "gap" });
  });
  it("超长/坏行截断；最近一轮单列；原话在最后且只一次", () => {
    const built = buildV4Context(ctx({ history: [line(1, "player", "旧"), line(2, "player", ""), line(2, "npc", "同轮"), line(3, "player", "x".repeat(401)), line(4, "player", "最新")] }));
    expect(built.latest!.round).toBe(4);
    expect(built.earlier).toEqual([]);
    const keys = Object.keys(built);
    expect(keys[keys.length - 1]).toBe("utterance");
    expect(JSON.stringify(built).split("你借我的卡了吧？").length - 1).toBe(1);
  });
  it("NPC 单方自述不能独立成为 linked 依据", () => {
    const npcOnly = buildV4Context(ctx({ history: [line(1, "npc", "我借了卡。")] }));
    expect(npcOnly.latest!.lines[0]!.speaker).toBe(TARGET);
    const tr = transitionV4("", answers(A("linked"), B("none"), C("card"), Xa("none")), opts, false);
    expect(tr.result).toBe("unchanged");
  });
});

describe("v4-R1 严格解码", () => {
  it("四题枚举、分布、最大项与容差", () => {
    expect(decodeV4Answers(answers(A("self"), B("none"), C("both"), Xa("none"))).ok).toBe(true);
    const tie = C("card"); tie.probabilities = { card: 0.5, entry: 0.5, both: 0, neither: 0 };
    expect(optionState(tie, ["card", "entry", "both", "neither"], 0.5)).toBe("undecided");
    expect(optionState(A("self", 0.69), ["self", "linked", "none"], 0.7)).toBe("undecided");
    expect(optionState(A("self", 0.7), ["self", "linked", "none"], 0.7)).toBe("self");
    const bad = [
      {}, { A: A("self"), B: B("none"), C: C("both") },
      answers(A("self"), B("none"), { choice: "both", probabilities: { card: 0.2, entry: 0.2, both: 0.2, neither: 0.4 } } as never, Xa("none")),
    ] as unknown[];
    for (const raw of bad) expect(decodeV4Answers(raw).ok).toBe(false);
    const nan = answers(A("self"), B("none"), C("both"), Xa("none")) as Record<string, V4Answer>;
    nan.C.probabilities = { card: Number.NaN, entry: 0.1, both: 0.6, neither: 0.3 };
    expect(decodeV4Answers(nan).ok).toBe(false);
  });
  it("题面自然通用，不粘贴测试原句", () => {
    for (const key of ["A", "B", "C", "X"] as V4QuestionKey[]) {
      const text = JSON.stringify(V4_QUESTIONS[key]);
      expect(text).not.toContain("你借我的卡了吧");
      expect(text).not.toContain("T01");
    }
  });
});

describe("v4-R1 转移真值表", () => {
  const priors: V4Prior[] = ["", "A", "B"];
  const ab = ["self", "linked", "none", "undecided"] as const;
  const cs = ["card", "entry", "both", "neither", "undecided"] as const;
  const xs = ["reverse", "deny", "none", "undecided"] as const;
  it("3×4×4×5×4=960 组合与独立真值一致（有玩家历史）", () => {
    const get = (state: string, options: string[], th: number): V4Answer => state === "undecided" ? { choice: options[0]!, probabilities: Object.fromEntries(options.map((o, i) => [o, i === 0 ? 0.45 : Number((0.55 / (options.length - 1)).toFixed(2))])) } : answer(state, 0.92, options);
    for (const prior of priors) for (const a of ab) for (const b of ab) for (const c of cs) for (const x of xs) {
      const ans = answers(get(a, ["self", "linked", "none"], AB), get(b, ["self", "linked", "none"], AB), get(c, ["card", "entry", "both", "neither"], AB), get(x, ["reverse", "deny", "none"], X));
      const real = transitionV4(prior, ans, opts, true);
      const exp = spec(prior, a, b, c, x, true);
      expect({ result: real.result, points: real.points, hit: real.hitThisRound }, `prior=${prior} a=${a} b=${b} c=${c} x=${x}`).toEqual(exp);
    }
  });
  it("逐点收下：A self + B linked + C 未决不再抹掉 A；无增长才澄清", () => {
    const tr = transitionV4("", answers(A("self"), B("linked"), C("undecided"), Xa("none")), opts, true);
    expect(tr).toMatchObject({ result: "partial", points: "A", hitThisRound: "A" });
    const none = transitionV4("", answers(A("none"), B("linked"), C("undecided"), Xa("none")), opts, true);
    expect(none.result).toBe("clarify");
  });
  it("prior 两侧对称：B + A self 完成，A + B self 完成；X 全局优先", () => {
    expect(transitionV4("B", answers(A("self"), B("none"), C("neither"), Xa("none")), opts, true)).toMatchObject({ result: "complete", points: "" });
    expect(transitionV4("A", answers(A("none"), B("self"), C("neither"), Xa("none")), opts, true)).toMatchObject({ result: "complete", points: "" });
    expect(transitionV4("B", answers(A("self"), B("self"), C("both"), Xa("deny")), opts, true)).toMatchObject({ result: "conflict", points: "B" });
    const ct = transitionV4("A", answers(A("self"), B("self"), C("both"), Xa("undecided")), opts, true);
    expect(ct).toMatchObject({ result: "clarify", points: "A" });
  });
  it("N 无增长不推进/不抹旧分；重复点不重复计", () => {
    expect(transitionV4("A", answers(A("self"), B("none"), C("card"), Xa("none")), opts, true)).toMatchObject({ result: "unchanged", points: "A" });
    expect(transitionV4("A", answers(A("self"), B("none"), C("neither"), Xa("none")), opts, false)).toMatchObject({ result: "unchanged", points: "A" });
  });
});

describe("v4-R1 真实投递夹具", () => {
  it("上下文来自双方实际接收的投递，且带轮序/称呼", async () => {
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
      const built = buildV4Context({ speakerLabel: SPEAKER, targetLabel: TARGET, utterance: "那你进侧门干嘛？", history: lines, targetId: "npc_closed_ma", locationId: "loc_canteen" });
      expect(built.latest!.lines.map((l) => l.text)).toEqual([lines[1]!.text]);
      expect(built.earlier.flatMap((r) => r.lines.map((l) => l.text))).toEqual([lines[0]!.text]);
      expect(built.latest!.lines[0]!.speaker).toBe(SPEAKER);
    } finally { await f.app.close(); f.restore(); }
  });
});


describe("v4-R1 显式 cut 与后续屏障", () => {
  const line = (round: number, speaker: "player" | "npc", text: string, targetId = "npc_closed_ma", locationId = "loc_canteen"): V4HistoryLine => ({ round, speaker, text, targetId, locationId });
  it("显式 cut 之后的非法行形成更近屏障，坏行正文不进入上下文", () => {
    const built = buildV4Context({
      speakerLabel: SPEAKER, targetLabel: TARGET, utterance: "是你吗？",
      history: [line(1, "player", "是你吗？"), line(2, "player", "长".repeat(401))],
      targetId: "npc_closed_ma", locationId: "loc_canteen",
      cut: { afterRound: 0, reason: "target" },
    });
    expect(built.cut).toEqual({ afterRound: 2, reason: "invalid" });
    expect(built.latest).toBeNull();
    expect(JSON.stringify(built)).not.toContain("长");
  });
  it("显式 cut 之后的换对象形成更近屏障，旧 cut 不掩盖新中断", () => {
    const built = buildV4Context({
      speakerLabel: SPEAKER, targetLabel: TARGET, utterance: "是你吗？",
      history: [line(1, "player", "是你吗？"), line(2, "player", "别的事", "npc_closed_other")],
      targetId: "npc_closed_ma", locationId: "loc_canteen",
      cut: { afterRound: 0, reason: "gap" },
    });
    expect(built.cut).toEqual({ afterRound: 2, reason: "target" });
    expect(built.latest).toBeNull();
  });
  it("cut 后首轮不连续直接拒绝", () => {
    expect(() => buildV4Context({
      speakerLabel: SPEAKER, targetLabel: TARGET, utterance: "是你吗？",
      history: [line(3, "player", "是你吗？")],
      targetId: "npc_closed_ma", locationId: "loc_canteen",
      cut: { afterRound: 0, reason: "gap" },
    })).toThrow(/first round after cut/);
  });
  it("无后续屏障时显式 cut 原样保留", () => {
    const built = buildV4Context({
      speakerLabel: SPEAKER, targetLabel: TARGET, utterance: "是你吗？",
      history: [line(1, "player", "是你吗？"), line(2, "npc", "嗯。")],
      targetId: "npc_closed_ma", locationId: "loc_canteen",
      cut: { afterRound: 0, reason: "target" },
    });
    expect(built.cut).toEqual({ afterRound: 0, reason: "target" });
    expect(built.latest!.round).toBe(2);
  });
});

afterAll(() => { /* 夹具已在测试内关闭 */ });
