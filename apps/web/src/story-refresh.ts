/**
 * conversation.committed 之后“只刷新手记视图”的防重闸门。
 *
 * 不携带聊天内容、不调用核对/检查；只让同一房间同一角色的一次提交触发一次
 * GET /story，重放（新 nonce）仍会刷新，但旧房间/旧角色的迟到 commit 不会
 * 污染当前房间。真正的在途请求顺序由 useInvestigation 的 ViewSequence 保护。
 */
export interface StoryCommitSignal {
  roomId: string;
  actorId: string;
  nonce: number;
}

export function storyCommitRefreshKey(
  signal: StoryCommitSignal | null | undefined,
  roomId: string,
  actorId: string,
): string | null {
  if (!signal || !roomId || !actorId) return null;
  if (signal.roomId !== roomId || signal.actorId !== actorId) return null;
  return `${signal.roomId}\u0000${signal.actorId}\u0000${signal.nonce}`;
}

export class StoryCommitRefreshGate {
  private last: string | null = null;

  accept(
    signal: StoryCommitSignal | null | undefined,
    roomId: string,
    actorId: string,
    enabled: boolean,
  ): boolean {
    if (!enabled) return false;
    const key = storyCommitRefreshKey(signal, roomId, actorId);
    if (key === null || key === this.last) return false;
    this.last = key;
    return true;
  }

  reset(): void {
    this.last = null;
  }
}
