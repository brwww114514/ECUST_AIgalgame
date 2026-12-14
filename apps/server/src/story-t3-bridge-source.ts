/**
 * G3.2b-C2a：从真实 server/host 读取桥接输入（只读适配器，不接生产路由）。
 * 同房 tryAcquire 期间取同一份快照 + 真实 EventLog + 当前 host 会话，避免用 lastLocId/
 * 客户端历史/临时目录拼快照。C3 才负责接线。
 */
import { recentOf } from "../../../packages/engine/src/v2/conversation.step.ts";
import type { AppDeps } from "./routes.ts";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import type { T3BridgeInput, T3BridgeSession } from "./story-t3-bridge.ts";
import type { Envelope, WorldState } from "../../../packages/shared/src/contract/types.ts";

type BridgeSession = Parameters<typeof recentOf>[0];

export interface T3BridgeSourceRequest {
  roomId: string;
  /** C3 接线时必须来自路由鉴权后的玩家；本适配器只做只读取数，不做鉴权。 */
  playerId: string;
  targetId: string;
  locationId: string;
}

export type T3BridgeSourceResult =
  | { ok: true; input: Omit<T3BridgeInput, "utterance"> }
  | { ok: false; code: "E_TURN_BUSY" | "E_STORE_FAULT" };

/** C3 路由已持锁且已有同一份快照/事件时使用；本函数绝不取锁或再读 store。 */
export function readT3BridgeSourceFrom(
  request: T3BridgeSourceRequest,
  state: WorldState,
  events: readonly Envelope[],
  currentSeq: number,
  session: BridgeSession | undefined,
): T3BridgeSourceResult {
  try {
    const player = state.entities[request.playerId];
    const storyStep = String(player?.attrs[closedStacks.keys.step] ?? "");
    const sessionInput: T3BridgeSession | undefined = session ? {
      id: session.id,
      turn: session.turn,
      status: session.status,
      participants: session.participants,
      recent: recentOf(session).map((round) => ({
        turn: round.turn,
        deliveries: round.deliveries.map((delivery) => ({
          to: delivery.to,
          speaker: delivery.speaker,
          utteranceId: delivery.utteranceId,
          mode: delivery.mode,
          ...(delivery.target ? { target: delivery.target } : {}),
          channels: delivery.channels,
          ...(delivery.content !== undefined ? { content: delivery.content } : {}),
          ...(delivery.memoryId ? { memoryId: delivery.memoryId } : {}),
        })),
      })),
    } : undefined;
    return {
      ok: true,
      input: {
        roomId: request.roomId,
        playerId: request.playerId,
        targetId: request.targetId,
        locationId: request.locationId,
        currentSeq,
        storyStep,
        scene: { locId: state.room.scene.locId, presentIds: state.room.scene.presentIds },
        session: sessionInput,
        validNpcIds: state.room.scene.presentIds.filter((id) => {
          const entity = state.entities[id];
          return entity?.kind === "npc" && entity.status === "active";
        }),
        events,
      },
    };
  } catch {
    return { ok: false, code: "E_STORE_FAULT" };
  }
}

export async function readT3BridgeSource(deps: AppDeps, request: T3BridgeSourceRequest): Promise<T3BridgeSourceResult> {
  const leave = deps.roomActivity?.tryAcquire(request.roomId) ?? null;
  if (deps.roomActivity && leave === null) return { ok: false, code: "E_TURN_BUSY" };
  try {
    const load = (deps.store as { load?: (roomId: string) => Promise<number> }).load;
    let currentSeq = load ? await load.call(deps.store, request.roomId) : 0;
    const state = await deps.store.snapshot(request.roomId);
    const events = await deps.store.events(request.roomId, 0);
    if (!load) currentSeq = events.at(-1)?.seq ?? 0;
    return readT3BridgeSourceFrom(request, state, events, currentSeq, deps.conversation?.host.getByRoom(request.roomId));
  } catch {
    return { ok: false, code: "E_STORE_FAULT" };
  } finally {
    leave?.();
  }
}
