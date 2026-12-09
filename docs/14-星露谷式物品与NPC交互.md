# 星露谷式物品栏与 NPC 互动（融合方案）

> 目标：把《星露谷物语》的两块体验融进校园 AI 文字游戏——**物品栏/物品流转**与**和 NPC 的日常互动（送礼、好感、每日问候）**；用生图模型产出一套**原创像素素材**（不提取任何星露谷原素材，避免版权问题）。
> 状态：P0 素材与数据已落地；P1 服务端模块、P2 前端 UI 已实现（见 §7 P2 行）（见 §7）。

## 1. 范围

| 做 | 不做（本轮） |
|---|---|
| 5×4 物品格 + 分类页签 + 金币 + 物品详情/悬浮提示 | 耕种、浇水、季节、体力条循环 |
| 物品从商店买入、持有、赠送、消耗（复用现有 `trade` 与 `holds` links） | 星露谷式农场地图/作物 |
| NPC 好感度（10 心）、每日首次聊天、每日一次送礼、礼物偏好 | 结婚/事件动画等长线系统 |
| 物品图标 + UI 图标（心/金币/礼物/对话气泡） | 直接使用星露谷美术资源（禁止） |

**不做新 op、不改引擎**：物品仍是 `kind:"item"` 实体 + `holds` 关系；赠送 = `entity.tombstone`（消耗）+ `attr.delta`（好感）+ `attr.set`（每日标记）；全部走 `Arbiter.apply`，由新模块 `social` 提议。

## 2. 素材（P0 已完成）

生图法：MiniMax 生图 → 纯品红背景色键抠图 → 32×32 像素图 → 2× 最近邻放大到 64×64 PNG（带透明通道），放进 `apps/web/public/`。

| 资源 | 位置 |
|---|---|
| 物品图标 8 个 | `apps/web/public/items/{coffee,water,bread,print,notebook,pen,flower,gift}.png` |
| UI 图标 6 个 | `apps/web/public/ui/{heart_full,heart_empty,coin,bow,bubble,star}.png` |
| 设计参考（整屏 mockup） | `docs/assets/valley/inventory-mockup.png`（仅参考，不直接当背景拉伸） |

设计参考：![inventory mockup](../assets/valley/inventory-mockup.jpg)

物品图标预览：`coffee.png` / `flower.png` / `gift.png` 等（见 `apps/web/public/items/`）。

配色沿用现有像素主题（`apps/web/src/pixel-game.css`）：`--px-panel #fffaee`、`--px-ink #3d2f1a`、`--px-accent #e8843c`、`--px-yellow #ffcf5c`。

## 3. 数据模型（P0 已完成）

**物品目录（唯一内容源）**：`content/items/catalog.json`

```json
{ "id": "coffee", "name": "速溶咖啡", "category": "drink", "icon": "/items/coffee.png",
  "price": 8, "description": "…", "giftTaste": "liked" }
```

- `category`：`drink` / `food` / `stationery` / `gift`，对应物品栏页签；
- `giftTaste`：默认礼物偏好（`loved` / `liked` / `neutral` / `disliked` / `hated`）；NPC 特例在 `social` 模块的 `data/gift-preferences.json` 覆盖；
- 与商店对齐：`trade` 购买后物品实体 tags 为 `good:<id>`，前端据此匹配 catalog。

**属性**（`content/registry/attrs.json`，已加）：

| 键 | 范围 | 说明 |
|---|---|---|
| `affinity` | npc | 0–100 好感度，10 心 = 100；public，前端心形展示 |
| `gifted_day` | npc | 上次收礼的游戏日，secret，用于每日一次限制 |
| `talked_day` | npc | 上次首次聊天的游戏日，secret |

**NPC 偏好**：`content/modules/social/data/gift-preferences.json`（P1 落地），按 NPC id 覆盖 loved/liked/disliked/hated 列表，其余走 catalog 默认 taste。

## 4. 服务端：`social` 模块（P1）

无新端点、无契约变更：沿用 `/turns` 的自然语言入口，模块 `intent` 在 LLM 之前命中并把结果作为 `facts`/`proposals` 返回。

`manifest.json`：

```json
{ "id": "social", "capabilities": {
  "intents": ["social.gift", "social.talk"],
  "tools": ["social.gift", "social.talk"],
  "keywords": ["送", "礼物", "聊天", "聊聊", "好感"] } }
```

行为：

1. **`social.gift`**
   - 解析「把/送 + 物品名 + 给 + NPC 名」；NPC 必须在当前场景 `presentIds` 中，物品必须由玩家 `holds` 持有（tags `good:<id>` 匹配 catalog）；
   - 一个 NPC 每天只能收一次礼（`gifted_day === 今日` 拒绝）；
   - 好感变化：`loved +15 / liked +8 / neutral +3 / disliked -5 / hated -10`（`gift-preferences.json` 覆盖 catalog）；
   - proposals：商品 `entity.tombstone`（消耗）、NPC `attr.delta affinity`、NPC `attr.set gifted_day`；
   - `facts` 给出**确定性反应文案**（内容数据，不调 LLM），例如 loved：「她愣了一下，把花挪到窗台边，说这个位置下午有太阳。」
