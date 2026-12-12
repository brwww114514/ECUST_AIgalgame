/**
 * 剧情面板只读视图：把 `content/story/arc.json` 的当前节点说明拼成前端可直接渲染的形状。
 *
 * 只读：不调 Arbiter、不调模型、不改内容；`story_step` 等状态从世界快照读。
 * 剧情文本不在前端硬编码，也不在这里复制 —— 每次请求运行时读外部 JSON（按目录缓存）。
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { WorldState } from "../../../packages/shared/src/contract/types.ts";
import { closedStacks } from "../../../content/modules/story/closed-stacks-data.ts";
import { closedInvestigation, hasClosedStacks } from "../../../content/modules/story/closed-stacks.ts";
import { episode } from "../../../content/modules/story/episode-data.ts";
import { episodeBeat, hasEpisode } from "../../../content/modules/story/episode.ts";

const DEFAULT_CONTENT_DIR = "content";

/** 与 story-gate.context.ts 的 pickBeat 同一条规则：推进门节点以 `b4_` 开头。 */
const GATE_BEAT_PREFIX = "b4_";

const StoryBeatFileSchema = z.object({
  id: z.string().min(1),
  act: z.number().int(),
  where: z.string().optional(),
  brief: z.string().optional(),
  next: z.string().optional(),
});
const StoryArcFileSchema = z.object({
  arcId: z.string().min(1),
  title: z.string().optional(),
  beats: z.array(StoryBeatFileSchema).min(1),
});

export type StoryArcFile = z.infer<typeof StoryArcFileSchema>;

export interface StoryBeatView {
  id: string;
  act: number;
  where?: string;
  /** 剧本里的节点说明；JSON 缺该字段时前端按 id/where 回退展示 */
  brief?: string;
  next?: string;
}

export interface StoryGateBeatView {
  id: string;
  act: number;
  where?: string;
}

export interface StoryView {
  ok: true;
  roomId: string;
  arcId: string;
  title: string;
  /** 玩家身上的 story_step；空串 = 主线还没开局 */
  step: string;
  /** 玩家身上的 story_route；空串 = 未结算 */
  route: string;
  /** story_gate_b4：推进门是否已经写入 */
  gateApplied: boolean;
  status: {
    /** story_arc；空串 = 主线未开或已收束 */
    arc: string;
    marks: string[];
    fate: number | null;
    momentum: number | null;
  };
  /** 当前节点；主线未开局 / 已结算 / 节点不在剧本里时为 null */
  beat: StoryBeatView | null;
  /** 推进门节点（b4_ 前缀）的公开信息；剧本缺该节点时为 null */
  gate: StoryGateBeatView | null;
  /** 两个后端开关，前端据此禁用按钮并给可读提示 */
  flags: { gate: boolean; apply: boolean };
  investigation?: ReturnType<typeof closedInvestigation>;
}

const arcCache = new Map<string, Promise<StoryArcFile>>();

/** content 运行期不变；失败不缓存，修好内容后下一次请求可重试（与 story-gate.context 同策略）。 */
export function loadStoryArc(contentDir = DEFAULT_CONTENT_DIR): Promise<StoryArcFile> {
  const key = path.resolve(contentDir);
  const cached = arcCache.get(key);
  if (cached) return cached;
  const pending = (async () => {
    const raw = await readFile(path.join(key, "story", "arc.json"), "utf8");
    return StoryArcFileSchema.parse(JSON.parse(raw) as unknown);
  })();
  arcCache.set(key, pending);
  pending.catch(() => arcCache.delete(key));
  return pending;
}

/** 测试用：清掉按目录的缓存，避免临时 content 目录之间串数据。 */
export function clearStoryArcCache(): void {
  arcCache.clear();
}

function playerOf(state: WorldState): WorldState["entities"][string] | undefined {
  const member = state.room.members.find((m) => m.role === "player");
  if (member) return state.entities[member.actorId];
  return Object.values(state.entities).find((entity) => entity.kind === "plr");
}

function stringAttr(entity: WorldState["entities"][string] | undefined, key: string): string {
  const value = entity?.attrs[key];
  return typeof value === "string" ? value : "";
}

function numberAttr(entity: WorldState["entities"][string] | undefined, key: string): number | null {
  const value = entity?.attrs[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function listAttr(entity: WorldState["entities"][string] | undefined, key: string): string[] {
  return stringAttr(entity, key)
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function publicBeat(beat: StoryArcFile["beats"][number]): StoryBeatView {
  return {
    id: beat.id,
    act: beat.act,
    ...(beat.where ? { where: beat.where } : {}),
    ...(beat.brief ? { brief: beat.brief } : {}),
    ...(beat.next ? { next: beat.next } : {}),
  };
}

/** 纯函数：快照 + 剧本 → 面板视图。不读文件、不写状态。 */
export function buildStoryView(opts: {
  roomId: string;
  arc: StoryArcFile;
  state: WorldState;
  flags: { gate: boolean; apply: boolean };
}): StoryView {
  const { roomId, arc, state, flags } = opts;
  const player = playerOf(state);
  const step = stringAttr(player, "story_step");
  const route = stringAttr(player, "story_route");
  const shortEpisode = player !== undefined && hasEpisode(player);
  const investigation = hasClosedStacks(player) ? closedInvestigation(player) : undefined;
  const gateBeat = !investigation && !shortEpisode && arc.beats.find((beat) => beat.id.startsWith(GATE_BEAT_PREFIX));
  // 空 step / 结算占位 / 已收束的 end_* 都不指向剧本节点，直接不给说明，避免前端猜错。
  const current =
    step === "" || step === "end" || step.startsWith("end_")
      ? undefined
      : arc.beats.find((beat) => beat.id === step);
  return {
    ok: true,
    roomId,
    arcId: investigation ? closedStacks.scenarioId : shortEpisode ? episode.arcId : arc.arcId,
    title: investigation ? closedStacks.title : shortEpisode ? episode.title : arc.title ?? arc.arcId,
    step,
    route,
    gateApplied: player?.attrs["story_gate_b4"] === true,
    status: {
      arc: stringAttr(player, "story_arc"),
      marks: listAttr(player, "story_marks"),
      fate: numberAttr(player, "story_fate"),
      momentum: numberAttr(player, "story_momentum"),
    },
    beat: investigation ? null : shortEpisode ? episodeBeat(player) : current ? publicBeat(current) : null,
    gate: gateBeat
      ? { id: gateBeat.id, act: gateBeat.act, ...(gateBeat.where ? { where: gateBeat.where } : {}) }
      : null,
    flags: investigation || shortEpisode ? { gate: false, apply: false } : flags,
    ...(investigation ? { investigation } : {}),
  };
}
