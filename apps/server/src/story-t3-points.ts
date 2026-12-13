/**
 * G3.2b-C1：t3 的私有单点进度。
 *
 * 只存本人已经取得了 A 或 B 中的哪一个，绝不表示证据已展示、NPC 已记住或当前
 * 话题。旧档没有该键按空处理；已有损坏值（例如 "AB"）必须 E_PRECONDITION，
 * 不能当成空继续重判。
 */
import type { Proposal } from "../../../packages/shared/src/contract/types.ts";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";

export const T3_POINTS_ATTR = closedStacks.keys.points;

export type T3Point = "A" | "B";
export type T3Points = "" | T3Point;

export type T3PointsRead =
  | { ok: true; points: T3Points }
  | { ok: false; code: "E_PRECONDITION"; message: string };

export function readT3Points(raw: unknown): T3PointsRead {
  if (raw === undefined || raw === null || raw === "") return { ok: true, points: "" };
  if (raw === "A" || raw === "B") return { ok: true, points: raw };
  return {
    ok: false,
    code: "E_PRECONDITION",
    message: "t3 私有进度值损坏，不能继续核对；请刷新或恢复到匹配的数据版本。",
  };
}

export function writeT3PointsProposal(playerId: string, points: T3Points, reason: string): Proposal {
  return {
    op: "attr.set",
    args: { entityId: playerId, key: T3_POINTS_ATTR, value: points },
    by: "story.verify",
    reason,
  };
}
