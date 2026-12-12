/**
 * story —— 主线「空白页」的推演模块（P0）。
 *
 * 约束（对齐 AGENTS.md 与《主线剧情机制方案》）：
 * - 只读 ctx（state/clock/query），只产出 Proposal[]，不写库、不调 LLM、不读环境变量；
 * - 不新增 op / 事件：全部走 attr.set，`cause.type` 由 map.tick 的既有范式给 `tick`；
 * - 数值全部来自 content/story/*.json，代码里不写死剧情参数。
 *
 * 触发：manifest.capabilities.triggers 声明五个时段，map.tick 每次推进时段都会调用
 * tick(ctx, phase)。所以主线只跟「时间推进」走，不额外增加回合成本。
 */
import type { Module, ModuleContext, Phase, Proposal } from "../../../packages/shared/src/contract/types.ts";
import { playerIdOf } from "../../lib/players.ts";
import { hasClosedStacks } from "./closed-stacks.ts";
import { hasEpisode } from "./episode.ts";
import arcJson from "../../story/arc.json" with { type: "json" };
import fateJson from "../../story/fate.json" with { type: "json" };
import metaJson from "../../story/meta.json" with { type: "json" };
import {
  appendId,
  beatById,
  clamp,
  computeF,
  evalPredicate,
  hasId,
  parseList,
  pickEnding,
  type Beat,
  type CounterDef,
  type Ending,
  type MarkDef,
  type MetaFile,
  type StoryView,
} from "./logic.ts";

const BY = "mod.story";

interface ArcFile {
  beats: Beat[];
  endings: Ending[];
}
interface FateFile {
  marks: MarkDef[];
  counters: CounterDef[];
}

const ARC = arcJson as unknown as ArcFile;
const FATE = fateJson as unknown as FateFile;
const META = metaJson as unknown as MetaFile;

const FIRST_BEAT = ARC.beats[0]?.id ?? "";
const MOMENTUM_PER_TICK = 3;
const MOMENTUM_CAP = 100;

/** 房间里的玩家 actor：单人房就是唯一那个 role=player 的成员 */

function viewOf(ctx: ModuleContext, playerId: string): StoryView {
  const attr = (key: string) => ctx.query.attr(playerId, key);
  return {
    arc: String(attr("story_arc") ?? ""),
    step: String(attr("story_step") ?? ""),
    marks: String(attr("story_marks") ?? ""),
    fate: Number(attr("story_fate") ?? 0),
    momentum: Number(attr("story_momentum") ?? 0),
    counters: String(attr("story_counters") ?? ""),
    locId: ctx.state.room.scene.locId,
    phase: ctx.clock.phase as Phase,
    day: ctx.clock.day,
    attr(who, key) {
      const id = who === "plr" ? playerId : who;
      return ctx.query.attr(id, key);
    },
  };
}

function set(playerId: string, key: string, value: string | number | boolean, reason: string): Proposal {
  return { op: "attr.set", args: { entityId: playerId, key, value }, reason, by: BY };
}

/** 当前幕：优先用 beat.act；没有 beat 时按 1 算（早锁豁免依赖它） */
function actOf(beat: Beat | undefined): number {
  return beat?.act ?? 1;
}

/** 把一拍的「完成」翻译成提案：命痕 → 解锁 → 推进节点 → 重算 F */
function completeBeat(
  playerId: string,
  beat: Beat,
  view: StoryView,
  opts: { absent?: boolean } = {},
): Proposal[] {
  const out: Proposal[] = [];
  let marks = view.marks;
  const counters = view.counters;

  const markToAdd = opts.absent ? beat.absentMark : beat.mark;
  if (markToAdd && !hasId(marks, markToAdd)) {
    marks = appendId(marks, markToAdd);
    out.push(set(playerId, "story_marks", marks, `主线命痕：${markToAdd}`));
  }
  if (beat.unlock) {
    out.push(set(playerId, beat.unlock, true, `主线解锁：${beat.unlock}`));
  }

  const act = actOf(beat);
  const f = computeF(parseList(marks), FATE.marks, FATE.counters, META, {
    act,
    negated: parseList(counters),
    absent: opts.absent && markToAdd ? [markToAdd] : [],
  });
  out.push(set(playerId, "story_fate", f, `命运值 ${f}`));

  if (beat.next) {
    out.push(set(playerId, "story_step", beat.next, `主线推进：${beat.next}`));
  }
  return out;
}

/** 收尾：按结局表取第一个命中的，写 route + 关主线 */
function closeArc(playerId: string, view: StoryView): Proposal[] {
  const ending = pickEnding(ARC.endings, view) ?? ARC.endings[ARC.endings.length - 1];
  if (!ending) return [];
  return [
    set(playerId, "story_route", ending.id, `结局：${ending.title}`),
    set(playerId, "story_step", `end_${ending.id}`, "主线收束"),
    set(playerId, "story_arc", "", "主线关闭"),
  ];
}

export function planTick(ctx: ModuleContext): Proposal[] {
  const playerId = playerIdOf(ctx.state, ctx.actorId);
  const player = ctx.query.entity(playerId);
  if (hasClosedStacks(player) || hasEpisode(player)) return [];
  const view = viewOf(ctx, playerId);

  // 尚未开局：第一个 tick 把 arc / 首节点写上
  if (view.arc === "" && view.step === "") {
    return [
      set(playerId, "story_arc", "arc_blank_page", "主线开局"),
      set(playerId, "story_step", FIRST_BEAT, `主线首节点 ${FIRST_BEAT}`),
    ];
  }
  // 已经收束：不再产出
  if (view.step.startsWith("end_") || view.arc === "") return [];

  // 节点写的是 "end" 占位：交给结局表
  if (view.step === "end") return closeArc(playerId, view);

  const beat = beatById(ARC.beats, view.step) ?? beatById(ARC.beats, FIRST_BEAT);
  if (!beat) return [];

  if (evalPredicate(beat.must, view)) {
    return completeBeat(playerId, beat, view);
  }

  // 缺席判定：压力压到 absorbAfter 就由世界替你走完这一步
  const momentum = clamp(view.momentum + MOMENTUM_PER_TICK, 0, MOMENTUM_CAP);
  if (beat.absorbAfter !== undefined && momentum >= beat.absorbAfter) {
    return completeBeat(playerId, beat, view, { absent: true });
  }
  return [set(playerId, "story_momentum", momentum, `压力场 ${momentum}`)];
}

const mod: Module = {
  tick(ctx) {
    return planTick(ctx);
  },
};

export default mod;
