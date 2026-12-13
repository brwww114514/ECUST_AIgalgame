# 提示词版本变更记录

`PROMPT_VERSION` 是 KV 缓存前缀的一部分：**改提示词必须 bump**（AGENTS.md §4.5、docs/07 §4）。
本文件只追加，不覆盖；更早版本以 `version.ts` 与各提示词文件首部标注为准。

| 版本 | 日期 | 改了什么 | 为什么 |
|---|---|---|---|
| `2026-11-18.1` | 2026-11-18 | `turn.prompt.ts`：S1 硬规则增「只有在场者能说话/行动，不得替不在场者回答」；S7/S8 在多 NPC 场景按人分段并标 NPC 名（`林静（NPC）还记得…`）；`00-world-system.md` 增规则 10。 | issue #20 / #21：多 NPC 场景原先把 owner 退回玩家，两个 NPC 的私忆都不注入；模型还会替不在场者说话。 |
| `2026-11-17.3` | 2026-11-17 | S1 增「推进优先」硬规则（同场景第二次观察必须给新细节）。 | 模型重复描写环境、回合不推进。 |

## 2026-11-22.1（sim-v2：作者注 / 关键词世界设定）

- `buildTurnPrompt` 新增可选 `authorNote`（稳定前缀，单独成段）与 `worldInfo`（按当前输入/地点/在场者命中的世界设定条目，固定顺序）。
- 内容来自 `content/lorebook.json`（`apps/server/src/lorebook.ts` 读取与匹配）；缺文件时两段都不出现，提示词与旧版逐字节一致（除版本号）。
- 只影响“给 LLM 看什么”，不新增 op、不让 LLM 直接写状态；所有结果仍走 Proposal → Arbiter。
- 改动提示词前缀，按规则 bump `PROMPT_VERSION` 到 `2026-11-22.1`。

## 2026-11-24.1
- 群聊 NPC 提示词：玩家没接话的 auto 回合允许主动开口，并要求 broadcast；随 PR #153 试玩反馈一起改。

## 2026-12-11.1（NpcAgent 结构化剧情段）

- `packages/engine/src/v2/npc-agent.ts`：新增 engine/v2 内部 `NpcStoryView`（不进 shared 契约）；`NpcPromptArgs.story` / `NpcAgentDeps.story`；`buildNpcPrompt` 在静态协议之后追加独立【剧情】段（基础 / 人物背景 / 知道的 / 只怀疑的 / 不知道的 / 不能主动说 / 亲历见证），不再把剧情塞进 `worldInfo.entries`。
- 短篇《空白页》的 `episodeKnowledge` 改为返回内容层 `EpisodeStoryView`；`apps/server/src/episode-story.ts` 用显式白名单映射。全局 lorebook/authorNote 仍走 `worldInfoFor`，不再被 `episodeWorldInfo(...) ?? worldInfoFor(...)` 短路替换。
- 提示词结构变化，`CONVERSATION_PROMPT_VERSION` `2026-11-24.1` → `2026-12-11.1`。

## 2026-12-11.2

- 修复 `2026-12-11.1` 回归：`storyPromptLines` 的【剧情·你知道但不能主动说】段补回固定约束“这些内容只影响你的反应；被问到时也不要确认或转述。若档案已经公开，只谈玩家能核验的那份档案。”，位于标题之后、条目之前；无 withheld 时不出现该段。
- `CONVERSATION_PROMPT_VERSION` `2026-12-11.1` → `2026-12-11.2`。

## 2026-12-12（《闭架》逐 NPC 剧情视图接入，不 bump）

- `NpcAgent` 的 `story` 动态段改由 `content/story/closed-stacks/closed-stacks-knowledge.ts` 提供：只输出单个 NPC 合法知道的 premise/profile/known/suspects/unknown/withheld/witnessed，`secret` 永不注入，已解锁证词与已出示证据按原可见性恢复。
- 静态协议段与 `storyPromptLines` 模板未改，`CONVERSATION_PROMPT_VERSION` 保持 `2026-12-11.2`；版本号只跟踪提示词前缀，不因内容数据随存档变化而 bump。

## 2026-12-13.1（G1a 逐 NPC 事实/场景投影）

- `NpcAgent` 的 `NpcStoryView` 改为带来源的结构化行：`premise/known/suspects/unknown/withheld/witnessed` 都是 `{ text, source? }`；新增 `addresses`、`location`、`scene`、`memorySuppress`。
- `buildNpcPrompt` 在剧情段增加【你眼前的场景】；有剧情视图时不再叠加玩家视角 `sceneText`；当前地点用角色本人位置；在场者用角色自己的称呼且不显示底层 ActorId；旧 seed 的固定地点行按数据抑制。
- `content/story/closed-stacks/knowledge.json` 改为七名 NPC 的事实/来源/stance/activeWhen/discloseWhen/称呼/本人场景；`closed-stacks-knowledge.ts` 只做投影，不再按 step 回填 require。
- 提示词前缀变化，`CONVERSATION_PROMPT_VERSION` `2026-12-11.2` → `2026-12-13.1`。

