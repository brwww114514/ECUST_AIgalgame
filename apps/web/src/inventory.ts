/**
 * 星露谷式物品栏的纯函数层：从 WorldState 派生物品列表与在场 NPC。
 * 规则：物品 = kind:item 实体 + 玩家 holds 边 + tag good:<catalogId>；展示数据来自 content/items/catalog.json。
 */
import type { Entity, WorldState } from "../../../packages/shared/src/contract/types.ts";
import catalogJson from "../../../content/items/catalog.json";

export type Taste = "loved" | "liked" | "neutral" | "disliked" | "hated";

export interface CatalogItem {
  id: string;
  name: string;
  category: string;
  icon: string;
  price: number;
  description: string;
  giftTaste: Taste;
}

export const CATALOG: CatalogItem[] = (catalogJson as { items: CatalogItem[] }).items;
export const CATEGORIES: { id: string; name: string }[] = (catalogJson as { categories: { id: string; name: string }[] }).categories;
export const TASTE_LABEL: Record<Taste, string> = {
  loved: "很喜欢",
  liked: "喜欢",
  neutral: "一般",
  disliked: "不太喜欢",
  hated: "讨厌",
};

const BY_ID = new Map(CATALOG.map((i) => [i.id, i]));
const GOOD_TAG = "good:";

export interface InvItem extends CatalogItem {
  count: number;
  entityIds: string[];
}

export interface KnownGift {
  itemId: string;
  taste: Taste;
}

export interface NearbyNpc {
  id: string;
  name: string;
  affinity: number;
  hearts: number;
  talkedToday: boolean;
  giftedToday: boolean;
  /** 送过礼之后"摸清"的偏好（星露谷式图鉴） */
  knownGifts: KnownGift[];
}

export function goodIdOf(entity: Entity): string | undefined {
  const tag = entity.tags.find((t) => t.startsWith(GOOD_TAG));
  return tag ? tag.slice(GOOD_TAG.length) : undefined;
}

function numAttr(state: WorldState, entityId: string, key: string): number {
  const v = state.entities[entityId]?.attrs[key];
  return typeof v === "number" ? v : 0;
}

function strAttr(state: WorldState, entityId: string, key: string): string {
  const v = state.entities[entityId]?.attrs[key];
  return typeof v === "string" ? v : "";
}

export function dayKey(state: WorldState): string {
  return `d${state.clock.day}`;
}

/** 玩家手持物品：按 catalogId 合并堆叠（同物品多次购买是一个格子 + 数量角标） */
export function inventoryOf(state: WorldState, actorId: string): InvItem[] {
  const merged = new Map<string, InvItem>();
  for (const link of state.links) {
    if (link.kind !== "holds" || link.from !== actorId) continue;
    const entity = state.entities[link.to];
    // 已销毁（送出去了）的物品不再出现在背包；否则会显示 ×1 且后续送礼提交旧 ID
    if (!entity || entity.kind !== "item" || entity.status !== "active") continue;
    const goodId = goodIdOf(entity);
    const cat = goodId ? BY_ID.get(goodId) : undefined;
    const id = cat?.id ?? goodId ?? entity.id;
    const base: CatalogItem =
      cat ?? {
        id,
        name: entity.name,
        category: "gift",
        icon: "/ui/star.png",
        price: 0,
        description: "暂时没有更多说明。",
        giftTaste: "neutral",
      };
    const existing = merged.get(id);
    if (existing) {
      existing.count += 1;
      existing.entityIds.push(entity.id);
    } else {
      merged.set(id, { ...base, count: 1, entityIds: [entity.id] });
    }
  }
  return [...merged.values()].sort((a, b) => (a.category === b.category ? a.name.localeCompare(b.name) : a.category.localeCompare(b.category)));
}

export function filterInventory(items: readonly InvItem[], category: string): InvItem[] {
  return category === "all" ? [...items] : items.filter((i) => i.category === category);
}

/** 5×4 固定格子：不足补空位（渲染空槽用） */
export function slotsOf(items: readonly InvItem[], size = 20): (InvItem | null)[] {
  const out: (InvItem | null)[] = items.slice(0, size);
  while (out.length < size) out.push(null);
  return out;
}

export function heartsOf(affinity: number): number {
  return Math.max(0, Math.min(10, Math.floor(affinity / 10)));
}

/** 当前场景里可互动的 NPC（不含自己），带好感/今日状态 */
export function nearbyNpcs(state: WorldState, actorId: string): NearbyNpc[] {
  const today = dayKey(state);
  const out: NearbyNpc[] = [];
  for (const id of state.room.scene.presentIds) {
    if (id === actorId) continue;
    const entity = state.entities[id];
    if (!entity || entity.kind !== "npc") continue;
    const affinity = numAttr(state, id, "affinity");
    const knownRaw = strAttr(state, id, "gift_known");
    const knownGifts = knownRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .flatMap((entry) => {
        const [itemId, taste] = entry.split(":");
        return itemId && taste && TASTE_LABEL[taste as Taste] ? [{ itemId, taste: taste as Taste }] : [];
      });
    out.push({
      id,
      name: entity.name,
      affinity,
      hearts: heartsOf(affinity),
      talkedToday: strAttr(state, id, "talked_day") === today,
      giftedToday: strAttr(state, id, "gifted_day") === today,
      knownGifts,
    });
  }
  return out;
}

export function moneyOf(state: WorldState, actorId: string): number {
  return numAttr(state, actorId, "money");
}