2. **`social.talk`**
   - 命中「和X聊天/找X说话」；NPC 必须在场；
   - 每日首次 +2 好感（`talked_day` 校验），之后当日不再加；
   - proposals：`attr.delta affinity`（仅首次）+ `attr.set talked_day`；`facts` 给一句招呼。
3. **`view`**：可选输出 `ui.lists`（NPC 好感条/今日可互动），供后续 UI 用。

测试点（`content/modules/social/social.test.ts`）：送礼成功/品味分档/每日一次/NPC 不在场/物品不在手/好感上限截断/纯函数解析不误伤；断言 Proposal 与 attrs，不断言自由文案。

## 5. 前端 UI（P2）

组件与集成点：

| 组件 | 位置 | 职责 |
|---|---|---|
| `InventoryPanel.tsx` | `apps/web/src/` | 5×4 物品格、分类页签、金币、悬浮 tooltip、右侧物品详情、`赠送` 按钮 |
| `NpcInteractPanel.tsx` | 同上 | 点击在场 NPC 出现：头像占位 + 名字 + 10 心好感 + `聊天` / `送礼物` / `查看` |
| `inventory.ts` | 同上 | 纯函数：`state → InventoryItem[]`（`holds` links + `tags good:<id>` + catalog 合并、按 id 堆叠计数、分类过滤），单测覆盖 |
| CSS | `pixel-game.css` 追加 `.px-inv-*` | 像素边框/槽位/心形，不使用生成图做拉伸背景 |

交互：

- 顶栏/快捷键 `I` 或 `Tab` 打开物品栏；`Esc` 关闭；
- 物品格点击选中 → 详情面板；`赠送` → NPC 选择（仅在场）→ 通过现有发送链路提交「把{物品}送给{名字}」（`/turns`，模块 intent 命中，同 ChatPanel 发送逻辑）；
- NPC 互动：`SceneStage` 的在场 NPC 增加点击 → 打开 `NpcInteractPanel`；`聊天` 复用现有 target 对话（`onSend({id,name})`），`送礼物` 打开物品栏的礼物模式；
- 金币显示读 `money` 属性（`/registry` 声明 + `/state` 值），心形按 `affinity` 取整（10 心）。

## 6. 与现有系统的关系

- **回合/契约**：无新 op、无新端点；`social` 与 `trade`/`investigate` 同为模块，失败不影响世界（Arbiter 原子批）；
- **对话**：送礼物/聊天走 `/turns`，LLM 仍负责叙事；模块只产确定性状态变更与 `facts`，避免模型改数值；
- **存档**：好感/每日标记在 attrs 里随 `EventLog` 重放；物品仍是实体 + links，天然进存档；
- **UI 一致性**：物品栏与现有 `ChatPanel`/地图同一套像素主题；不改契约、不改引擎。

## 7. 分阶段

| 阶段 | 内容 | 状态 |
|---|---|---|
| **P0** | 生图素材（8 物品 + 6 UI 图标）、`content/items/catalog.json`、商店补货、`affinity/gifted_day/talked_day` 属性、本方案文档 | ✅ 已完成 |
| **P1** | `content/modules/social`（manifest/module/gift-preferences/测试）+ `trade` 商店与 catalog 一致性检查 | ✅ 已完成（social 9 例 + 一致性 2 例） |
| **P2** | `InventoryPanel` + `NpcInteractPanel` + `inventory.ts` 纯函数与单测 + CSS + 快捷键 + `POST /rooms/:id/social/:action`（3.12.0） | ✅ 已完成 |
| **P3** | 打磨：物品堆叠/拖拽/热键栏、NPC 头像、礼物反馈动画、图鉴联动 | 后续 |

## 8. 验收

```bash
npm run typecheck
npm run check:contract
npx vitest run content/modules/social apps/web/src/inventory.test.ts
npm test        # Windows 下需临时叠加 #157 的引擎 fsync 修复
npm run build:web
```

视觉走查：打开物品栏（I）→ 分类切换 → 悬浮提示 → 选中礼物 → 赠送给在场 NPC → 好感心形 +1~2 颗（loved）→ 当日再送被拒；NPC 互动面板显示 10 心与今日状态。

## 9. 风险与取舍

1. **版权**：不使用任何星露谷原素材；生图产出为原创、仅参考其“像素 + 暖色 + 物品格”的通用形态；
2. **文案确定性**：礼物反应走内容数据，不调 LLM，保证可测试与成本可预期；玩家对话仍由 LLM 叙事；
3. **双份商品数据**：`catalog.json` 与 `trade/data/shops.json` 需保持 id/价格一致，P1 加一个一致性测试（读两文件对齐校验）；
4. **每日限制的“日”**：按 `ctx.clock.day` 字符串记录，跨天自然解除；不引入新 op；
5. **UI 性能**：物品数（20 格）与 NPC 数很小，纯前端过滤无需虚拟列表。