## 2026-12-13.2（G1a 目标解析与记忆过滤收口）

- `buildNpcPrompt` 静态协议补一条 target 约束：只能写【在场者】中一位的称呼，不写自己/不在场者/数组/@所有人；无唯一直接问话时省略。
- `NpcAgent` 的 target 先按 ActorId、剧情全称呼、去括号短称呼做**唯一精确匹配**；未知/自指/重名/数组安全失败，不再静默落到“玩家”。
- 记忆改为结构化过滤：整条旧多行 seed 按内容精确删除；“故事核对”记忆要求 `story + closed_stacks + 核对` 标签且包含已交付证词正文；普通同词记忆保留。
- 提示词前缀变化，`CONVERSATION_PROMPT_VERSION` `2026-12-13.1` → `2026-12-13.2`。内容数据（knowledge.json）可随存档/阶段变化，不单独 bump。

## 2026-12-13.4（G1b 近期历史/隔离/去重）

- 近期历史改为会话内部字段并随快照持久化（最多 6 轮，逐接收者 Delivery），重启后可继续消费。
- 玩家原话、动作、系统 notice 分开渲染；notice 不再进入 `<player_input>`。
- 公开场景按 `utteranceId` 去多接收者副本；同文不同轮保留。
- 正式证词只在 `authoritative` 投影一次；措辞改为“已确认优先”，不宣称晚于全部历史。
- `CONVERSATION_PROMPT_VERSION` `2026-12-13.3` → `2026-12-13.4`；快照内部 version 1 → 2（v1 兼容）。

## 2026-12-13.3（G1a 复审：核对后权威顺序与 sandbox target 分流）

- `NpcStoryView` 增加 `authoritative`：从真实已提交/有效证词按任务顺序投影，放在【更早的对话】之后、【这一轮】之前，明确“晚于旧回避，旧表态不得覆盖”。
- 同一句自己的话若已进入带回合的真实历史，不再在记忆段重复；只删除这一份重复，不清空历史。
- 普通 sandbox 的 target 规则改回 ActorId；只有提供 `story` 的房间使用“在场者称呼”规则，避免无别名解析时误导模型。
- 旧档 seed 改为 7335306 冻结七人原文 + `认识/同一所学校/闭架` 标签与开局特征兜底，不再用当前角色文案重造。
- 提示词前缀变化，`CONVERSATION_PROMPT_VERSION` `2026-12-13.2` → `2026-12-13.3`；内容/存档变化不单独 bump。

## 2026-12-13.5（G1b 返工：收件者称呼冻结 / 按身份去重）

- 称呼来源变化：说话人、目标与系统 notice 改用收件者当时可知的称呼（投递时冻结的 `speakerLabel`/`targetLabel`），不再对所有收件人用真实姓名或裸 ActorId；旧副本按当前知识表重算。
- 历史身份过滤变化：【更早的对话】与记忆段按记忆记录 id（`memoryId`）关联同一次发言，不再按正文或截断到 500 字的文本比对；无 id 的旧副本不猜，保留两份。
- 同一存档、同一轮的 NPC 提示词内容与 `2026-12-13.4` 不同，按规则 bump `CONVERSATION_PROMPT_VERSION` `2026-12-13.4` → `2026-12-13.5`；模板文本未改，公开契约（13 op、`CONTRACT_VERSION 4.0.0`、事件/错误码、SSE）不变。

## 2026-12-13.6（G2 消息分层 / 简化回复协议 / 陈默样板）

- 请求结构变化：NPC 提示词拆成消息数组——`system`（固定协议，稳定前缀）→ `system`（动态可信：身份、在场者、地点、剧情投影、已确认事实、本轮情况与默认回复）→ `user` 数据（记忆、场景、更早的对话、本轮实际收到；最新玩家原文在最后一条 `user`）→ `assistant`（只放本人已提交台词）。世界设定关键词条目从固定段移到动态可信段。
- 输出协议简化：模型只输出 `kind`、`utterance.{content,action,mode?,target?,salience?}`、`mental`、`reason`；`id`、`speaker`、掩护动作、系统提示由程序生成；默认回复对象与说话方式由程序按本轮投递确定。
- 陈默样板：`knowledge.json` 的 `npc_closed_ma` 新增 `persona`（性格/关系/语气/压力 + 直问/旁听边界），渲染为【剧情·你的人物设定】与【剧情·本轮行为边界】。
- `CONVERSATION_PROMPT_VERSION` `2026-12-13.5` → `2026-12-13.6`；仍是每个 NPC 一次请求，公开契约不变。

