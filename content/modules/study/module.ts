/**
 * study —— 自习笔记 + 课堂答题小玩法（P2）。
 *
 * 边界：只返回 Proposal；不写库、不调用 LLM、不读环境变量、不改 packages/engine。
 * 命令名 `study.quiz` 已在 docs/03 §6 的 <moduleId>.<verb> 示例里，不需改契。
 *
 * 答题状态存在玩家属性上（quiz_q / quiz_solved），全部经 Arbiter 落库：
 * - 开始：`quiz_q` = 题目 id；题面与选项放进 facts 给玩家看；
 * - 回答：玩家说「选A」→ 判分；答对 `intellect +1` 并记入 `quiz_solved`，答错扣专注。
 */
import type {
  Module,
  ModuleContext,
  ModuleOutcome,
  Phase,
  Proposal,
} from "../../../packages/shared/src/contract/types.ts";
import quizData from "./data/quizzes.json";

const BY = "mod.study";
const TOOL = "study.quiz";
const MAX_COUNT = 5;
const KEY_QUIZ = "quiz_q";
const KEY_SOLVED = "quiz_solved";
const QUIZ_ATTRS = [KEY_QUIZ, KEY_SOLVED] as const;
const QUIZ_LOCS = ["loc_teaching_1", "loc_library", "loc_lab_25", "loc_lab_67"];

interface Quiz {
  id: string;
  question: string;
  options: [string, string, string, string];
  answer: "A" | "B" | "C" | "D";
  explain: string;
}

const QUIZZES = (quizData as { quizzes: Quiz[] }).quizzes;
const BY_ID = new Map(QUIZZES.map((q) => [q.id, q]));

function noteId(ctx: ModuleContext, count: number): string {
  return `item_study_${ctx.actorId}_d${ctx.clock.day}t${ctx.clock.tick}_${count}`;
}

/** 只算 Proposed 状态变更：创建一条自习笔记，具体效果由 Arbiter 裁决 */
function noteProposals(ctx: ModuleContext, count: number): Proposal[] {
  return [{
    op: "entity.create",
    args: {
      id: noteId(ctx, count),
      kind: "item",
      name: "study note",
      tags: ["study"],
      origin: "ai",
      canon: false,
    },
    reason: "自习整理出一份笔记",
    by: BY,
  }];
}

function playerId(ctx: ModuleContext): string {
  return ctx.state.room.members.find((m) => m.role === "player")?.actorId ?? ctx.actorId;
}

function strAttr(ctx: ModuleContext, key: string): string {
  const v = ctx.query.attr(playerId(ctx), key);
  return typeof v === "string" ? v : "";
}

function solvedIds(ctx: ModuleContext): string[] {
  return strAttr(ctx, KEY_SOLVED).split(",").map((s) => s.trim()).filter(Boolean);
}

function quizHere(ctx: ModuleContext): boolean {
  return QUIZ_LOCS.includes(ctx.state.room.scene.locId);
}

function pickQuiz(ctx: ModuleContext): Quiz | null {
  const solved = new Set(solvedIds(ctx));
  const open = QUIZZES.filter((q) => !solved.has(q.id));
  if (open.length === 0) return null;
  return open[ctx.clock.day % open.length] ?? open[0] ?? null;
}

function optionsText(q: Quiz): string {
  return q.options.map((text, i) => `${"ABCD"[i]}. ${text}`).join("  ");
}

function startQuiz(ctx: ModuleContext): ModuleOutcome {
  const current = strAttr(ctx, KEY_QUIZ);
  if (current && BY_ID.has(current)) {
    const q = BY_ID.get(current)!;
    return { ok: true, proposals: [], facts: [`刚才那题还没答：${q.question} ${optionsText(q)}（说「选A」…「选D」）`] };
  }
  const q = pickQuiz(ctx);
  if (!q) return { ok: true, proposals: [], facts: ["这个单元的题你都做过了。"] };
  return {
    ok: true,
    proposals: [{ op: "attr.set", args: { entityId: playerId(ctx), key: KEY_QUIZ, value: q.id }, reason: "开始一道课堂题", by: BY }],
    facts: [`课堂小测：${q.question}`, optionsText(q)],
  };
}

