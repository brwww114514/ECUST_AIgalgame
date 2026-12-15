/**
 * 剧情房 NPC 巡游：让普通 NPC 自由走动、重要 NPC 只在“非当前步骤目标”时短距离移动。
 * 只写 move.to + scene.set（恢复玩家镜头）；地图端已有的 loc 变化动画负责走路/入楼/室内出现。
 * 不推进时钟、不改时段；房间忙（核对/回合/后台）时跳过；目标 NPC 永不移动，保证 8 步可完成。
 */
import type { Proposal, WorldState } from "../../../packages/shared/src/contract/types.ts";
import { closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { closedProgress, closedStacksPlayer } from "../../../content/story/closed-stacks/closed-stacks.ts";

const BY = "mod.map";
const STORY_IDS = new Set(closedStacks.setting.npcs.map((npc) => npc.id));
/** 重要 NPC 在第几步需要作为目标在场（该步完成前不离开原位）。 */
const STORY_TASK_INDEX = new Map<string, number>();
closedTasks.forEach((task, index) => {
  if (task.doneOnTalk && !STORY_TASK_INDEX.has(task.doneOnTalk)) STORY_TASK_INDEX.set(task.doneOnTalk, index);
});

export interface StoryRoamStore {
  listRooms(): Promise<string[]>;
  snapshot(roomId: string): Promise<WorldState>;
  load?(roomId: string): Promise<number>;
}
export interface StoryRoamDeps {
  store: StoryRoamStore;
  arbiter: {
    apply(roomId: string, proposals: Proposal[], cause: unknown, opts?: unknown): Promise<{ ok: boolean; rejected?: unknown[] }>;
  };
  roomActivity?: { tryAcquire(roomId: string): (() => void) | null };
  intervalMs?: number;
  warn?: (message: string) => void;
  random?: () => number;
}
export interface StoryRoam {
  stop(): void;
  tickOnce(): Promise<void>;
}

function locatedIn(state: WorldState, id: string): string | undefined {
  return state.links.find((link) => link.kind === "located_in" && link.from === id)?.to;
}
function adjacencyOf(state: WorldState): Map<string, string[]> {
  const locs = new Set(Object.values(state.entities).filter((e) => e.kind === "loc").map((e) => e.id));
  const adj = new Map<string, string[]>();
  for (const id of locs) adj.set(id, []);
  for (const link of state.links) {
    if (link.kind !== "located_in") continue;
    if (locs.has(link.from) && locs.has(link.to)) adj.get(link.from)!.push(link.to);
  }
  return adj;
}

export function startStoryRoam(deps: StoryRoamDeps): StoryRoam {
  const rand = deps.random ?? Math.random;
  const warn = deps.warn ?? ((m: string) => console.warn(m));
  let timer: NodeJS.Timeout | undefined;
  let ticking = false;

  async function tickOnce(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      const rooms = await deps.store.listRooms();
      for (const roomId of rooms) {
        const release = deps.roomActivity ? deps.roomActivity.tryAcquire(roomId) : () => {};
        if (!release) continue;
        try {
          const state = await deps.store.snapshot(roomId);
          const player = closedStacksPlayer(state);
          if (!player) continue;
          const { index, ending } = closedProgress(player);
          const task = closedTasks[index];
          if (ending || !task || task.choiceReplies) continue;
          const target = task.doneOnTalk;
          const adj = adjacencyOf(state);
          const playerHere = locatedIn(state, player.id) ?? state.room.scene.locId;
          const npcIds = Object.values(state.entities).filter((e) => e.kind === "npc").map((e) => e.id);
          const candidates = npcIds.filter((id) => {
            const cur = locatedIn(state, id);
            if (!cur) return false;
            // 和玩家在同一场景的 NPC 不巡游：玩家正在/刚点开对话时目标不能走掉
            if (cur === playerHere) return false;
            if (STORY_IDS.has(id)) {
              if (id === target) return false;
              const needIndex = STORY_TASK_INDEX.get(id);
              // 还没到/正处在需要他当目标的步骤：留在原地；该步完成后才可短距离走动
              if (needIndex === undefined || index <= needIndex) return false;
              if (rand() > 0.35) return false;
            }
            return (adj.get(cur) ?? []).length > 0;
          });
          const shuffled = [...candidates].sort(() => rand() - 0.5);
          const moves: { id: string; to: string }[] = [];
          for (const id of shuffled) {
            if (moves.length >= 2) break;
            const cur = locatedIn(state, id)!;
            const nb = adj.get(cur) ?? [];
            const to = nb[Math.floor(rand() * nb.length)];
            if (!to || to === cur) continue;
            moves.push({ id, to });
          }
          if (moves.length === 0) continue;
          const finalLoc = new Map<string, string>();
          for (const m of moves) finalLoc.set(m.id, m.to);
          const proposals: Proposal[] = moves.map((m) => ({
            op: "move.to",
            args: { actorId: m.id, locId: m.to },
            by: BY,
            reason: `${state.entities[m.id]?.name ?? m.id} 在校园里走动`,
          } as Proposal));
          const playerLoc = locatedIn(state, player.id) ?? state.room.scene.locId;
          const present = [
            player.id,
            ...npcIds.filter((id) => (finalLoc.get(id) ?? locatedIn(state, id)) === playerLoc),
          ];
          proposals.push({
            op: "scene.set",
            args: { locId: playerLoc, presentIds: present },
            by: BY,
            reason: "NPC 走动后恢复玩家镜头",
          } as Proposal);
          const seq = (await deps.store.load?.(roomId)) ?? 0;
          const cause = {
            v: 1, id: `evt_story_roam_${roomId}_${seq + 1}`, roomId, seq: seq + 1, ts: Date.now(),
            actorId: "system", type: "tick", payload: { reason: "npc-roam" },
          };
          const res = await deps.arbiter.apply(roomId, proposals, cause, { expectedSeq: seq });
          if (!res.ok) warn(`[story-roam] ${roomId} 移动被拒`);
        } catch (error) {
          warn(`[story-roam] ${roomId}: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          release();
        }
      }
    } finally {
      ticking = false;
    }
  }

  const intervalMs = deps.intervalMs ?? 12_000;
  if (intervalMs > 0) {
    timer = setInterval(() => void tickOnce(), intervalMs);
    timer.unref?.();
  }
  return {
    tickOnce,
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