## 2026-12-13.7（G2 复审 A：非公开输入的回复封顶 / 投递边界）

- 固定协议新增一条：收到私信/悄悄话/暗号（非公开）时，只能沿用同一说话方式回给原说话人；改成公开、换目标或换方式会被拒绝，整轮沉默。
- 【本轮默认回复】对非公开输入改为封顶说明（同方式、同对象、不换通道），不再写“要换对象或方式才显式写 target/mode”的通用提示。
- 门禁修复：个人回复方式此前只是默认值而非上限，模型显式 `broadcast` 可把私信答案公开；现在非公开输入的回复严格封顶，不回退公开。
- 模型两处 `speaker`（外层与 `utterance` 内层）任一伪造都会沉默；sandbox 私信目标必须是存在且有效的对象，玩家入口权限不变。
- 提示词前缀变化，`CONVERSATION_PROMPT_VERSION` `2026-12-13.6` → `2026-12-13.7`。

## 2026-12-13.8（G2-B 陈默五态投影 / 安全动机 / 事实来源边界）

- 陈默 persona 改为数据驱动的五态投影：正式披露（证词已交付）> 部分披露（刷卡记录已出示）> 普通交流；普通态含“引导”行为（基于可说事实给可追问方向），正式态含“后续追问”行为（不改口、不加新细节）。条件只看已提交可信状态（`story_testimony`/`story_known_evidence`），不按关键词或玩家进度判定；部分/正式态在生产里只由真实提交触发，未提交前用纯投影测试预演。
- `cast.goal` 不再直灌提示：`story.json` 每个 NPC 增加安全的 `motive` 投影，陈默的阶段动机在 `knowledge.json` 的 `motives`（before/partial/after），按阶段切换；剧本 `goal` 保留为真源，不进入提示词。
- 固定协议新增事实来源边界：台词、语气和动作可自由发挥；目击经过、人物、物证、单据/手续和时间线必须来自可信信息或已交付内容，不凭空要账本/物证，不编新手续；旁听不替答、不抢话。
- 说明：对话重试只在截断/格式错误时发生，且 `retryMaxTokens` 与 `maxTokens` 相等（均 1600）时网关实发 `max_tokens` 不变；不得据此宣称“加大预算”。本次未改预算、重试次数或路由。
- `CONVERSATION_PROMPT_VERSION` `2026-12-13.7` → `2026-12-13.8`。

## 2026-12-13.9（G2-B 返工：五种行为投影 / 事实来源收紧）

- 陈默 persona 改为两维组合的五种可观察行为：普通（自然交流，不提前承认也不硬否认）、引导（当前调查目标匹配时才给可追问方向，只换策略不据此给新知识）、部分披露（只出示刷卡记录，不等于授权承认持卡/借卡/进侧门）、当轮正式披露（仅有类型化预演输入时可表达许可内事实，不冒充已交付）、已交付后追问（只基于已交付证词，不再否认）。求值顺序：已交付后追问 > 当轮正式 > 部分 > 引导 > 普通；“已交付”不因旧证据/旧许可退回。
- 数据事实修正：`ev_card_record` 只证明 17:25 一张学生助理校园卡刷开侧门，不证明持有人/刷卡人/目的；部分披露不再写“卡是你的/可以承认借卡”。
- 事实来源收紧：行动路线、持续时长、在场目击者、经手人、精确时刻不能自由发挥；引用事实按原文，不换算/补充；旁听复述说明是谁说的，不把猜测或历史台词当事实。
- 提示词版本 `2026-12-13.8` → `2026-12-13.9`。

## 2026-12-13.10（G2-B 复审：作用域许可 / 事实来源再收紧）

- 当轮正式许可改为作用域预演：当前任务、本人、对应证词（ts_ma_card）与本轮直问目标全部匹配才成立；开局/错误任务/错误人/错误证词/旁听/已交付都拿不到许可；许可输入只有 id，不接收任意文本，路由不暴露，不写状态/事件/SSE。
- 许可从剧本真源投影“必说（证词原文）/可说（本人可确认事实）”，作为独立段落放在行为边界之后、已交付权威段之前；权威段只表示“已交付”，不冒充本轮许可。
- 有许可时排除 ma_withheld_private 对同一事实的回避（其他无关限制保留）；已交付后追问按“本人陈述/未指名佐证/已独立证实”区分，不再把室友佐证说成具体谁在场。
- `ma_share_dorm` 收紧为“17:50 已回宿舍”（source=self），普通/引导/部分阶段不再下发未指名室友佐证；引导只换策略、保留追问空间。
- 新增 buildNpcMessages 全段落对照、许可作用域反例、空白返回连续两次诊断（首次/重试 max_tokens、reason、committed、同 ID 重放不新增调用）。
- 提示词版本 `2026-12-13.9` → `2026-12-13.10`。