function answerLetter(ctx: ModuleContext): "A" | "B" | "C" | "D" | null {
  const m = /选\s*([a-d])|回答\s*([a-d])/i.exec(ctx.input);
  const raw = (m?.[1] ?? m?.[2])?.toUpperCase();
  return raw === "A" || raw === "B" || raw === "C" || raw === "D" ? raw : null;
}

function answerQuiz(ctx: ModuleContext): ModuleOutcome {
  const currentId = strAttr(ctx, KEY_QUIZ);
  const q = currentId ? BY_ID.get(currentId) : undefined;
  if (!q) return { ok: true, proposals: [{
    op: "attr.set", args: { entityId: playerId(ctx), key: KEY_QUIZ, value: "" }, reason: "清掉无效题号", by: BY,
  }], facts: ["现在没有待答的题，先去「答题」吧。"] };
  const letter = answerLetter(ctx);
  if (!letter) return { ok: true, proposals: [], facts: [`答案是 A/B/C/D 里的一个（说「选${q.answer}」试试？）`] };
  if (letter === q.answer) {
    return {
      ok: true,
      proposals: [
        { op: "attr.set", args: { entityId: playerId(ctx), key: KEY_QUIZ, value: "" }, reason: "答完清题号", by: BY },
        { op: "attr.set", args: { entityId: playerId(ctx), key: KEY_SOLVED, value: [...solvedIds(ctx), q.id].join(",") }, reason: "记录已答对", by: BY },
        { op: "attr.delta", args: { entityId: playerId(ctx), key: "intellect", delta: 1 }, reason: "课堂答题的收获", by: BY },
      ],
      facts: [`答对了。${q.explain}`],
    };
  }
  return {
    ok: true,
    proposals: [
      { op: "attr.set", args: { entityId: playerId(ctx), key: KEY_QUIZ, value: "" }, reason: "答错清题号", by: BY },
      { op: "attr.delta", args: { entityId: playerId(ctx), key: "focus", delta: -6 }, reason: "答错后的懊恼", by: BY },
    ],
    facts: [`答错了，正确答案是 ${q.answer}。${q.explain}`],
  };
}

const studyModule: Module = {
  init() {
    for (const q of QUIZZES) {
      if (!q.id || !q.question || !Array.isArray(q.options) || q.options.length !== 4) {
        throw new Error(`study: 题目数据不完整 ${q.id}`);
      }
      if (!("ABCD".includes(q.answer))) throw new Error(`study: 答案非法 ${q.id}`);
    }
  },

  /** 宿主按 manifest.keywords 路由到本模块；命中后只产 Proposal */
  intent(ctx): ModuleOutcome {
    if (quizHere(ctx) && /答题|小测|测验|考试/.test(ctx.input)) return startQuiz(ctx);
    if (answerLetter(ctx) && strAttr(ctx, KEY_QUIZ)) return answerQuiz(ctx);
    return { ok: true, proposals: noteProposals(ctx, 1) };
  },

  tool(name, args, ctx): ModuleOutcome {
    if (name !== TOOL) {
      return { ok: false, proposals: [], error: { code: "E_TOOL_UNKNOWN", message: `study 不认识工具 ${name}` } };
    }
    if (args === null || typeof args !== "object") throw new Error("study: tool args must be an object");
    const count = (args as { count?: unknown }).count ?? 1;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
      return { ok: false, proposals: [], error: { code: "E_OUT_OF_RANGE", message: `count 必须在 1..${MAX_COUNT}` } };
    }
    return { ok: true, proposals: noteProposals(ctx, count) };
  },

  /** triggers: ["night"] —— 夜间自检交一份笔记；其它时段不产提案 */
  tick(ctx, phase: Phase): Proposal[] {
    return phase === "night" ? noteProposals(ctx, 1) : [];
  },
};

export default studyModule;
