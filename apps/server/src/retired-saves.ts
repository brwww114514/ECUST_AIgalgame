import { isRetiredStoryRoom } from "../../../content/story/closed-stacks/closed-stacks.ts";
import type { Store } from "../../../packages/shared/src/contract/types.ts";

export async function isRetiredSave(store: Store, roomId: string): Promise<boolean> {
  // 单个坏档应保留在列表里供用户处理，不能拖垮其它存档。
  const state = await store.snapshot(roomId).catch(() => undefined);
  return state !== undefined && isRetiredStoryRoom(state);
}

export async function retiredSaveIds(store: Store, entries: Iterable<{ roomId: string }>): Promise<Set<string>> {
  const retired = new Set<string>();
  for (const { roomId } of entries) {
    if (await isRetiredSave(store, roomId)) retired.add(roomId);
  }
  return retired;
}
