/**
 * 星露谷式物品栏（P2）：5×4 格 + 分类页签 + 金币 + 物品详情 + 赠送。
 * 纯渲染；数据由 inventory.ts 从 /state 派生，动作经 onGift 交给上层（走 /turns）。
 */
import { useEffect, useMemo, useState } from "react";
import type { WorldState } from "../../../packages/shared/src/contract/types.ts";
import {
  CATEGORIES,
  TASTE_LABEL,
  filterInventory,
  inventoryOf,
  moneyOf,
  slotsOf,
  type InvItem,
  type NearbyNpc,
} from "./inventory.ts";

export interface InventoryPanelProps {
  state: WorldState;
  actorId: string;
  npcs: readonly NearbyNpc[];
  onGift: (item: InvItem, npc: NearbyNpc) => void;
  onClose: () => void;
  busy?: boolean;
}

export default function InventoryPanel({ state, actorId, npcs, onGift, onClose, busy }: InventoryPanelProps) {
  const [category, setCategory] = useState("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [targetNpcId, setTargetNpcId] = useState<string | null>(npcs[0]?.id ?? null);

  const items = useMemo(() => inventoryOf(state, actorId), [state, actorId]);
  const filtered = useMemo(() => filterInventory(items, category), [items, category]);
  const slots = slotsOf(filtered);
  const selected = items.find((i) => i.id === selectedId) ?? null;
  const targetNpc = npcs.find((n) => n.id === targetNpcId) ?? npcs[0] ?? null;

  useEffect(() => {
    if (category !== "all" && !CATEGORIES.some((c) => c.id === category)) setCategory("all");
  }, [category]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const tab = (id: string, label: string, count: number) => (
    <button
      key={id}
      type="button"
      className={`px-inv-tab${category === id ? " active" : ""}`}
      onClick={() => setCategory(id)}
    >
      {label}
      <span className="px-inv-tab-count">{count}</span>
    </button>
  );

  return (
    <div className="px-inv-overlay" role="dialog" aria-label="物品栏">
      <div className="px-inv-panel">
        <div className="px-inv-head">
          <span className="px-inv-title">背包</span>
          <span className="px-inv-money">
            <img src="/ui/coin.png" alt="" />
            {moneyOf(state, actorId)}
          </span>
          <button type="button" className="px-inv-close" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>

        <div className="px-inv-tabs">
          {tab("all", "全部", items.length)}
          {CATEGORIES.map((c) => tab(c.id, c.name, items.filter((i) => i.category === c.id).length))}
        </div>

        <div className="px-inv-body">
          <div className="px-inv-grid" role="grid" aria-label="物品格">
            {slots.map((item, idx) => (
              <button
                key={item?.id ?? `empty-${idx}`}
                type="button"
                role="gridcell"
                className={`px-inv-slot${item ? "" : " empty"}${selected?.id === item?.id ? " selected" : ""}`}
                onClick={() => item && setSelectedId(item.id)}
                disabled={!item}
                title={item ? `${item.name} ×${item.count}` : ""}
              >
                {item && (
                  <>
                    <img className="px-inv-icon" src={item.icon} alt={item.name} draggable={false} />
                    {item.count > 1 && <span className="px-inv-count">{item.count}</span>}
                  </>
                )}
              </button>
            ))}
          </div>

          <div className="px-inv-detail">
            {selected ? (
              <>
                <div className="px-inv-detail-head">
                  <img className="px-inv-detail-icon" src={selected.icon} alt="" />
                  <div>
                    <div className="px-inv-detail-name">{selected.name}</div>
                    <div className="px-inv-detail-meta">
                      {CATEGORIES.find((c) => c.id === selected.category)?.name ?? "物品"} · {selected.price > 0 ? `${selected.price} 元` : "非卖品"}
                    </div>
                  </div>
                </div>
                <p className="px-inv-desc">{selected.description}</p>
                <p className="px-inv-taste">
                  礼物评价：{TASTE_LABEL[selected.giftTaste]}
                  {npcs.length > 0 && targetNpc ? "" : "（附近没有人可以送）"}
                </p>
                {npcs.length > 0 && (
                  <div className="px-inv-targets">
                    {npcs.map((n) => (
                      <button
                        key={n.id}
                        type="button"
                        className={`px-inv-chip${targetNpc?.id === n.id ? " active" : ""}`}
                        onClick={() => setTargetNpcId(n.id)}
                        title={`好感度 ${n.affinity}/100${n.giftedToday ? " · 今天已收过礼" : ""}`}
                      >
                        {n.name}
                        <img src={n.hearts > 0 ? "/ui/heart_full.png" : "/ui/heart_empty.png"} alt="" />
                        {n.hearts}
                      </button>
                    ))}
                  </div>
                )}
                {targetNpc && (() => {
                  const known = targetNpc.knownGifts.find((g) => g.itemId === selected.id);
                  return known ? (
                    <p className="px-inv-known">你记得：{targetNpc.name} {TASTE_LABEL[known.taste]}这个。</p>
                  ) : null;
                })()}                <button
                  type="button"
                  className="px-inv-give"
                  disabled={!targetNpc || busy || targetNpc.giftedToday}
                  onClick={() => targetNpc && onGift(selected, targetNpc)}
                >
                  {!targetNpc ? "附近没有人" : targetNpc.giftedToday ? "今天已送过" : `送给${targetNpc.name}`}
                </button>
              </>
            ) : (
              <div className="px-inv-hint">选中一件物品，看看要不要送给谁。</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
