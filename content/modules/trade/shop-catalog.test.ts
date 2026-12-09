/**
 * 商店与物品目录一致性：商店里卖的东西必须在 content/items/catalog.json 里，
 * 且 id/名称/价格一致（物品栏靠 catalog 渲染，价格以目录为准）。
 */
import { describe, expect, it } from "vitest";
import shopsJson from "./data/shops.json" with { type: "json" };
import catalogJson from "../../items/catalog.json" with { type: "json" };

interface ShopGood {
  id: string;
  name: string;
  price: number;
  stock: number;
}

const ITEMS = (catalogJson as { items: { id: string; name: string; price: number }[] }).items;
const BY_ID = new Map(ITEMS.map((i) => [i.id, i]));

describe("shop ↔ items 目录一致性", () => {
  it("每个商品都能在目录里找到，且名称/价格一致", () => {
    for (const shop of (shopsJson as { shops: { id: string; goods: ShopGood[] }[] }).shops) {
      for (const good of shop.goods) {
        const item = BY_ID.get(good.id);
        expect(item, `${shop.id}/${good.id} 不在 items/catalog.json`).toBeTruthy();
        expect(item!.name).toBe(good.name);
        expect(item!.price).toBe(good.price);
      }
    }
  });

  it("目录里的物品都有可用的图标路径与礼物口味", () => {
    for (const item of ITEMS as unknown as { id: string; icon: string; giftTaste: string }[]) {
      expect(item.icon).toMatch(/^\/items\/[a-z0-9-]+\.png$/);
      expect(["loved", "liked", "neutral", "disliked", "hated"]).toContain(item.giftTaste);
    }
  });
});
