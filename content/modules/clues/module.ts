/**
 * clues —— 线索拼图小玩法（P2）：把两条线索拼成一条推论。
 *
 * 只产 Proposal；题号/已解状态存玩家属性（puzzle_q / puzzle_solved），经 Arbiter 落库。
 * 答对给 reputation +2，答错扣 focus -4；题目与解释放 facts。
 */
import type { Module, ModuleContext, ModuleOutcome } from "../../../packages/shared/src/contract/types.ts";
import puzzleData from "./data/puzzles.json";

const BY = "mod.clues";
const KEY_Q = "puzzle_q";
const KEY_SOLVED = "puzzle_solved";
const CLUE_LOCS = ["loc_library", "loc_lab_25", "loc_teaching_1"];

interface Puzzle {
  id: string;
  prompt: string;
  options: [string, string, string, string];
  answer: "A" | "B" | "C" | "D";
  explain: string;
}

const PUZZLES = (puzzleData as { puzzles: Puzzle[] }).puzzles;
const BY_ID = new Map(PUZZLES.map((p) => [p.id, p]));

function playerId(ctx: ModuleContext): string {
  return ctx.state.room.members.find((m) => m.role === "player")?.actorId ?? ctx.actorId;
}

function attrStr(ctx: ModuleContext, key: string): string {
  const v = ctx.query.attr(playerId(ctx), key);
  return typeof v === "string" ? v : "";
}

function solved(ctx: ModuleContext): string[] {
  return attrStr(ctx, KEY_SOLVED).split(",").map((s) => s.trim()).filter(Boolean);
}

function letterOf(input: string): "A" | "B" | "C" | "D" | null {
  const m = /选\s*([a-d])|回答\s*([a-d])/i.exec(input);
  const raw = (m?.[1] ?? m?.[2])?.toUpperCase();
  return raw === "A" || raw === "B" || raw === "C" || raw === "D" ? raw : null;
}

function optionsText(p: Puzzle): string {
  return p.options.map((t, i) => `${"ABCD"[i]}. ${t}`).join("  ");
}

function start(ctx: ModuleContext): ModuleOutcome {
  if (!CLUE_LOCS.includes(ctx.state.room.scene.locId)) {
    return { ok: true, proposals: [], facts: ["这里没有能摊开线索的地方。"] };
  }
  const current = attrStr(ctx, KEY_Q);
  if (current && BY_ID.has(current)) {
    const p = BY_ID.get(current)!;
    return { ok: true, proposals: [], facts: [`上一道还没拼完：${p.prompt}`, optionsText(p)] };
  }
  const open = PUZZLES.filter((p) => !solved(ctx).includes(p.id));
  if (open.length === 0) return { ok: true, proposals: [], facts: ["线索都被你拼完了。"] };
  const p = open[ctx.clock.day % open.length] ?? open[0]!;
  return {
    ok: true,
    proposals: [{ op: "attr.set", args: { entityId: playerId(ctx), key: KEY_Q, value: p.id }, reason: "摊开两条线索", by: BY }],
    facts: [`线索拼图：${p.prompt}`, optionsText(p)],
  };
}

function answer(ctx: ModuleContext): ModuleOutcome {
  const id = attrStr(ctx, KEY_Q);
  const p = id ? BY_ID.get(id) : undefined;
  if (!p) return { ok: false, proposals: [] };
  const letter = letterOf(ctx.input);
  if (!letter) return { ok: true, proposals: [], facts: ["说「选A」到「选D」来拼这一条。"] };
  if (letter === p.answer) {
    return {
      ok: true,
      proposals: [
        { op: "attr.set", args: { entityId: playerId(ctx), key: KEY_Q, value: "" }, reason: "拼完清题号", by: BY },
        { op: "attr.set", args: { entityId: playerId(ctx), key: KEY_SOLVED, value: [...solved(ctx), p.id].join(",") }, reason: "记住这条推论", by: BY },
        { op: "attr.delta", args: { entityId: playerId(ctx), key: "reputation", delta: 2 }, reason: "拼对一条关键线索", by: BY },
      ],
      facts: [`拼对了。${p.explain}`],
    };
  }
  return {
    ok: true,
    proposals: [
      { op: "attr.set", args: { entityId: playerId(ctx), key: KEY_Q, value: "" }, reason: "拼错清题号", by: BY },
      { op: "attr.delta", args: { entityId: playerId(ctx), key: "focus", delta: -4 }, reason: "线索对不上的挫败", by: BY },
    ],
    facts: [`拼错了，应该是 ${p.answer}。${p.explain}`],
  };
}

const cluesModule: Module = {
  init() {
    for (const p of PUZZLES) {
      if (!p.id || !p.prompt || p.options.length !== 4) throw new Error(`clues: 数据不完整 ${p.id}`);
    }
  },
  intent(ctx): ModuleOutcome {
    if (letterOf(ctx.input) && attrStr(ctx, KEY_Q)) return answer(ctx);
    if (/拼线索|整理线索|线索拼图|推演/.test(ctx.input)) return start(ctx);
    return { ok: false, proposals: [] };
  },
};

export default cluesModule;