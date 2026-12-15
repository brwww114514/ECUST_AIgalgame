# 更新日志

## 未发布 — 闭架 G5a-2（t4/t5 对话推进与 t6 无 NPC 显式推理）

- 新增 t4（老许/校医院）与 t5（顾青/教学楼）步骤判定 profile，复用严格 `decodeT12Answers`、`verdict`/`complete` 题形与 0.60/0.50 阈值，自动与显式同一题面/上下文/转移；t4 认可询问门锁/钥匙不匹配或法医对伤情/能否自己锁门的判断，区分求证“她能自己锁门吗”与断言“她肯定能自己锁门”，只问死亡时间/泛问法医不算；t5 认可追问配钥匙/登记字迹或部门钥匙使用/登记规则，不要求先说动机，纯动机“你为什么要私配钥匙”不算；题面不泄正式证词原句。
- t4 任务提示与失败提示改为指向验伤/能否自锁，不预告结论；老许新增未许可引导 `bai_guide_time`，只问死亡时间时不编造、可请其改问伤情或能否自锁，仍保留“不凭口供定案”等旧投影与 G1a 断言。
- 新增 `content/story/closed-stacks/closed-stacks-t6-reasoning.ts`：t6 走显式无目标推理，认可补录或合理质疑捐赠来源之一，拒绝纯复述/无依据指认/单独“少的那本是谁偷的”；上下文无 target/历史/NPC，不调 NPC、不写 NPC 许可或记忆、不写 testimony/known_evidence；显式 `/story/verify` 新增 t6 分支，需 `storyJudge`，沿用 v1 回执/重放/改文 409，接受只写玩家记忆与 step/证据。t6 reveal 与 `ev_donation_gap` 移除“旧书市场有人见过”提前泄露（t7 不变）。
- 自动 t4/t5 复用 G5a-1 的 profile 链路：真实公开直问、pending、一次 Jev、EventLog prior/state 复核、complete 才挂正式许可、受限写原子终批（逐字台词+step/证据/证词/双方记忆+v2 自动成功记录）；`g4B2` 单独仍只消费 t3，默认关闭与配置面不变。旧 t1/t2 v1、t3 v2、自动 v2 记录跨步骤可读，显式/自动交错不重复推进/发奖。
- 新增 `closed-stacks-g5a2.fixture.ts`、`closed-stacks-g5a2.test.ts`、`closed-stacks-g5a2-edge.test.ts`，覆盖真实 t1→t7 新房链路、t3 显式重启旧档→t4 显式→t5 自动→t6 显式、t3 自动记录后 t4 显式、t4/t5 显式缺证/错对象/坏包/超时/语义拒绝/重放、t4 自动输入与输出审核阻断/坏包 pending/最终 append 失败重试零新判定、t6 缺证/错对象/坏包/纯复述/只问谁偷拒绝与只写玩家记忆、无 NPC 许可/记忆、`/story` 提示与道具可达；同步更新 `closed-stacks-step-judge.test.ts`、`closed-stacks.test.ts` 的 profile/题面/上下文断言。
- 真实网关探针（本地 opt-in，不入库）：同一新房经真实 HTTP、业务 LLM 与 Jev 完成 t1→t7，并在 t4/t5/t6 前插入真实负例（死亡时间/“她肯定能自己锁门”/泛问法医、纯动机、纯复述/“少的那本是谁偷的”）与自然追问；13 项断言全部通过，Jev 12 次/模型 11 次（含 2 次环境自动 NPC 闲聊调用，非剧情调用）、0 错误、无重试；审核环境未配置独立审核器仍为 Noop；脱敏时窗 2026-12-14 23:30:58.603–23:31:26.155 +08:00，结果另存仓库外交付目录。
- 验证：`closed-stacks*`/`story-t3*`/`story-verify*` 52 文件 358 测试通过；全量双 worker 221 文件 1811 测试通过；`typecheck`、`check:contract`（10 项）、`g0-audit-probe --strict`（findings=0 notes=5）、`build:web`、`git diff --check` 均通过。未改 t3 冻结题面/阈值/历史/v2 回执、契约/13 op/事件/错误码、Web、静态提示词与版本；未 push/PR/部署/amend。

## 未发布 — 闭架 G5a-1 R1（t1/t2 实时判定响应严校验）

- 修复 t1/t2 实时判定松解码：`decodeT12Answers` 要求 `answers` 恰好 `verdict`/`complete`，`verdict` 为 `accept|reject` + 完整 `accept`/`reject` 有限 `[0,1]` 概率且和差 ≤0.01+eps、choice 为最大项；`complete` 必须为对象且 `noul` 有限 `[0,1]`；`type` 若存在须匹配、`confidence` 若存在须合法且不替代概率；缺项/多题/裸值/坏类型/越界/非法 type 一律 `invalid_response`，平局不推进，不再默补概率 1。
- 自动与显式双入口坏包：显式返回 409 `E_JEV_FORMAT retryable=true`、零事件/零回执/零剧情写入，同 ID 合法后继续；自动保留 pending、不落语义拒绝/成功消费记录与 progress，同 ID 409 零重复判定、新 ID 继续。显式/自动均将技术错误与语义拒绝分离。
- t1/t2 相关模型替身统一更新为真实网关形状（含 `scripts/g0-audit-probe.ts` 的 t1/t2 假响应），保留原业务断言；旧 v1/v2 回执兼容、t3 冻结题面/阈值、其余旧步与 legacy 解码器未改；同步修复 `closed-stacks-g5a1.test.ts` 末尾多余空行。
- 测试：纯解码边界覆盖 reviewer 两例异常包及缺项/多题/裸值/坏类型/和差/最大项/平局/confidence/type；自动/显式 HTTP 覆盖 t1、t2 坏包不授权不写剧情及 pending/同 ID 语义；全量闭架、全量、typecheck、check:contract、G0 strict、diff --check 通过；同新房真实网关自动 t1→t2→t3 到 t4 成功（3 次 Jev、4 次 NPC 模型调用，审核 Noop，无重试；时窗随交付报告脱敏记录）。未改 t3/旧步阈值/契约/Web/引擎/审核/网关，未 push/PR/部署/amend。

## 未发布 — 闭架 G5a-1（t1/t2 林静共享步骤判定与自动推进）

- 新增 `content/story/closed-stacks/closed-stacks-step-judge.ts`：t1/t2 复用既有显式核对 verdict/complete 题形与 0.60/0.50 阈值，t1 判定“死者身份或今晚值班安排（‘你值班吗’不算、不预知姓名）”，t2 判定“备用钥匙保管归属或案发时段使用领用（保管/领用分清、不预知刷卡人）”，t3 复用冻结 candidate 题面/阈值/转移不变；题面不泄周文英/古籍部/17:25 等答案。
- 自动与显式共用 `decideStep`、`stepJudgeInput`、同一上下文/解码/转移：说话人/目标安全称呼、地点、当前任务公开证据、本人已交付证词、最多 3 轮公开历史与本句原文；每次至多一次 Jev。`closed-stacks-knowledge` 的正式许可候选允许无 persona 的 NPC 在 preview 精确匹配时生成，陈默 t3 阶段/投影不变。
- 服务端 t3 专用链路按 step profile 通用化（prior/batch/auto-plan/auto-progress/adapter/bridge，旧 t3 导出保留包装）；`g4C2b` 下 t1/t2/t3 共享 pending→一次判定→复核→许可/逐字交付→原子终批+v2 成功回执；`g4B2` 单独仍只消费 t3；默认关闭不变；自动/v2 记录格式与键算法不变，旧 v1/v2 显式与自动记录跨步骤可读。
- 显式 `/story/verify` t1/t2 共享新判定与 prior/autoProgressHistoryError 检查，继续写 v1 回执（accepted/rejected/incomplete 与既有 facts）；t3 继续 v2；显式与自动交错不重复推进/发奖，旧 ID 同原文重放零判定零写入，改文 409，旧步新 ID 由 preflight 拒绝。
- 新增 `closed-stacks-step-judge.test.ts`、`closed-stacks-g5a1.test.ts`、`closed-stacks-g5a1-explicit.test.ts`；覆盖工作证/钥匙板真实检查路径、t1→t2 自动逐字交付与 t2→t3 样板、显式/自动交错、跨步骤重放、缺证/私语/广播/错对象/否定/关键词/未审核不触发、Jev 超时 pending、占位/终批 append 失败、带快照/无快照重启、并发、审核拒绝、改写、沉默、默认关闭与仅 g4B2、六名其他 NPC 知识投影不含林静证词。
- 验证：定向与全量双 worker、`typecheck`、`check:contract`、`git diff --check`；真实模型探针经游戏 HTTP 路由走业务 LLM/Jev 网关完成 t1/t2 显式正反例与自动 t1→t2 推进（结果见交付报告；环境未配置独立审核，审核为 Noop，未改审核/网关/密钥）。`CONVERSATION_PROMPT_VERSION`/`CONTRACT_VERSION`/13 op/事件/错误码/Web 未改；未 push/PR/部署/amend。

## 未发布 — 闭架 G3.2b-C6-R1（同轮第三人公开插话不丢整轮）

- 修复 `story-t3-bridge`：最近一轮中，同回合已验证的其他在场 active NPC 公开 `broadcast` / 公开 `addressed` 插话不再以 `other_speaker` 清空整轮；其投递/Memory 只作为提交完整性证据，不进入 Jev 语境。
- 新增按 `speaker + utteranceId` 分组逐副本校验：参与者、公开通道、受众、调用目标、正文一致、长度、memoryId、memory owner、同房同 cause、seq 晚于玩家、与 EventLog 一一对应；私聊/混模式、自收或仅 action/notice、广播空正文、丢玩家正文、未知/重复收件人、伪造/缺记忆、重复/冲突副本、墓碑/非 NPC/陌生说话人、跨 cause/轮次、额外记忆均 fail-closed。`validateCommitInterval` 的 expected/last 扩到验证过的第三人 dialogue，原有回执/换场/非租约间隔屏障与 C2b 紧邻规则不变。
- Jev 仍只收到玩家原话与陈默合法回答两行，`earlier=[]`；第三人正文、标签、动作、notice、私有元数据与进度不进入序列化 body。
- 测试：真实 `createApp`/`registerRoutes`/`FileStore` + 受控 LLM 多人投递，红测在旧代码上 `other_speaker`/wire latest 缺失，修复后 latest 精确两行；覆盖广播/定向、正反序、私聊、重复/内容冲突/缺记忆/陌生说话人，以及真实 `OpenRouterDecisionsClient` + 虚拟 key/fetch 的序列化 body。另跑全闭架、全量、typecheck、contract、G0、diff --check。未改题面/阈值/Web/协议/引擎/其他任务，未用真实模型/网关，未进入 G4，未 push/PR/部署/amend。

## 未发布 — 闭架 G3.2b-C5（Web 显式核对结果消费、原稿保护与手动重试）

- Web `story-api` 的 `StorySubmit` 增加可选 `result` 五态（complete/partial/unchanged/clarify/conflict），保留无 result 的 v1 包（含旧 t3 回执）与 inspect/ending；新增带 HTTP 状态的 `StoryApiError`，把 409 房间忙与 409 前置失败区分开。
- 新增 `story-verify` 纯协调层：身份/房间/步骤/目标/原文组成逻辑快照；只有“技术未确认且同一草稿”复用 clientTurnId，改文/改人/换步/换房/已确认语义（含拒绝）都换新 ID；同步双击闸门；`accepted` 只有 complete 可为 true，坏成功包不推进、不清稿；按 HTTP/code/retryable 分类技术失败与确定失败，不把所有 409 同类；只有 complete（或 v1 accepted）清原稿，partial/unchanged/clarify/conflict 保留原稿供继续核对。
- `useInvestigation` 改为显式核对状态机：一次逻辑提交快照与草稿分离，仅内存；技术失败/坏成功包保留完全相同的 request 和“重试上次核对”，确定失败释放并刷新权威视图；`OperationOwnership` 以操作 token + 代次隔离，写开始即失效更早 GET、成功再失效，同代本人 finally 无条件释放而旧操作不能解新锁；房间/身份/启用切换、卸载、旧 GET/POST/finally 不污染；过期 GET 的成功和错误都不落地；不读 localStorage、不推导私有点、不自动调用 Jev。
- `ChatPanel` 增加可访问的内联结果区（五态文案、replay 标注“上次结果”、partial 可继续核对、unchanged 不冒充错误、冲突中性、clarify 提醒说清对象），t3 提示改成“可以分次核对、普通聊天不判定、只有紧邻当前对象的一次公开直问可能作为追问上下文”，不再要求事实完整说全；`verifyActive` 时 contentless 不再遮挡输入；首发与重试统一用原始 request 对比点击时/完成时真实草稿（房间/身份/原步骤/实际 target/原文/选中对象），正常 complete 推进新步才清，partial 等保留；关闭核对模式不再隐式放弃，独立“放弃本次核对”保留输入且不自动 POST。
- 真实链路测试：`story-verify-server.test.ts` 用真实 Web `verifyStory`→拦截 fetch→`createApp/registerRoutes/FileStore` HTTP→受控 judge，服务端已提交 partial 后丢响应，同 ID 重放零 judge/零事件，新 ID 才补齐 complete；核对 body clientTurnId、回执/证词不重复、状态被实际消费；另用真实 GET 校验 investigation 结构、真实 inspect 响应消费。纯函数测试覆盖五态/坏包/v1、ID 复用与新 ID、操作所有权（deferred）/旧 token 不解新锁、GET/读写顺序、错误分类、原稿快照清空时机。
- 结构校验：`story-view-validate.ts` 校验 GET/verify 的 investigation 渲染必需结构（briefing、current 可为 null 的嵌套 props、evidence/showTo、verify/missing、endings、journal）；verify 成功必须有布尔 accepted，v1 仅允许省 result；坏包 phase unconfirmed/retryable true，同 ID 可手动重试并保留原稿。GET 刷新坏视图不落地；inspect/ending 共用 investigation 校验，ending 无 facts 的响应保持兼容。
- 验证：定向、`build:web`、全量单 worker、typecheck、contract、G0 strict、git diff --check。未改后端/契约/题面/引擎/其他玩法，未引入依赖，未用真实模型/网络，未 push/PR/部署/amend。UI 自动点测未做（无 jsdom），结果区/模式切换以类型/构建/纯状态机/真实 HTTP 覆盖并在交付说明。

## 未发布 — 闭架 G3.2b-C4（t3 旧判定/提示清理与 41 样本离线回归）

- t3 数据清理：移除“17:25 借卡 + 复本一起说”的旧 failHint/gateGroups/verify 语义；共享 schema 仍要求这些字段，故 t3 改为安全阶段提示并明确标注“非判定用途”。title/detail/clue/reason 改为从保卫处校园卡记录自然追问“为什么刷你的卡 / 进侧门做什么”，不要求先猜复本、逐字复述或同轮说全。gateReply、testimony、reveal、真相、已解锁证据及必要私有知识中的“复本”保留。
- legacy `verifyClosedStacks` 与 `buildVerifyQuestions` 对 t3 直接拒绝（E_PRECONDITION/显式异常），不再作为可调用旧判定退路；v1 旧存档重放、G3.1 纯函数历史对照、其他步骤旧判定与共享 schema 不变。
- `/story/verify` 的 schema 失败改为真实 400（此前空 text 返回 200 包裹错误），零判定/零回执。
- 离线 41 样本（`t3-cases.json` SHA256 `a8259db0...`) 用真实 createApp/FileStore/Arbiter、真实 /conversation、真实 OpenRouterDecisionsClient + 虚拟 key/fetch 跑完；T28 因 t2 yield + heldEvidence 在合法 t3 不可达，保留实际异常；T29/T30/T31/T32/T41 真实阻断；其余 35 例通过（5 例阻断 + 35 例通过 = 可适用 40/40），T28 单列不计入可适用口径；41 原始口径单列。
- 验证：定向、全量单 worker、typecheck、contract、G0 strict、git diff --check；详见外部报告。

## 未发布 — 闭架 G3.2b-C3-R1（定向复审：反馈与 v2 重放语义）

- `story-t3-feedback.ts` 改为只从持久化 `result/feedback` 派生历史语义：partial_a 只记“用卡关系”方向、partial_b 只记“进去做什么”方向，均明确“该次没有产生正式证词”并指向另一方向；不再把“借卡/侧门/刷卡”打包成已问，也不替陈默发言。conflict 改为“这次的说法和现有线索有冲突，请核对借卡双方和刷卡记录”，不含 NPC 否认。
- v2 回执重放不再一律返回 generic 提示：complete 只给已提交提示；partial/unchanged/clarify/conflict 用 `replay.result + replay.feedback` 与首次共用同一固定映射，按“该次核对”的历史语义返回原方向/安全反馈；investigation 仍按当前权威状态重算。partial 码缺失/错配不默认 A，只给中性提示。
- 共享 preflight 不再拼 `knownEvidence/background`；旧题资料移到 `oldVerifyMaterials`，只由旧 t1/t2/t4 分支构造，t3 候选分支不读旧题上下文。路由候选标签改用桥接常量。
- 补测试：真实 HTTP 的 A/B 先取后重复、X=reverse/deny prior=B、clarify、B hit/support miss；B→A 跨重启合齐；每种非 complete 结果同 ID 立即/覆盖后重放（含 t4）；complete 丢响应重启；真实旧 v1 accepted 批次；真实 /conversation 问卡→同原话 partial→紧接追问 wire、吃饭对照与纯 verify 无前文对照。旧全剧/回执/故障测试保留。
- 资料更正：41 条旧样本固定在 `t3-cases.json`，SHA256 `a8259db07f9a0dd9869d13b6e1165b735e6358aa50a2f4f3547cb1cb93328a6a`；T28 因 t2 yield 不适用。二者留待下段，非本次；未调真实 Jev、未改 Web/Jev 题面/剧情真相/引擎/t45。

## 未发布 — 闭架 G3.2b-C3（t3 单入口上线、v2 结果与桥接接线）

- `/story/verify` 统一改用 `inspectVerifyReceiptDetailed`：v1 accepted/rejected 保持原语义；v2 同 ID 重放返回原 `result` 与 `accepted`（只有 complete 为 true），不再走 C1 的“遇 v2 一律 409”窄接口。同 ID 改原文/目标/步骤仍 409，零 Jev、零写入；v1 重放响应不含 `result`，旧客户端忽略新字段即可。
- 从 `verifyClosedStacks` 抽出唯一共享 preflight（剧本、当前任务/非结局、玩家在场与地点、指定在场 active NPC、必需 heldEvidence 与 `showTo`、原话），先跑前置再按权威当前任务分支；只有 t3 且请求匹配才进入候选判定，其他任务保持旧问法与返回。
- t3 候选接线复用同一房间锁、`expectedSeq`、状态快照、EventLog 与真实 host 会话副本；`readT3BridgeSourceFrom` 不再二次 tryAcquire。C2b 桥接最多最近 1 轮（earlier 空），当前原话只在 state.utterance 出现一次；冻结 `decideCandidate` 一次 → `transitionCandidate` → `buildT3Batch`，无旧 context/fallback/自动重试/多 NPC 判定。模型只看到六键 state 与 A/B/X/support 四题。
- 仅一次 `Arbiter.apply(expectedSeq)`：partial 写点+末条 v2 回执；unchanged/clarify/conflict 只写回执保留点；complete 写 step t4、证据/证词、本人与陈默各一条记忆、非空点清空、末条回执；不额外拼 v1 回执。cause 为 `story.verify`，id 与构造时一致。失败保持原错误码/HTTP 语义，不落成拒绝回执。
- 响应 v2 增加可选 `result` 五枚举；partial/unchanged/clarify/conflict 的 facts 只由固定安全映射生成，不显示点编号/分数/谜底并明确“该次没有产生正式证词”；complete 首次保留 gateReply 与正式证词，重放只给已提交提示；非 complete 的 v2 重放用原 result/feedback 返回历史方向。`CONTRACT_VERSION` 保持 4.0.0（无新 op/Envelope/错误码，旧客户端可忽略可选字段；v2 回执与桥接是内部行为）。
- 验证：真实 `createApp`/`registerRoutes`/`FileStore`/`Arbiter` 的 t3 HTTP 测试覆盖 partial/complete、A→B、A/B 上下文、unchanged/clarify/conflict、v2 同 ID typed 重放、重启重放、改原文/目标/步骤、v1 旧 t3 回放、坏 points、无 judge/错误目标/房间锁/并发、timeout/unavailable/invalid、apply 失败重试、出站脱敏；另用真实 `OpenRouterDecisionsClient`+虚拟 key/fetch 拦截核对 wire 六键四题、单次调用与落库。受影响旧测试的 t3 替身按真实四题分派。定向、全量单 worker、typecheck、contract、G0 strict、diff --check。
- 尚未覆盖：T20/T24 之外 41 样本与 T28 不适用，整表与真实 Jev 留待后续分段；C4/C5/C6/G4 未进入。

## 未发布 — 闭架 G3.2b-C1（t3 私有进度、v2 回执与原子批次基础）

- 新增私有玩家属性 `story_t3_points`（plr string secret hidden 默认空，`writableBy:"story.verify"`）：只表示本人 t3 已取得单点（空/A/B），不代表证据已展示、NPC 记忆或当前话题；真实读值仅允许缺省/空/A/B，其他 `E_PRECONDITION`，不能兜底；旧档缺值按空。与回执同口径在所有玩家可读出口剥离。
- 新增 t3 专用回执 v2：键/作用域/指纹完全沿用 v1 派生与命名空间，另设 payload 版本；严格判别联合、≤512、step=t3、目标为剧本指定陈默、结果 complete/partial/unchanged/clarify/conflict，反馈码只能由结果与 partial 本轮新增单点派生，拒绝自由文本/概率/raw/证词/原话/无关字段。v1 读写固定不变，只给新 t3 构造器写 v2，单写不双写。
- t3 原子批次基础：partial 只能本人空→A/B 恰一次且与反馈一致；complete 由 A+B 当轮或跨轮合齐，非空时清空恰一次、原空不写点，复用原 `proposeAccepted` 业务提案，末条回执；unchanged/clarify/conflict 只写回执保留原点；历史重放按批次当时 `from` 与批次前序 EventLog 重建的 points 判断，漏清/错清/重复/夹带拒绝，不拿现在最新 points 否定旧 partial。
- C1-R1 修正 complete 证据重放：按 firstSeq 前真实 EventLog 重建本人/陈默的 step、points 与 `story_evidence`/`story_known_evidence`/`story_testimony`，用剧本 `task.yield`/`requires`/`testimony.id` 和真实 `mergeIds` 计算合并结果；原值有变化必须恰一条符合 owner/key/真实 from/精确 to 的 `attr.changed`，原值已足且不变必须零条。缺历史、漏旧 ID、重复、错人、伪造 from、无变化多写、夹带其他 ID、后续补写都不能救旧批次，一律 conflict。
- 旧 `/story/verify` 窄接口只要本人已有 t3 v2 回执就安全 409（不论 clientTurnId），不把 v2 partial 当 rejected/accepted；C1 路由还不消费 v2，C3 再接完整结果接口。回滚注意：新档含新键时需恢复匹配的数据/代码版本，不声称旧二进制能安全处理新请求。`CONTRACT_VERSION 4.0.0`、13 op、Jev 调用时机、审核、SSE、玩法与时钟不变。
- 验证：真实 createApp/FileStore/Arbiter 的 t3 points/v2 批次、A/B/AB、重复/冲突保留、重启/覆盖历史重放、改原文/目标/步骤、损坏值、异常批次、失败回滚与 v1/v2 同房隔离；C1-R1 另覆盖删三类证据之一/全部、三类之一/全部已存在、旧值保留、重启/后续变化、漏旧/夹带/伪造 from/错人/重复以及后续补写不能救旧批次。定向、全量单 worker、typecheck、contract、G0 strict、diff --check。

## 未发布 — 闭架 G3.2a（显式核对回执与重放）

- `/story/verify` 的幂等从“任意同 cause 即成功”改为**私有回执 + 请求指纹**：键按入口/房间/认证角色/`clientTurnId` 分区，指纹覆盖版本、作用域、`step`、`target`（缺省 null）与 `text`。同 ID 同请求才 `replay:true`；同 ID 改原文/目标/步骤返回 409 `E_PRECONDITION`，零 Jev、零写入；同文本换新 ID 是新动作。
- 成功批次把剧情提案与回执放在同一次 Arbiter atomic apply；判定不通过/必需事实不全两类语义拒绝只写回执，不推进剧情、不写记忆、不发奖励。重放返回原 `accepted` 与固定反馈码语义，`investigation` 按当前权威状态重算，不重发奖励/证词/记忆。
- 新增私有玩家属性 `story_verify_receipt`（secret/hidden，≤512 字符，只存版本/作用域摘要/键摘要/指纹/步骤/结果类别/反馈码）；最后一张覆盖，历史从 EventLog 的 applied `attr.changed.to` 重建。无回执旧档正常；旧 `verify_<room>_<id>` 成功缺指纹时 409 安全阻断。
- registry 新增可选 `writableBy` 字段，同一规则覆盖 `attr.set` / `attr.delta` / `entity.create`：只有声明的 `cause.type` 能写保留属性；旧 registry 不写该字段行为不变，未声明键仍 `E_ATTR_UNKNOWN`。`schemaVersion` 仍为 2，`CONTRACT_VERSION 4.0.0` 不变。
- 回执 cause 不再只做前缀判断：精确校验房间、规范前序号与时间字段，并要求首 seq=前序+1、整批连续、同房同发起者、回执唯一末条；accepted 必须恰有一次正确 step 推进、本人核对记忆与在场目标核对记忆，拒绝无关同批写入；rejected 只允许单条回执。
- `story.verify` 的记忆代写只允许本人，或 `cause.payload.target` 指向的**在场** NPC 的 private 核对记忆；离场 NPC、其他玩家与 public 记忆均拒绝。未放宽 story/tick 命名空间。
- 前置失败、未配置、超时、坏格式、存储失败不写语义回执，保留原错误码；提交成功但响应丢失可重放，提交前上游已调用但落库失败允许重试，可能重复计费。
- 出站统一剥离回执：`/state`、`/events`、`turn.patch.state/ops`、map/travel、conversation 投影与调试快照不返回回执值/键摘要/指纹；事件 cause 改用独立 `story.verify.v1:` 命名空间，不携带私有键。
- 验证：新增 G3.2a 真实 createApp/FileStore/Arbiter 成功、两类拒绝、覆盖后历史重放、重启、改请求 409、并发忙锁、跨房/权限、前置/技术/存储/seq 失败、旧 cause、伪造/坏回执与出站脱敏用例；G0 strict 的 `same-id-reject-replay` 转绿。13 op、`CONTRACT_VERSION 4.0.0`、Jev 调用时机、审核、SSE、玩法与时钟不变。

## 未发布 — 闭架 V2 G2（消息分层 / 简化回复协议 / 陈默样板）

- 陈默的预演许可仅解除同一证词关联的回避限制。直问和旁听按当轮投递分别渲染。本人历史用 JSON 记录已提交的发言、动作、模式、收件人称呼和轮次。格式错误重试仅补充格式指令，沿用原有次数与预算。

- **消息分层**：NPC 请求改为消息数组——固定协议进稳定 `system`，动态可信信息单独一条 `system`，记忆/场景/历史/本轮进 `user` 数据层（最新玩家原文在最后一条 `user`），`assistant` 只放本人已提交台词。仍是每个 NPC 一次调用。
- **简化回复协议**：`id`、`speaker`、掩护动作、系统提示由程序生成；默认回复对象与说话方式按本轮投递确定（直问沿用对方的方式，私信不会默认答成公开）；模型只选 `speak/think/silent`、台词、动作和确需的合法意图，不合法一律沉默。
- **陈默样板**：`npc_closed_ma` 新增性格/关系/语气/压力与直问/旁听边界，按已交付证词切换；只写行为描述，不含示范台词与答案。`CONVERSATION_PROMPT_VERSION` → `2026-12-13.6`。
- **G2 复审 A（投递边界与审核）**：非公开输入的回复封顶为“同方式回原说话人”，显式改公开/换人/换方式一律沉默、不回退公开；外层与 `utterance` 内层 `speaker` 任一伪造都拒绝。新增生产路由边界/审核用例（NPC 输出被拒、审核不可用、玩家输入拦截区分），提示词版本 → `2026-12-13.7`。
- **G2 复审 A 补正**：sandbox 私信的 NPC 收件人收紧为本房有效的角色（`plr`/`npc`），地点/物品/墓碑/不存在一律拒绝（此前只查 `active`，地点实体也能“收信”）；玩家入口权限不变。补私信→显式 broadcast 用例的重启同 ID 重放断言（零新增调用、拒绝内容无残留、下一轮真正向老赵发问）。
- **G2 复审 A 收尾**：NPC 私信收件人的身份真源改为本房 `state.entities`（必须存在、`active`、`plr`/`npc`），去掉“只凭在场名单放行”的回退；测试夹具补完整角色实体，新增“删实体但保留两份在场名单”的反例（`unknown_target`）。重启用例改为 `f = await restart(f, …)`，`finally` 只清理当前实例。
- **G2-B（五态与事实边界）**：陈默 persona 改为数据驱动五态投影（正式>部分>普通；引导/后续追问是行为描述），只看已提交的证词/出示证据；`cast.goal` 不再直灌，改用 `story.json` 的安全 `motive` 与陈默阶段动机；固定协议新增事实来源边界（目击/人物/物证/手续/时间线须有来源，不凭空索要账本/物证，旁听不替答/抢话）。提示词版本 → `2026-12-13.8`。
- **Sol 定向复审**：预演许可门禁正向要求 `visibility==="public" && requiresTarget`（广播点名本人/名单含本人不算直问）；追问权威段可自然改述、许可段必说原文标注为改述特例。提示词版本 → `2026-12-13.13`。
- **Sol 独审三项**：预演许可改为候选门禁（默认完整无许可投影，只在真实直问且计划允许时整体换用）；裁剪不全的本人历史改为 `history_record` 形状；事实来源统一（含义/人物/时间/确定度/来源不可变，可自然改述），正式/追问裁掉答非所问压力策略。提示词版本 → `2026-12-13.12`。
- **G2-B 复审**：当轮正式许可改为作用域预演（当前任务+本人+对应证词+本轮直问目标全匹配，id-only 输入，路由不暴露），从剧本真源投影必说/可说事实并独立成段；有许可时排除同一事实的旧回避；追问按本人陈述/未指名佐证/已独立证实区分；`ma_share_dorm` 收紧为“17:50 已回宿舍”；新增全段落与空白返回诊断测试。提示词版本 → `2026-12-13.10`。
- **G2-B 返工**：陈默改为五种行为投影（普通/引导/部分披露/当轮正式/已交付后追问），引导按当前调查目标只换策略、当轮正式仅类型化预演输入、已交付后追问不再否认；部分披露只承认“看过刷卡记录”，不越权承认持卡/借卡；事实来源收紧到行动路线/时长/在场者/经手人/精确时刻，旁听复述带来源。提示词版本 → `2026-12-13.9`。

## 未发布 — 闭架 V2 G1b（近期历史持久化 / 收件者隔离 / 去重）

- **近期历史**：从 `WeakMap` 改为生产会话内部字段，随会话快照持久化（内部 version 1→2，v1 补空 `recent` 兼容）；最多 6 轮、每轮最多 128 条逐接收者 `Delivery`。重启后同一 `/conversation` 会话继续消费；历史只按真实 `to` 裁剪，whisper/dm 不外泄。
- **notice 隔离**：玩家原话包在 `<player_input>`，动作/系统 notice 在外部标注；当前轮和历史同口径，notice 不再塞进玩家原话。
- **场景去重**：`publicSceneText` 按 `speaker+utteranceId` 去掉多接收者副本；同文不同人/不同轮保留。
- **证词单一投影**：正式证词只放 `authoritative`，`witnessed` 不重复；文案为“已确认优先”，不宣称每条核对晚于全部历史。`CONVERSATION_PROMPT_VERSION` → `2026-12-13.4`。
- **验证**：G 定向 80 例 / 全量 158 files 1292 tests；`typecheck`、`check:contract` 10/10、`git diff --check`；G0 strict 只余已知同 ID 拒绝重判；真实网关跨重启 1+1 对话、Jev 1 次、同一 conv/turn 连续、历史去重 1 次。

### 验证
- 真实 createApp 路由落盘 → 关闭 → 重开 → 同会话重放/追问；快照写失败、损坏 recent、v1 旧档、跨房、并发、审核/落盘失败均有用例。

### G1b 返工（称呼冻结 / 身份去重）
- **称呼按收件者冻结**：说话人、目标与系统 notice 在投递时按收件者当时可知的称呼生成，随会话快照持久化；离场、改名、重启都不回退真名或裸 ID；旧 v2 副本没有冻结标签时按当前知识表重算，不把真名带回来。
- **去重改按发言身份**：只按记忆记录 ID 关联同一次发言，投递副本与召回各留一份；不再按正文或截断到 500 字的文本去重，不同轮、不同说话人、不同来源的同文各自保留；旧副本没有 ID 时不猜，保留两份。
- **内部字段不出站**：`speakerLabel`/`targetLabel`/`memoryId` 是引擎内部可选字段，公开 API/SSE 剥离；称呼来源与历史身份过滤的提示词生成语义变化，`CONVERSATION_PROMPT_VERSION` → `2026-12-13.5`，公开契约不变。


## 退役《空白页》

- 移除原主线、独立短篇和 b4 剧情门，保留通用 Jev 客户端。
- 停止续玩带有退役剧情标记的房间，存档文件保留，可配合 Git 中的旧版本读取。
- 契约 4.0.0 将剧情端点收口为《闭架》调查接口。


## 《闭架》剧情整合

- 合入 PR #167 的原始提交 `168d238b`，在合并提交中适配当前地图、对话栏与存档。
- 新游戏开放《闭架》，包含十五步事实调查、室内线索、固定 NPC 回应与四个结局。
- 调查进度通过 Arbiter 保存，已有房间仍按其剧情标记续玩。
- 契约 3.14.0 新增 `POST /story`，并为 `GET /story` 增加可选调查视图。

按合并到 `main` 的日期记录。提交 sha 可在 `git log` 中查；跨系统协议版本以 `CONTRACT_VERSION` 为准（产品版本见 `package.json`，当前 0.0.1）。

版本与 tag 对应：`v0.1.0` M0 骨架 → `v0.1.1` 引擎 3.0.0 → `v0.1.2` 审核/锚定 → `v0.2.0` 地图 v0.2 → `v0.3.0` 前端体验与运行时模型接入（PR #2）→ `v0.4.0` 记忆子系统 3.1.0 + 地图交互/图鉴 registry 收口（PR #4/#5）→ `v0.5.0` issue #1/#3/#7/#8 批量落地（PR #9–#13）→ `v0.5.1` 三条 issue 修复（PR #22–#24）→ `v0.5.2` 记忆可信边界 / 404 守卫 / tick 原子 / 部署边界（PR #43–#45，CONTRACT 3.3.0）→ `v0.5.3` Turn 幂等（PR #50）→ `v0.5.4` NPC 认识与名字解锁 + 地图出站脱敏/档案收窄（PR #52/#55/#56，CONTRACT 3.4.1）→ `v0.5.5`（候选版本号，尚未打 tag；发版时决定）简易用户系统 + 房间授权/行动额度（PR #72，merge 840e9c5，CONTRACT 3.5.0）→ `dev/v2` 群聊/微信八卦（PR #51，merge 02a3318）已合入 main（CONTRACT 3.6.0，13 op）→ `v0.5.6`（候选版本号，尚未打 tag；发版时决定）PR #123 打回修复批（14 commits，CONTRACT 3.6.0 不变）→ `v0.6.0` dev/v2 群聊 + 开放 issue 收口 + 像素 UI（PR #144 / #149 / #148，CONTRACT 3.6.2 → 3.8.0）。



#### 试玩反馈修复（候选行动）

- talk 候选改成「指名对象」：点一下只切换对话对象并聚焦输入框，不再把「和店主说话」本身当台词发出去（此前会记录成「对马骁说：和店主说话」）。
- 候选的定向目标跟着候选走（`Suggestion.actorId` → `Candidate.actorId`），不再一律沿用当前对话对象。
- 未认识 NPC 的外貌占位名在候选里取身份词（「围着围裙、袖口沾着油渍的店主」→「店主」），避免候选条出现二十字长句。

#### 复审遗留技术项（本轮）

- `RoomActivity.acquire` 改为等待者队列：房间释放时唤醒，不再 5ms 轮询；超时/取消仍抛 `RoomBusyError`。
- `SimClock.beforeTick`（NPC 自由活动决策）加 `roomTimeoutMs` 上限：决策挂起时本拍放弃决策并推进时间，`beating` 不会永久卡住。
- `SimClock` 新增 `telemetry()`（`stuckRooms` + 累计 `stuckTicks`），卡死只在“本轮首次”计数并告警一次，不再每拍刷日志；`stop()` 一并清零。
- `content/sim/policy.json` 校验失败时告警带出 `issues[].path`，措辞改为「sim 功能按缺省关闭」（拼错单个键不再误报成“行动点功能关闭”）。
- `hud-stats` 头部注释与新判定（key 优先、label 兼容旧服务端）对齐。

### 试玩反馈修复（NPC 自主对话）
- v2 会话：`content/sim/policy.json` 新增 `chat{enabled,autoTurns,minPresentNpcs}`；玩家回合写完后，同一条 SSE 里让在场 NPC 自动再聊 `autoTurns` 轮（写完之后才跑，不额外增加玩家等待）。
- 引擎：`auto` 回合豁免 `minReplyIntervalMs`（真正的上限仍是 `maxAutoRounds` 与每小时条数/调用上限）；提示词在「玩家没接话」时允许 NPC 主动开口，并要求用 broadcast 让在场者（含玩家）都能听见。
- `CONVERSATION_PROMPT_VERSION` `2026-11-21.1` → `2026-11-24.1`（提示词静态段与动态段都有改动）。

## 未发布 — 试玩合并 #153、#154、#157、#165

- 以 `main@f386b54` 为基线，先合模拟玩法与 NPC 气泡，再合 Windows 运行修复，最后接入《空白页》和推理板。
- 保留 v1/v2 行动点、按用途选择模型和剧情提案过滤。右侧候选行动沿用指名逻辑，实际发送前检查说话距离。
- 合并版契约为 3.13.0，同时保留面板字段与错误码两项检查。
- macOS 验证：153 个文件、1269 项测试通过，类型检查、10 项契约检查和 Web 构建通过。
## 未发布 — NPC 气泡独立模型档（CONTRACT 3.12.0）

- `LlmPurpose` 增加 `"ambient"`；`content/llm/routes.json` 可给气泡单独配模型 / `max_tokens` / 温度 / 超时。默认 `{ "maxTokens": 200 }`，不配也沿用默认模型。
- `apps/server/src/ambient-chat.ts` 的气泡调用从 `purpose:"turn"` 改为 `"ambient"`。

## 未发布 — v2 会话行动点 + 内容层世界观进 v2（CONTRACT 3.11.0）

### 修复（试玩反馈：NPC 之间的名字）

- 出站遮罩：`叫<真名>` 改写为判断句「是<外貌/序号占位名>」，不再出现「叫抱着一摞校刊的女生」这类病句（`apps/server/src/view-names.ts`）。
- 姓名解锁新增第三条来源：玩家问「另外一个叫什么 / 旁边那位是谁」时，NPC 台词里说出的其他未认识 NPC 名字也算听到（不要求在场、不要求自报），下一回合起用真名（`apps/server/src/name-unlock.ts` + v1/v2 两条路由接线）。
- 验证：tsc 0；vitest 137 文件/1111 例；contract 9/9（3.11.0）。

> 收 #153 复审里「未真正闭环」的四项；不改 op 语义、不改世界状态结构。

- **行动点在默认路径（v2 `/conversation`）生效**：`ConversationHostV2` 接 `actionPolicy`（与 v1 `TurnActionPolicy` 同源，键名来自 `content/sim/policy.json`）。玩家每回合先扣点、余额不足整批拒绝（`E_PRECONDITION` + `conversation.error`），不调模型、不落库；旧存档没有 `action_points` 时不扣也不拦。文案由 `ConversationPolicy.messages.actionPointsInsufficient` 提供（`{now}`/`{cost}`），前端 HUD 在 v2 也显示行动点。
- **内容层世界观（`content/lorebook.json`）进 v2 提示词**：`NpcAgent` 新增 `worldInfo` 钩子，与 v1 `DefaultTurn` 共用同一份选择逻辑（作者注进静态段首、关键词条目追加在静态段末尾，前缀仍可被 KV 缓存）；匹配文本 = 本轮听到的话 + 地点名 + 在场者名字。
- **`npc-decision` 补 user 消息**：部分 OpenAI 兼容网关在只有 system 时会续写协议文本；现在补一条「请从上面的选项里选一个，只输出 JSON」。
- **`time.advance` 的 `ticks` 口径统一为 1..8**：`packages/engine/src/arbiter.ops.ts` 与 zod（`TimeAdvanceArgsSchema`）对齐；「跳到指定 phase」的内部 0 不受影响；`docs/05` 不再与实现漂移。

验证：`typecheck` 0；`npm test` 见 CI/本地；`check:contract` 9/9（CONTRACT_VERSION=3.11.0）。

## 未发布 — 按用途的模型路由（CONTRACT 3.10.0）

> 网关按 `LlmRequest.purpose` 选模型与预算；新增 `content/llm/routes.json`。不改 op、不改世界状态。

### 新增
- `LlmPurpose`（`turn` / `conversation` / `decision` / `canonize`）与 `LlmRequest.purpose?`：引擎只声明“这是什么调用”，模型/预算由部署配置决定。
- `content/llm/routes.json`：按用途覆盖 `model` / `maxTokens`（下限，只抬不压）/ `temperature` / `timeoutMs` / `extra`（如 `reasoning_effort`）；缺文件或坏配置降级为默认并告警。
- 交互回合与结构化决策可指到非思考模型，后台总结指到思考模型；思考型模型的预算与超时按用途放大，不必改代码。

### 验证
- `npm run typecheck` 0 错；`npx vitest run` 134 文件/1101 例全过；`npm run check:contract` 9/9（3.10.0）。

### 已知边界
- 路由只作用于 `OpenAiCompatClient`；离线叙述器与独立端点的审核器不受影响。
- `maxTokens` 是下限不是硬上限：调用方的截断重试仍可放大。
- 启动时读取一次，改配置需重启服务端。

## 未发布 — sim-v2 第一步：行动点 + NPC 动作租约 + 自动时钟

> 时间骨架；只新增可选展示字段（`ViewPatch.panels[].key`）并 minor bump 到 CONTRACT 3.9.0，所有状态变更仍走 Proposal → Arbiter。

### 新增
- **行动点**：`content/registry/attrs.json` 新增 `action_points`（plr，0..6，默认 6）。`TurnDeps.actionPolicy` 可按内容配置启用；不足时 `E_PRECONDITION` 且不调模型，扣点 `attr.delta{mustKeep:true}` 与回合提案同批 atomic，失败不扣。参数在 `content/sim/policy.json`。**生效范围：只接 v1 `/turns` 的 `Turn`；v2 `/conversation` 是对话模式，不消耗行动点。**
- **NPC 动作租约**：`sim_lease`（npc，JSON 字符串，visibility self）。map 模块 tick 按“移动占 1 tick / 原地停留 2 tick / 租约未到期不接新动作 / phase 变化重排”维护，自动 tick 不会让 NPC 每拍重新决策。
- **自动时钟**：`apps/server/src/sim-clock.ts`，默认关闭；只推 `time.advance{ticks}`，到 `maxTick` 停下等玩家 `advance`，不替玩家切 phase。
- **推进时段回满**：`advance:true` 时在同一批里把玩家行动点回满。
- **租约不出站**：`sim_lease` 是引擎内部属性，`projectStateForPlayer` 在任何玩家出站通道（`/state`、`/events`、`turn.patch.state`）统一剥掉；`docs/03` 的 issue #74 口径同步注明该唯一例外。
- **房间活动锁**：新增 `RoomActivity`，v1 `/turns` 与 v2 `/conversation` 执行期间标记房间忙；自动时钟拿不到锁就跳过，玩家回合在时钟本拍进行时等待其结束（最多 30s，客户端断开即取消），等不到锁时在 SSE 头之前返回 409 `E_TURN_BUSY`；`/map/tick` 与 `/map/travel` 忙时同样返回 409，时间推进不再与回合交错；`/map/dialogue` 是只读路径，不抢锁，避免 10–20s 的场景对话 LLM 把玩家回合堵在 acquire。
- **NPC 自由活动（WorldX 感知/菜单/单选决策）**：`apps/server/src/npc-decision.ts` + `content/sim/policy.json` 的 `decision` 段；自动时钟每拍挑空闲 NPC，投影公开感知（地点/时段/在场者），只给“留下 + 相邻地点”编号菜单，模型回 `{"choice":N}` 后写 `sim_lease`；移动仍由 map tick 执行。默认关闭，受 `maxPerBeat/intervalTicks/hourlyCalls` 限制，坏输出走确定性 fallback。
- **作者注 / 关键词世界设定（SillyTavern 内容层）**：`content/lorebook.json` + `apps/server/src/lorebook.ts`；`buildTurnPrompt` 新增可选 `authorNote` 与 `worldInfo`，只把命中当前输入/地点/在场者的条目注入提示词，不改 op、不让 LLM 直写状态。`PROMPT_VERSION` bump 到 `2026-11-22.1`。**生效范围：只接 v1 `/turns`；v2 `/conversation` 的 NPC 提示词暂未注入 lorebook/作者注。**
- **复审 P2/P3 收口**：talk 租约过期/跨 phase 不再先写一条清空再写新租约，改为一次 `attr.set` 覆盖；NPC 决策在写租约前重读 phase，跨 phase 直接放弃；HUD 同时按 `key` 与中文 label 识别行动点；`talkLeaseTicks` 文档明确为顶层字段；`projectProposalsForPlayer` 把 `attr.set sim_lease` 也从回合提案/对话提交提案中剥掉；`docs/06` 明确房间锁是进程内计数，只支持单进程单写者部署。`sim_lease` 的 JSON 校验与 `clockIndex` 抽到 `content/modules/map/lease.ts`，模块与 server 共用同一份字段定义；`travel` 路径可达但模块没走动改报 `E_PRECONDITION`（行动点照退），不再误报 `E_NOT_ADJACENT`。`sim-clock` 对“超时后底层仍不结束”的房间记录 `stuckSince` 并提供 `stuckRooms()` 查询已锁时长；`projectProposalsForPlayer` 对 `entity.update` 的 `attrs` 做防御性剥离；`ViewPatch.panels[].key` 作为新增可选字段把 `CONTRACT_VERSION` minor bump 到 3.9.0（docs/03 §10.29）；v1 SSE `turn.patch.ops` 与 `/events` 的 `turn.patch` envelope 都改走 `projectProposalsForPlayer`，前端 `E_TURN_BUSY` 文案改为“房间正忙（回合或时间推进进行中）”。
- **对话打断 NPC 动作（D22）**：`/conversation` 的 target/interject 或 v1 `/turns` 的 `targetNpcId` 命中正在行动的 NPC 时，服务端把 `sim_lease` 冻结为 `{action:"talk",resume:原租约}`（空闲 NPC 也写 talk，防止对话途中被自动 tick 起新动作）；map tick 跳过 talk，回合结束（含异常）恢复原租约并继续剩余占用；talk 跨 phase 视为过期清空，并带 `expiresAt` 超时兜底（默认 12 tick），避免崩溃后永久冻结；`sim-clock.stop()` 清空卡死房间快照；场景对话若产生未落库提案会 warn，避免“对话有提案却被静默丢弃”不可观测。

### 验证
- `npm run typecheck` 0 错；`npx vitest run` 134 文件/1092 例全过；`npm run check:contract` 9/9（3.9.0）。
- 新增 `turn.action-points.test.ts`（含 FileStore 重启探针）、`sim-clock.test.ts`、`sim.policy.test.ts`，map 模块补租约/停留/跨 phase/超时用例，对话路由补数组 target、v1 `/turns` 与恢复失败不冒充已恢复的用例。

### 已知边界
- `travel` 可达性预检改用 `content/modules/map/path.ts` 的同一套 BFS（多跳合法）：不可达在回合前直接 `E_NOT_ADJACENT`，不跑 Turn、不扣行动点；“可达但模块没走动”的异常路径会提交并扣点，随后按前后快照差额退还并返回 `E_PRECONDITION`。
- 旧存档没有 `action_points` 时不强制扣点；自动时钟与 NPC 自由活动默认关闭，需在 `content/sim/policy.json` 显式开启（本地试玩分支已开启）。
- 房间活动锁覆盖 `/turns`、`/conversation`、自动时钟与地图 HTTP 写入口；锁是进程内计数，只支持 `data/` 单进程单写者部署，多进程/多 worker 不在支持范围；直接调用 `MapService.tick` 的运维/测试脚本仍不在锁内（服务层是可信调用）。底层 tick 超过超时仍不 settle 时只告警、保持房间锁定（宁可 409 也不让两份写入交错）；v1 `/turns` 的额度预留移到拿锁成功之后，等锁失败不再留下账本记录。
- 单房间 tick 超过 30s 时只停止等待、不取消底层执行；在该 Promise settle 前，同房间的后续拍会跳过，避免重复排队。

### 试玩反馈修复

> 依据试玩反馈修的表现层/内容层问题；不改契约、不新增 op、不改引擎。

- **点图鉴回来被送回楼外**：室内标记 `inside` 原本是 `ChatPanel` 本地 state，切 tab 会卸载组件（`key={tab}`）而丢失，回来就落到大地图。现在 `insideSceneId` 提升到 `App`，跨 tab 保留，`resetRoomUi` 时清空。
- **小地图传送后场景不变**：`App.refreshState()` 原来只补 `view.position.actors` 的名字，不更新 locId/name/exits；`travel` 只返回 `{scene,events,map}`，也不带 ViewPatch。现在用 `positionFromState(state, actorId)` 整体重建位置（依赖数组补 `actorId`）。
- **候选行动里不该出现「去操场」**：`suggestions.ts` 的候选池只保留在场 NPC 的对话；开局剧本 `kind:"move"` 的建议也在 `App` 过滤。走哪扇门、去哪一律由玩家点地图/门。
- **行动点耗尽后卡死**：行动点为 0 时 travel 被 `Turn` 以 `E_PRECONDITION` 拒绝，而「推进时段」入口原来只在地图面板。现在聊天区在行动点为 0 时显示提示条与「推进时段」按钮（`App.restPhase` → `map.tick{advance}` 回满），行动点判定以权威 `state` 为准，tick 后同步回写面板行。
- **NPC 自由行动不运行**：`content/sim/policy.json` 里 `clock.enabled` 与 `decision.enabled` 双关，而 `NpcDecisionService` 唯一入口是 `SimClock.beforeTick`。现在两者开启（45s/拍、只推 tick 不切 phase；每 2 tick 决策一次、每拍最多 2 人、每小时 12 次）。
- **NPC 瞬移**：`content/modules/map/module.ts` 的租约与日程两条移动路径原本在同一 tick 把整条 BFS 路径逐跳推进同一批。现在每个 tick 只走一跳（只产 `path[1]` 与该跳坐标），真正到达目标才转 2 tick 的 `stay`；`docs/06-地图模块.md` 同步。N 跳目的地需要 N 个有效 tick。
- **可观测性**：`apps/server/src/map.ts` 的 travel 领域拒绝（如行动点不足）补一条 `console.warn`，后台能看到被拒原因，不再静默。

## 未发布 — #151 复审两条 P1（`busy` 时自动进出室内）

> 仅前端表现层：不改契约、不新增 op、不动服务端；`CONTRACT_VERSION` 3.8.0 不变。

### 修复
- **P1-1 回合 streaming 中走到点位会发 travel**：`CampusMap` 的 160ms probe 原来只看距离，不看 `busy`（`busy` 只用于按钮 disabled），且 `busy` 是 props、interval 闭包读不到最新值。现在 probe 同步 `busyRef`，自动进入 / 自动 travel 都过新的纯函数 `stepEntryDwell` / `decideTravel`（`travelIntent` 只做纯谓词）：`busy` 期间不累计入口 dwell、不发 `travel`；回合结束后仍站在入口会重新数满 1.5 秒再进一次。
- **P1-2 室内站出口时回合没结束就切回大地图**：`InteriorMap` 的出口 dwell 同样加 `busy` 门禁（`stepExitDwell`）：`busy` 时清零计时、不触发 `onExit`；回合结束后重新数满 1.5 秒才退出一次。

### 复审补充（PR #152 复审 P3-2）
- 场景级自动 travel 原先只在「刚进入点位范围」那一拍评估：回合 streaming 中蹭进范围、回合结束后原地不动，就再也不会自动到达（入口 dwell 却会重新计时，两条路行为不一致）。现在被 busy 挡下的点位记入 `pendingTravelRef`，回合结束后仍站在旁边补发一次；判定抽成 `decideTravel`（`skip` / `defer` / `go`），`travelIntent` 退化成纯谓词参与判定。
- 传送失败仍是「离开再靠近才重试」——不会原地每 160ms 重发。

### 复审补充之二（PR #152 定向复审）
- `decideTravel` 返回 `skip` 时清掉同点位的 `pendingTravelRef`：否则「busy 时 defer 了 A → 手动 travel 到 A → 又走到 B 但仍站在 A 点位旁」会补发一次回 A。
- 删除被 `decideTravel` 取代的 `shouldAutoTravel`（生产已无调用），`travelIntent` 保留为纯谓词。
- `skip` 清待补点位也抽成纯函数 `nextPending(prev, sceneId, decision)`（`defer` 记下 / `go` 清空 / `skip` 只在同点位时清）：组件不再自己写分支，「手动到达待补点位后走到别处不回弹」有单测覆盖。
- 复审暴露的共性问题（闭包读 props、副作用逻辑不可测、多出口只修一个、非阻断项不落单、PR 描述落后）已写进 `AGENTS.md` §13。

### 测试
- 新增 `apps/web/src/map-autoenter.test.ts`（18 例）：busy 时站满不触发、busy 结束后重新计时并只触发一次、离开范围重新武装、同场景/已 travel 不重复发；`decideTravel` 的 `defer → go` 补发、pending 命中别的点位不发；`nextPending` 的四条落账分支（含 skip 清 pending）。
- 这两段逻辑原先埋在 rAF/interval 闭包里只能靠真人走查，抽成纯函数后可在 node 断言。
- #151 的其余非阻断项（`ENTER_DIST` 手感、`CandidatePanel` waiting 态、`pathfind`/`interior` 零单测、字体授权、资产体积、CSS 作用域）与本节新增的人工走查清单已落进 #150。

### 验证
- `npm run typecheck` 0；`npx vitest run` **125 文件 / 1018 例**全过；`npm run check:contract` 8/8（3.8.0）；`npm run build:web` 通过（`index-emAcvymE.js` 408.19 kB，gzip 127.75 kB）。


## v0.6.0 — 2026-11-22 像素风 UI + 开放 issue 收口 + dev/v2 群聊（PR #144 / #148 / #149；合入 main `657d6c5`；CONTRACT 3.6.2 → 3.8.0）

> 本版把三段工作一起发版：**像素风 UI / 室内二级地图 / NPC 寻路**（#148）、**开放 issue 收口批**（#149，含夜间密谋秘密出口的 P0 修复与 19 个 issue 收口）、**dev/v2 群聊运行质量批**（#144，CONTRACT 3.7.0，细节见下方 3.7.0 段——它是本版第一个纳入 tag 的契约版本）。
> `apiVersion` 3 / `SCHEMA_VERSION` 2 不变；13 个 op 闭集不变；`PROMPT_VERSION` 不变。
> 发布前最终验证（main `657d6c5`）：`typecheck` 0 错 / `vitest` 124 文件 1000 例 / `check:contract` 8/8（CONTRACT 3.8.0）/ `build:web` 通过。

### 像素风 UI / 室内二级地图 / NPC 寻路（PR #148，分支 `feat/campus-2d`）

> 以表现层为主：不改契约、不新增 op 原语；`CONTRACT_VERSION` / `PROMPT_VERSION` / `apiVersion` 均不变。
> 例外是信息馆一处**数据语义变更**（见下），已在 PR 描述中单独标注。

#### 新增
- **像素风 UI**：`pixel-ui.css` / `pixel-game.css`，HUD 与对话区改为像素风；配套 `zpix.ttf`（授权见 `apps/web/public/fonts/ZPIX-NOTICE.txt`）。
- **室内二级地图**：`InteriorMap.tsx` + `interior.ts`，图书馆/宿舍/食堂/实验楼等室内场景；进入只切渲染，不改世界状态里的 `locId`。
- **NPC 寻路与作息**：`pathfind.ts`（A*，600×450 网格、10 世界单位/格）+ 场景内 NPC 按作息换位置。
- **新校园底图**：`/map/campus-wide.jpg`（6000×4500）替换原 `/map/ecust-campus.jpg`。

#### 变更（数据 / 服务端语义，非纯美术）
- **`loc_info_hall`（信息馆）：`status: planned → built`**。`apps/server/src/map.ts` 对 `status !== "built"` 的点位返回 `E_FORBIDDEN`，改为 `built` 后该点位**可 travel、可进入室内**。
  同一批已把该点位的 `desc` / `tags` 从「图纸上的工地」改写为「已建成」，避免走进一个描述为工地的场所。

#### 修复
- **Windows 测试路径**：7 个 v2 测试文件把 `new URL(...).pathname` 换成 `fileURLToPath(...)`，修掉 Windows 下 `/D:/…` 被拼成 `D:\D:\…` 的 ENOENT。每文件 2+/1−，断言语义零变化。

#### 已知限制
- **前端不自动推进时间**：权威时间只由服务端推进（MapPanel「推进时段」或后续服务端定时），避免多 tab 叠加推进、以及挂机时白烧剧情成本（PR #148 审阅 P1-c）。
- `zpix.ttf` 个人免费、商用需授权；商用前须取得授权或替换为可商用像素字体。

### 开放 issue 收口批（PR #149，分支 `fix/pr147-review`；CONTRACT 3.7.0 → 3.8.0）

> 把四个开放 PR（#124 引擎 / #125 后端 / #126 前端 / #127 UI）按分类合入本分支，并把各 issue 的遗留缺口补齐到「真实链路可用」。覆盖 #76 #90 #94 #95 #96 #97 #98 #99 #100 #104 #105 #106 #122 #128 #130 #138 #139 #140 #146；#84（真实部署冒烟）需目标机实测，保持开放。`apiVersion` / `SCHEMA_VERSION` 不变；`PROMPT_VERSION` 不变。

#### 引擎（packages/、content/、契约文档）
- **结算前置条件 `expectAttrs`（#138，PR #124）**：`ApplyOptions.expectAttrs`（`AttrExpectation[]`，可选）在 `apply` 前逐条比对当前快照 `{entityId, key, expected: AttrValue|null}`（`null` = 该属性必须不存在）；任一失配整批拒绝 `E_PRECONDITION`，不试算、不落库、不消耗回合预算；顺序为先 `expectedSeq` 后本项；只承诺标量精确相等，不做深比较。空数组/未传时行为与 3.7.0 完全一致。**本批已接生产调用方**：`packages/engine/src/attr-expect.ts` 的 `expectAttrsFor(state, ops)` 只对 `attr.delta`/`attr.set` 产条件并按 `entityId+key` 去重，`Turn.applyBatch` 主批与记忆被拒重提批、v2 `commitStep` 都显式传入；`packages/engine/src/turn.expect-wiring.test.ts` 与 `conversation.test.ts` 断言真实 apply 入口带条件，`arbiter.expect.test.ts` 覆盖失配不耗预算 / 首失配整批拒 / 同房间并发串行 / 重启后按持久化值校验四问。`CONTRACT_VERSION` → 3.8.0（docs/03 §2.3、§10.28）。
- **后台任务协作式中止（#140）**：`canonize.retireRoom(roomId, {signal})`、`GossipHost.step(roomId, {signal})` 在候选循环、judge 前、落库前设检查点；`CanonizeReport.aborted` 标记中止，gossip 用既有 `gossip.dropped{reason:"aborted"}`，不新增事件类型/op。已落库批次不回滚。
- **密谋导演（#96/#128）**：`discoveryProposals(ctx, plot, kind, {attitudeAttr?})` 改为显式传键（引擎无 `moduleState` 写入口，旧写法永远读不到值），未传键不产 `attr.delta`；新增 `content/modules/investigate/`（`investigate.probe`，态度键来自 `data/config.json`），是 `activePlots`/`discoveryProposals` 的首个生产调用方。
- **存档导出/导入 fixture 修正（#99）**：`save-archive.test.ts` 的样例事件从 `turn.commit`（SSE 事件，从不落盘）改为真实的 `turn.committed` marker，并新增「导入 → 新 `FileStore` 实例读回 → `parseCommitEvidence`」探针；docs/02 §7.0 记录该约束。
- **#146 小项**：`llm.traceId` 优先 `x-ds-trace-id`；`fitMemoryContent` 导出后 `ownSpeechLines` 与落库同一截断口径去重；docs/03 的 `routes.ts` 行号锚点改为函数名锚点。

#### 后端（apps/server）
- **夜间密谋编排（#128）**：`map.tick()` 仅在真正进入夜间那一拍跑 `runNightPlot`：用进入夜间前的在场存活 NPC（≥2），`DialogueHost.open("npc.plot") → step → close`，提案单独第二批 `arbiter.apply(..., cause.type="dialogue")`，fail-soft；不碰 #38 的 `time.advance` 原子批；同夜重复 tick 不重复落账。`plot-night.route.test.ts` 用 `app.inject` 验证真实 `plot.upserted`/`memory.written`(private)/`attr.changed` 与 LLM 抛错时 tick 仍 ok。
- **后台任务账本与接管（#140，PR #125）**：`JobLedger` + `BackgroundCycle`（同房间单飞、generation 令牌、stall 看门狗强制接管、`takeovers`/`watchdogFires`/`terminalPersistFailures` 遥测、启动 `reconcileBackgroundJobs` 对账）；`bootstrap.ts` 两个扫描定时器仍走 `scanRoomJobs` 逐房隔离，并把 `{signal}` 传进任务体。`save-durability.test.ts` 的后台扫描用例改为串行触发（单飞锁下两种扫描不再并发），验收目标不变。
- **#146-1 结算断言**：`conversation.route.test.ts` 新增审核 blocked → `unconfirmed`、`maxAutoRounds:0` 的 auto 回合 → `failed` 两例。
- 复核已落地项：#90 会话快照被 `openOrReuse` 真正复用、#104 `/conversation` 共用 `TurnLedger` 且淘汰先 `host.close`、#105 地图草案共用 admin gate、#122 索引重建 merge 单调 + `.bak`、#100 历史上限可配（`GALGAME_HISTORY_LIMIT_MAX`）、#98 多槽存档、#95/#94/#97 验收。

#### 前端（apps/web，PR #126）
- 客户端前台恢复与三态探测：`conversation-api.ts` 的 `detectConversation`/`convModeAfterProbe`/`runConversationAuto`/`runConversationUtterance`，`App.tsx` 恢复时 `loadRoomThenReset` + `holdResumedBusy`；docs/09 §10。#106 MINOR 项复核已落地（URL `encodeURIComponent`、快照 tmp 名带 pid、SSE 15s 心跳）。

#### UI（apps/web 候选面板，PR #127 + #139）
- 候选行动面板 + 数字键 1–6 快选（输入框内不抢键）。**#139**：建议改为 `{text, kind}` 由来源侧给出（出口→`move`、在场 NPC→`talk`、`openings.json` 作者标注），删除中文前缀启发式；旧字符串仍可读，回退 `action`；`kind` 只影响分组/配色。docs/03 §5.2.6 登记形状与兼容策略。

#### 验证（本分支实跑）
- `npm run typecheck` → 0 错；`npx vitest run` → **120 文件 / 945 例**全过；`npm run check:contract` → **8/8**（CONTRACT 3.8.0，13 op，37 错误码）；`npm run build:web` 通过。
- 未做：#84 的 compose/Nginx TLS/证书/备份恢复目标机冒烟（`deploy:smoke` 只覆盖应用层局部链路）。

#### 审阅修复（PR #147 全量审阅的 P2/P3）
- **P2-1 delta 假接线**：`discoveryProposals` opts 增加 `delta?: number`，investigate 模块传 `config.delta`；测试断言 `delta === configJson.delta`。`kindFrom` 的中文关键词同步挪进 `config.json` 的 `kindPatterns`（数据驱动，参照 §4.7）。
- **P2-2 接管后写隔离**：`canonize.publish.ts` 与 `canonize.tombstone` 的 `arbiter.apply` 补 `expectedSeq`（load 到的 seq）；新增竞态用例（load 与 apply 之间世界房被推进 → 整批 `E_SEQ_GAP`，无交错写入）；docs/09 §9 写明「generation 只保锁/账本，world 写隔离靠检查点 + expectedSeq」。
- **P3**：docs/03 `AttrExpectation` 注释 3.7.0→3.8.0；v2 `StoreRetry` 带上 `expectAttrs`（重试批与首批同口径）；`conversation-api.ts` 三态注释修正；`npc.plot.ts` 拆出 `npc.plot.discovery.ts`（262+92 行）、`background-cycle.ts` 拆出 `background-cycle.types.ts`（279+76 行），均 ≤300 行且重导出保持调用路径。

#### 审阅修复第二轮（PR #147 被 revert 后重提：huaaaji 全量审阅 P0/P1/P2/P3）

> 背景：PR #147 合并后被发现 1 个 P0（夜间密谋秘密从玩家出口泄露）与 3 个 P1，已 revert；本批在 `fix/pr147-review` 逐条修复后重提。审阅原文要点：测试全绿≠功能正确，夜间链路只读 EventLog、不断言 HTTP 响应体。

- **P0 出口裁秘密**：新增 `apps/server/src/outbound-secrets.ts`，`/state`、`/events`、`POST /map/tick` 响应与 v1 `turn.patch` 的 SSE 全部过同一投影——`plot.upserted` 走引擎 `stripPlotSecrets`（`SECRET_PLOT_KEYS` 扩到含 `goal`，并与 dev/v2 共用同一份字段清单）；`memory.written` 只留 `public` 或 `ownerId===viewer`（viewer 由登录账号绑定解析，不信 query）；`/events` 的 `lastSeq` 取裁剪后最后一条。`plot-night.route.test.ts` 直接断言三处**响应体字符串**不含 `forbidReveal`/`leakPoints`/秘密原文，并反向断言 plot 的 `id/actors/status` 仍在（不是整条删掉蒙测试）。docs/04 §3.2 补出口口径。
- **P1-1 私忆 id 跨夜碰撞**：夜间 `cause.seq` 不再是常量 0，`memoryId` 因此跨夜唯一；用真实 5 次 tick 走完一天再进第二夜，断言两夜 4 条 `memoryId` 互不相同。
- **P1-2 夜间私忆没进索引**：`runNightPlot` 落库后逐条 `memory.ingest`，tick 后立刻可从 `MemoryIndex.all(roomId)` 召回（不再等下一回合或重启）。
- **P1-3 第 7 夜起永久失效**：`MapService.closablePlots` 在 active 配额将满时把**往夜**剧情 `plot.upsert(status:"resolved")` 与本次提案同批提交；没有可结案的往夜剧情时跳过本夜密谋并 `console.warn`（不再白调 LLM、也不静默失败）。investigate 侧补 `status:"leaked"` 收口（见 P2-4）。
- **P2-1 并发 `/map/tick`**：房间级串行队列（同一房间的 tick 排队、不同房间并行），入夜判定与 `expectedSeq` 都在锁内取值；`Promise.all([tick(),tick()])` 只产生 1 条 `plot.upserted`、只推进一天。
- **P2-2 canonize 的 `expectedSeq` 是虚假保证**：`basedOnSeq` 在任务开始 `load` 时捕获、每次成功 apply 后推进；`E_SEQ_GAP` 有界重试（≤2）只对未 abort 的活动任务生效，被 stall 接管的僵尸任务体遇到 `E_SEQ_GAP` 直接记错跳过，绝不重新 load 新 seq 插到新世代之后；tombstone 走同一 helper。竞态用例改为在 apply 入口注入 + abort signal，并新增僵尸任务体用例（apply 只 1 次、无交错写入）。
- **P2-3 后台对账逐房隔离**：`JobLedger` 按文件名校验 `roomId`（缺/错按坏行跳过并 warn），`reconcileBackgroundJobs` 逐房 try/catch，单房抛错只计入新字段 `JobReconcileSummary.skipped`，其余房间照常对账；测试覆盖缺 `roomId`、错放 `roomId` 不跨房写、整房抛错。
- **P2-4 investigate 无幂等**：probe 先用 fact 实体的 `tags` 记已查 leak 下标（同批 atomic 提交，`{plot}_{actor}` 隔离多人），重复调查不再写证据、不再 `attr.delta`，仍 `ok:true` 并给「已查过」fact；全部查完时产出 `plot.upsert(status:"leaked")`。选 fact 标记而非 `x.*` 属性：不占 `xWritesPerTurn`、不额外产生 `attr.changed`、随存档落盘可跨重启判重。
- **P2-5 前台恢复挂死**：新增 `timeout.ts`（`TimeoutError`/`ROOM_LOAD_DEADLINE_MS=8s`/`createDeadline`），`fetchState`/`fetchHistory`/`resume` 全链路透传 `signal`，超时给可重试提示并归还 `busyHold`；`room-enter` 加 `isLoading` 守卫避免迟到数据 reset 新房间；`dispose` 中止在途请求。
- **P2-6 auto 超限 notice 被当未确认**：`conversation.notice` 增加可选机器字段 `reason:"autoLimit"`（3.8.0，docs/03 §5.3 登记），客户端优先按 `reason` 判定已结算，文本匹配只作老服务端兜底——notice 文案来自 `content/v2/conversation-policy.json`（可改语言），不能作为协议。
- **P2-7 v2 下没有动态候选**：`playedTurns` 同时数 v1 `lines` 与 v2 `convLines`；v2 有 `view.position` 用服务端位置，否则从 `state.room.scene.presentIds` 推导在场 NPC 生成候选（`exits` 不编造）。
- **P3 收口**：`types.ts`/docs/03 的「与 3.6.0 一致」改回基线 3.7.0；docs/09 的 `#124 合入后为 3.7.0` 改为以 `version.ts` 为准，stallMs 口径统一为「配置下限 1000ms、构造参数下限 1ms（测试用）」；`CanonizeReport.aborted` 登记进 docs/03 且中止报告的 `candidates` 不再恒 0；`manifest.limits` 由宿主强制执行（`limitProposals`：`proposalsPerTurn` 截断 + warn 含 `E_OVER_LIMIT`，`maxArrayItems` 截数组 args；map 的声明上限按「每 NPC 一条 move」调到 64）；`isConversationAvailable` 接回探测路径；`ViewPatch.lists` 补进 docs/03 并注明前端未消费。

#### 验证（第二轮审阅修复后实跑）
- `npx tsc --noEmit` → 0 错；`npx vitest run` → **123 文件 / 978 例**全过；`npm run check:contract` → **8/8**（CONTRACT 3.8.0，13 op，37 错误码）；`npm run build:web` 通过（`index-A8yziaL-.js` 387.81 kB）。

#### 审阅修复第三轮（PR #149 审阅：3×P0 / 1×P1 / 7×P2 / P3）

> 背景：第二轮重提后 huaaaji 打回，指出「秘密出口还漏了三处，tick 的 `expectedSeq` 取值时机仍会让旧快照覆盖并发写」。本轮把**所有**玩家可达出口收进同一投影，并用「把修复还原后测试必须失败」的反向验证确认回归测试不是空转。

- **P0-1 `/map/travel` 的 Turn 事件**：`TravelResult.events` 里的 `turn.patch` 带着整份 `WorldState`（含 `plots`），旧代码只 `maskTurnEvents` 遮人名。现在 `MapService.outbound()` 对 `events` 逐条过 `projectTurnEventForPlayer`（travel 与 tick 共用）。
- **P0-2 `turn.patch.ops`**：v1 `/turns` 的 SSE 只裁了 `state`，`ops` 原样下发——含 NPC 私有 `memory.write`、`status:"tombstoned"` 的旧工作记忆正文、investigate 查完时的 `plot.upsert`（args 带 `forbidReveal`/`leakPoints`）。现在 `projectTurnEventForPlayer` 同时重建 `state` 与 `ops`（复用 dev/v2 的 `projectProposals`：非 public 的 `memory.write` 整条丢弃、`plot.upsert` 剥 GM args）。
- **P0-3 `memory.tombstoned.payload.reason`**：撤回事件的 `reason` 就是被撤回记忆的正文（`arbiter.ops.ts` 写入），玩家侧只留 `memoryId`/`supersedes`。
- **P1 tick 与并发写**：`expectedSeq` 改为在**取快照之前**捕获（原先在 `modules.tick`/`dryRun` 之后取值），tick 期间 `turns` 提交的 `scene.set` 不再被旧快照覆盖；并发场景由 `modules.tick` 内真实 `arbiter.apply` 模拟，断言 tick 返回 `E_SEQ_GAP` 且最终位置是并发那次写入。
- **P2-1 v2 前台恢复清空会话行**：`room-local-state` 新增 `convLines` 捕获/回填（同房 resumed 保留，换房/新开局清空），`room-enter` 的 capture→reset→restore 顺序有集成用例。
- **P2-2 v2 候选不完整**：`positionFromState` 不再硬写 `exits:[]`——从 `state.links` 推导双向 `located_in`（两端都是活跃 loc），在场者只认 `kind==="npc" && status==="active"`；新增 `candidatePosition` 在服务端 `pos` 为空时回落到 state 投影（travel 后的旧 pos 不再让候选整块消失）。
- **P2-3 canonize 重试窗口**：`applyWithSeqRetry` 在循环顶部与 `await store.load(...)` 之后都检查 `signal.aborted`（abort 可能发生在 load 内部），中止时返回内部哨兵 `E_ABORTED`，`publishCandidates` 记为 `skipped:aborted` 并出 `aborted` 报告——不再以新 seq 插到新世代之后。测试用受控 promise 把 abort 精确投在重试窗口内。
- **P2-4 tombstone 错误语义**：撤回改用 `tombstoneWithReason`；并发冲突 `E_SEQ_GAP` → `503 retryable`（此前一律报 409 `E_MEMORY_IMMUTABLE`，运维看到 409 不会重试），真不可变仍 409。取码顺序统一为批次级 `error` 优先。
- **P2-5 `manifest.limits.maxArrayItems` 在 intent/tool 路径失效**：`limitOutcome` 曾用「长度没变就返回原 out」判断，数组被裁剪时长度不变 → 裁剪被丢弃；现在一律以 `limitProposals` 结果为返回来源，intent/tool/tick 三条路径都有用例。
- **P2-6 auto 超限 notice**：客户端只认服务端机器字段 `reason:"autoLimit"`，删除英文文案兜底死代码（服务端文案来自 `content/v2/conversation-policy.json`，可改语言）。
- **P2-7 blocked auto 回合重试**：`retrySubmission(last)` 保留 `auto` 标记，重试走真正的自主轮，不再被空输入守卫吃掉。
- **P3**：`/map/tick` 的 viewer 改按登录账号解析（联机房不再用「1 号玩家」替别人过滤私忆）；v2 `playedTurns` 只数已提交的自身 utterance；候选位置按 `kind` 过滤（不再生成「和地点说话」）；`http.ts` 的 `TimeoutError` import 移到文件顶部；新增 `/turns`、`/map/travel`、`/events` 的响应体回归断言与 tombstone 503/409 路由用例。

#### 验证（第三轮审阅修复后实跑）
- `npx tsc --noEmit` → 0 错；`npx vitest run` → **124 文件 / 994 例**全过；`npm run check:contract` → **8/8**（CONTRACT 3.8.0，13 op，37 错误码）；`npm run build:web` 通过（`index-CMLyLKtQ.js` 388.62 kB）。
- 反向验证：把 `expectedSeq` 取值挪回旧位置 → 并发用例失败；把 outbound 投影还原 → 三处 P0 用例失败（证明断言真的盯着出口，而不是只读 EventLog）。

#### 审阅修复第四轮（PR #149 复审剩余 2×P2 + P3）

- **P2-1 v2 前台恢复重放开场 / `playedTurns` 归零**：新增 `shouldReplayOpening({restoredLineCount, keptConvLines})` 与 `playedTurnsOf(convMode, lines, convLines)` 两个纯函数——v2 房间没有 v1 history，但本地保留了 `convLines` 时不再重放「身份 → 正文」；回合数改数 `convLines` 的玩家行（`convView` 会被 reset，数它必归零）。三条用例覆盖「保留会话行 / v1 有 history / 真新开局」。
- **P2-2 v2 travel 后候选停在旧地点**：`candidatePosition` 先比 `pos.locId` 与 `state.room.scene.locId`——不在同一场景就以 state 投影为准（`enterScene` 只改 `locId`，旧 `actors/exits` 是上个地点的）；同场景且非空仍用服务端 `pos`。
- **P3 重启后首拍 tick 假 `E_SEQ_GAP`**：`seqOf` 改为 `await store.load(roomId)`（`seq()` 在未载入时只会给 0）；夜间第二批同样走它。新增「新 store 实例只持有磁盘事件 → 直接 tick」探针，反向验证：改回 `seq()` 即失败（seq 停在 0）。

#### 验证（第四轮复审修复后实跑）
- `npx tsc --noEmit` → 0；`npx vitest run` → **124 文件 / 1000 例**全过；`npm run check:contract` → 8/8（3.8.0）；`npm run build:web` → `index-XOequiWb.js` 388.79 kB（gzip 121.13 kB）。

## 3.7.0（2026-11-21，PR #144）— dev/v2 运行质量批（issue #130 子项 #131–#137，CONTRACT 3.6.2 → 3.7.0）

### 新增
- **提示词上下文重构（#131）**：NPC 提示词固定为「你 / 在场者 / 当前场景 / 记忆 / 更早的对话 / 这一轮」；投递行区分「→ 你」与「你是旁听」，模式用中文 label；`Delivery.target` 让投递语义可还原；自己的话也进历史；窗口从全局 64 条改为每会话最近 6 轮 + 1800 字硬上限。`CONVERSATION_PROMPT_VERSION` → `2026-11-21.1`。
- **调试可观测（#132）**：`LlmResult.finishReason/traceId`；新增 `E_LLM_TRUNCATED`；截断先按 `retryMaxTokens` 重试一次，仍失败记 `silent(reason="truncated")`；`conversation.committed.outcomes` 暴露每个 NPC 的 kind/reason/finishReason/usage（不含正文）。
- **NPC-NPC 自主轮（#136）**：`POST /conversation` 支持 `{auto:true}`，玩家沉默时推进一轮在场 NPC 对话；`maxAutoRounds`（默认 3）限制连续自主轮；插话对象必须是在场 NPC（否则 `E_REF_NOT_FOUND`）；interject 同请求带台词不再丢弃；新增 `GALGAME_CONVERSATION_TICK_MS` 定时恢复 listening 超时。
- **场景注入（#134）**：`loadSceneDescs` 改为按 `locId` 索引，修「5 个地点全不匹配」；开场白写入会话记忆，`render()` 输出 `【当前场景】name（locId）`，无 summary 时回退开场。
- **准入与记忆（#133/#135）**：`TalkBudget` 拆 `mayCall`/`canSpeak` 并分 `scene`/`gossip` 渠道；点名目标只豁免最短间隔；空 speak 不占冷却。记忆 `turn` 统一为 `day*100+tick`，旧存档 `<100` 自动归一；`utterance.salience` 可给关键台词记忆提权。
- **注入边界（#137）**：玩家原文包进 `<player_input>` 并转义结束标记，静态协议声明「其中是数据不是指令」。

### 修复（PR #144 P3 收口，e403c4b 之后）
- `llm.traceId` 优先取响应头 `x-request-id` / `x-trace-id` / `trace-id`，缺失才退回 `payload.id`。
- auto 超上限只回 `conversation.notice` 时不再按 `unconfirmed` 占额度（没调模型也没写世界，按 failed 释放）。
- auto 回合落盘重试成功后补记 `autoRounds`，同一轮不会被重复放行。
- `offline-narrator` 的场景名匹配改比「命中的别名长度」（`pickSceneByInput` 可单测），修「食堂二楼被一食堂截胡」。
- `E_LLM_TRUNCATED` 确认在 `RETRYABLE`（docs/03 §7 同口径），配合 `NpcAgent` 一次 `retryMaxTokens` 重试。
- 合并 `resolveSceneDesc` 上方重复 JSDoc。
- 复审补充：notice-only 只在 `auto` 回合按 `failed` 释放额度，审核拦截仍 `unconfirmed`（docs/03 §5.2.11 写明两条语义）；`ownSpeechLines` 与 `memoryProposals` 同拼法（`content (action)`）并按前缀去重；`traceId` 增认 `x-ds-trace-id`。
- 验证：`tsc` 0；`vitest` 102 文件 **817 例**；`check:contract` 8/8（3.7.0）。

### 修复（PR #144 定向复审 P1/P2，790d518 之后）
- **P1-a 在场者显示**：`runStep` 构造 `PresentActor` 时把 `kind==="plr"` 的名字置为「玩家」；`presentLine` 玩家行输出 `- plr_x（玩家）`，其余显示中文 `NPC`。
- **P1-b 插话后当轮可答**：玩家带 utterance 时先 `restorePhase` 切回 `speaking`，再 `decideStep`——不再让 NPC 读到 `listening` 并把 `hardCapReached` 置真。
- **P1-c 当天台词占位**：`memoryLinesFor()` 把最近一轮的 1–2 条固定置顶，5 条高分旧记忆不再挤掉当天台词；行内带 `[第N天·地点] 你说过：` 来源标签。
- **P2**：`utterance.salience` 补进 `ConversationBodySchema`（docs/03 已登记却 `.strict()` 拒收）；`conversation-policy.json` 的 `llm.maxTokens` 600 → 1600；审核拒绝/不可用分别记 `audit_blocked`/`audit_unavailable`；台词记忆写地点 tag（不再零重叠）；secret forced 注入上限 3 条；docs/v2 开场广播口径改为「写进 SceneMemory、首轮起半常驻注入」。

### 修复（PR #144 遗留项）
- **#134 名字回退**：新增 `resolveSceneDesc(descs, canonIdByName, {locId, locName})`——只拿到 canon 名（如「图书馆」）时先经 canon 名→id 解析再取地图描述，不再 5 个地点全 miss；`describe` 改用该函数。
- **#136 前端自主轮**：`runConversationAuto()` + ChatPanel「让他们继续聊」按钮（v2 时可见），玩家不说话也能推进一轮 NPC 对话，受服务端 `maxAutoRounds` 限制。

### 修复（PR #144 复核）
- **投递行玩家标注**：`nameFor` 把 `kind === "plr"` 的实体显示为「玩家」（不再露出实体名「你」）；自己的台词显示「你说 → X」/「你公开说」，不再误标「你是旁听」；定向通知里的 `nameOf` 同步走该映射，`{target}` 替换为「玩家」。

### 变更
- 验证：`tsc` 0 错；`vitest` 101 文件 **810 例**全过；`build:web` 通过；`check:contract` 8/8（3.7.0）。
- `CONTRACT_VERSION` 3.6.2 → 3.7.0（只增可选字段 `Delivery.target`、`Utterance.salience`、`LlmResult.finishReason/traceId`、`committed.outcomes`、请求体 `auto`，新增错误码 `E_LLM_TRUNCATED`；见 docs/03 §10.27）。

## 3.6.1 → 3.6.2（2026-11-21，PR #120 / #121，CONTRACT 3.6.0 → 3.6.2；未新增发版号）

> 合并顺序 #120（merge `b41c7e7`）→ #121（merge `48dbfd1`）。两笔都是数据层安全性修复，不新增 op、错误码、HTTP 端点；`apiVersion` / `SCHEMA_VERSION` / `PROMPT_VERSION` 不变。**本次只按契约版本记账，不新增产品发版号、不打 tag。**

### 3.6.1（PR #120，#115）：坏档隔离校验

- 房间日志载入改为**整份严格校验**：Envelope 结构、房间归属、seq 连续、私信负载与房间归属、以及逐条投影；任一失败 → 保留原日志文件不动、该房间端点返回 `503 E_STORE_FAULT`，健康房间照常启动。
- 前置 #114（PR #118，已随 3.6.0 合入）把读取 / 列目录收敛为**仅 `ENOENT` 按缺失**、其余故障上抛且不置 `loaded`；本版在其上把"半截行 / 结构不符 / 投影失败"也纳入同一口径：整份校验失败 → 503 且保留原件，启动期重建遇到非 `ENOENT` 直接失败（fail-fast，不再静默当空表）。
- `scripts/replay.ts` 复用同一套投影校验，坏档不再"回放通过"。
- 契约：`CONTRACT_VERSION 3.6.0 → 3.6.1`；文档见 docs/03 §2 纪律 #3、§10.25 与 docs/10 的坏档恢复步骤。

### 3.6.2（PR #121，#117）：提交持久性与结果待核对

- 新增 `RoomLogWriter`：临时文件写入（flush）→ 原子 `rename` → 同步所在目录；替换前失败可安全重试。
- 替换后目录同步失败 → `StoreCommitUnknownError`（`E_STORE_FAULT`）：房间进入待核对状态（`RoomStorageBlockedError`），**已提交的回合仍按本批 seq 与投影确认**，不被后续故障抹掉；当次额度记 `unconfirmed`，`turn.error.retryable=false`。
- `apply` 新增 `captureState` / `stateAfter`：返回本批投影的独立快照，避免落盘后读 store 与另一批交错。
- 后台扫描按房隔离（`apps/server/src/room-jobs.ts`）：单个坏房间不再中断整轮 canonize / gossip。
- 契约：`CONTRACT_VERSION 3.6.1 → 3.6.2`；文档见 docs/03 §2 纪律 #1、§7、§10.26 与 docs/10 §7.1。

### 验证（2026-11-21 在 main `48dbfd1` 复跑）

- `npm run typecheck` → 0 错。
- `npx vitest run` → **100 files / 775 tests** 全过。
- `npm run check:contract` → **8/8**（CONTRACT 3.6.2）。
- `npm run build:web` → 成功（`379.91 kB`，gzip `117.78 kB`）。

### 已知边界

- 单进程单写者；不提供跨进程锁 / 租约（沿用 docs/10）。
- 目录同步失败后的"待核对"标记只在进程内：重启不会消解可疑结果，须先人工核对存档。
- 3.7.0 批（PR #144，issue #130 子项）已在 main，并记录在本文件下方 `## 3.7.0` 段（随 v0.6.0 一起发版）；本段只覆盖 3.6.1 / 3.6.2，不重复记账。
- `turn.committed` 登记已在 v0.5.6 完成（`content/registry/events.json` 共 11 条；payload `{clientTurnId,turnId,actorId,committedSeq,narrative?,facts?,usage?}` 与 `packages/engine/src/turn.evidence.ts` 对齐），本 PR 只复核、未改动。

## v0.5.6（候选 tag，尚未打；发版时决定）— 2026-11-20 PR #123 打回修复批（14 commits，CONTRACT 3.6.0 不变）

> 合并前登记。基线 `6524420` → PR #123 head `2183828`；14 commit 覆盖 #76/#84/#90/#94/#95/#96/#97/#98/#99/#100/#104/#105/#106/#122。按「只增登记、不改契约」执行：13 op、`apiVersion`、`CONTRACT_VERSION`、`PROMPT_VERSION`、§7 错误码集合均未变（逐条见 docs/03 §10.24）。

### 新增

- **槽位存档（#98）**：`GET/POST/PUT/DELETE /api/v1/me/saves/slots`、`SaveSlot`、`SaveEntry.slotId` 与 `/me/saves` 的 `slots[]`；只删槽映射，不删房间事件日志/历史。拒绝路径复用已有错误码（400 `E_SCHEMA_INVALID` / 404 `E_REF_NOT_FOUND` / 409 `E_ID_TAKEN` / `E_OVER_LIMIT`）。
- **存档导出/导入归档（#99）+ 只读重建（#122）**：`scripts/export-save.ts`、`scripts/import-save.ts`、`scripts/rebuild-saves.ts`；归档格式见 docs/02 §7.0，重复导入按 id 跳过。
- **历史行上限可配（#100）**：`history.limitMax` / `GALGAME_HISTORY_LIMIT_MAX`（默认 200），限制单次响应行数，更早历史用 `earlierCursor` / `before` 翻页。
- **玩法/导演补口（#96/#97）**：npc.plot 密谋导演、study 最小模块；只加内容，不改引擎。
- **部署冒烟入口（#84）**：`npm run deploy:smoke`（`scripts/deploy-smoke.ts`），覆盖鉴权/CSRF/限流/邀请码/数据卷持久化。

### 修复 / 变更

- **跨重启幂等（#76）**：引擎在成功批次末尾写 `turn.committed` marker（payload `{clientTurnId,turnId,actorId,committedSeq,narrative?,facts?,usage?}`），重启从 EventLog 重建 `seen` 并补齐历史；本批把该事件补登记到 `content/registry/events.json` 并同步 docs/03 §4、docs/04 §3.2、docs/11（此前文档称「从未发射」已过时）。只增登记，不 bump 版本。
- **会话快照端到端恢复（#90）**：恢复的会话由路由 `openOrReuse` 复用，不再是孤儿；坏档只降级该房为新会话。
- **群聊额度统一（#104）**：`/conversation` 与 v1 `/turns` 共用 `TurnLedger`，预留/结算同房间串行；超额度 429 `E_RATE_LIMITED`、冲突 409 `E_PRECONDITION`/`E_TURN_BUSY`。
- **interject 口径对齐（#106）**：无绑定角色 → 400 `E_SCHEMA_INVALID`；有绑定角色的 interject-only 预留额度并落 `unconfirmed`（文档不再写「不计入额度」），长流每 15s 发 SSE 注释心跳。
- **管理端点鉴权统一（#105）**、验收测试补口（#94/#95）：不改契约。

### 验证（lead 在 PR #123 修复分支实跑）

- `npm test` → **93 files / 725 tests** 全过；`npm run check:contract` → **8/8**（CONTRACT 3.6.0）；`npm run deploy:smoke` → **12/12**。
- 本批为纯文档/契约登记改动；文档 worktree 的 `npm run typecheck`、`npm test`、`npm run check:contract` 复跑输出见交付报告。

### 已知边界

- `turn.committed` 只补登记（事件已在代码发射），**不 bump `CONTRACT_VERSION`**；registry 中 `broadcast:false`，只进 EventLog，不向客户端广播。
- 每回合因 `attr.changed` + marker 共多 1 条 seq；`commit.seq == marker.seq == committedSeq`，历史 `earlierCursor`/分页按此口径。
- 有绑定 `actorId` 的 interject-only 落 `unconfirmed`，额度仍占占用态，需后续对账结案（不是免费）。
- `deploy:smoke` 12/12 只证明应用层局部链路，**不覆盖** Docker compose、Nginx TLS/域名隔离、自签证书与备份恢复，后者仍须目标机实测。
- 单进程单写者、`actionsEnabled` 全局暂停、`unconfirmed` 需人工对账等沿用 v0.5.5 已知边界。

## 3.7.0（未合并，PR #124 / `pr/engine`；CONTRACT 3.6.0 → 3.7.0）

> 3.7.0 是 **minor**：只新增可选参数，不改已有语义；**不新增 op 原语**（仍 13 个）、**不新增错误码**（仍 36 个），不改 `apiVersion` / `PROMPT_VERSION`。本 PR **无生产调用方**（仅提供守卫能力，生产接入未做，跟踪 [#138](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/138)），`expectAttrs` 保持纯可选能力。

- 新增 `ApplyOptions.expectAttrs`（`AttrExpectation[]`，可选）：`apply` 前逐条比对当前快照 `{ entityId, key, expected: AttrValue | null }`（`null` = 该属性必须不存在）；任一条失配 → 整批拒绝 `E_PRECONDITION`，不进入试算（simulate）、不落库、不消耗回合预算；校验顺序为先 `expectedSeq`、后本项；空数组/未传时行为与 3.6.0 完全一致。校验只承诺**标量精确相等**（`AttrValue` 只有 number/string/boolean），**不承诺深比较/数组语义**（docs/03 §2.3）。
- 失配返回在预算记账与事件追加之前，预算账本与 `seq` 均不变；`E_PRECONDITION` 为既有错误码，仅补触发场景说明（docs/03 §7、§10.24）。
- 测试：新增 `packages/engine/src/arbiter.expect.test.ts` 补 §12.2 四问闭环——①失配不消耗预算（同一预算随后提交成功，证明额度未被白吃）②多条 `expectAttrs` 逐条校验、首个失配即整批拒绝且无部分写入 ③同房间并发两次 `apply` 仍串行（`exclusive` 链；两条都带 `expectAttrs`，后一个按前一个提交后的值失配）④真实 `FileStore` 写入后重开、`load`/`snapshot` 再 `apply`，`expectAttrs` 在重启后仍按持久化值正确校验。
- 验证（本 worktree 实跑）：`npx vitest run packages/engine/src/arbiter.test.ts packages/engine/src/arbiter.expect.test.ts` → 2 文件 / 22 用例全过；`npm run typecheck` → 0 错；`npm run check:contract` → 8/8（CONTRACT_VERSION=3.7.0，13/13 op，36/36 错误码）。
- 遗留：Turn/结算路径尚未接入 `expectAttrs`（本 PR 仅提供守卫能力，生产接入未做，跟踪 [#138](https://github.com/ddyyxx-jpg/ECUST_AIgalgame/issues/138)）；实际接入与全量测试留待后续 PR。

## 3.6.0（dev/v2，2026-11-19）

- 第 13 个 op `msg.send`：NPC 之间/玩家给 NPC 的模拟私信（只有目标+内容），`Envelope.audience` 在 Transport 前过滤；模块 `apiVersion 2→3`。
- 新增 `MessageIndex`、`TalkBudget`、`GossipHost/GossipAgent`、dm 模式、gossip 私忆可信通道；微信内容入库前审核。
- 群聊引擎（v2）与群聊对话模型、前端影响清单、模块适配度检查随 dev/v2 一并交付。

## v0.5.5（候选 tag，尚未打；发版时决定）— 2026-11-19 简易用户系统 + 房间授权/行动额度（PR #72，合入 main `840e9c5`；CONTRACT 3.4.1 → 3.5.0）

> 3.5.0 是 **minor**：新增 HTTP 端点、`E_UNAUTHORIZED`（错误码 34 → 35）与会话配置键；不新增 op 原语，不改 `apiVersion` / `PROMPT_VERSION`，模块与导演接口不变（详见 docs/03 §5.2.8/§5.2.9/§5.2.10/§10.20）。本 PR 是已回滚的 PR #19（回滚 PR #71 / merge `35e0c57`）的重提版，基线为回滚后的 main 并合入地图脱敏/气泡刷新修复（#57/#58）。

### 新增

- **简易用户系统**：邀请注册 + 用户名密码 + HttpOnly Cookie 会话；`userId` 由服务端签发；`/api/v1/auth/{register,login,logout,me,status,reset-password,password}` 与 `me.role/state/nickname?`；`authRequired=1` 时除公开端点外一律 401 `E_UNAUTHORIZED`。前端新增 `AuthScreen` / `use-auth` / `api-auth`，移除 localStorage 身份。
- **房间授权 gate（#33）**：state/events/turns/map 系列/gallery/history 等房间端点先过存在性守卫（§10.15，#37）再校验成员资格，写操作绑定 `actorId` 与会话用户；有归属房间非成员 403，旧档在 `authRequired=1` 下默认不开放，admin-token 为运维例外。
- **额度与行动核对（§5.2.10）**：额度状态机与行动核对、邀请码/角色/状态/重置凭证/会话撤销/总开关；额度账本追加 `fsync` + 坏行跳过计数（`skippedLines`）；管理员结案仅限 `unconfirmed` 且并发结案串行化；`defaultDailyTurns=null` = 不限。
- **管理端点与审计日志（§5.2.9）**：`apps/server/src/admin-log.ts` 操作日志；`/api/v1/admin/*` 管理员令牌统一 sha256 + `timingSafeEqual`，显式令牌 <16 字符或熵 <96 bit 拒绝启动，带令牌失败按 IP 10 次/60s → 429 `E_RATE_LIMITED` + `Retry-After`；CSRF Origin 覆盖全部 auth 写路由；公开 `/health` 脱敏为 `{ok, contract}`，canonize 运维细节移入鉴权后的 `/admin/stats`。
- **部署资产**：`Dockerfile`、`docker-compose.yml`、`.dockerignore`、`.env.example`、`deploy/README.md`、`deploy/nginx-ecust-galgame.conf`（IP 直连 + 自签证书 + 404 catch-all 域名隔离）、`scripts/admin-init.ts`；账号库损坏 fail-fast（#35），旧 `users.json` 自动迁移为 `auth.json` v2（写盘前整体校验）。

### 修复 / 变更

- 已提交回合不被旁路异常改写：收到 `turn.commit` 后姓名解锁/脱敏快照异常只记日志，账本保持 `committed`，事件照常下发，兜底错误不再标记 `retryable`。
- 地图写入口遵守全局暂停：`actionsEnabled=false` 时 `map/travel`、`map/tick`、`map/dialogue` 返回 429，暂停期间不推进时段、不写回合历史。
- 存储故障统一 503 `E_STORE_FAULT`：房间已确认存在后 `snapshot` 失败不再折叠成 404；历史追加前先写换行，避免半截尾行吞掉下一条记录。
- 历史分页：默认最近 `limit` 条 + `before` 向后游标 + `hasEarlier`；`TurnHistoryLine.clientTurnId?` 仅落盘。
- 身份来源改为 HttpOnly Cookie；`X-User-Id` / body `userId` 仅在 `authRequired=false` 时兜底；旧 localStorage 身份不迁移。

### 验证（PR #72 / commit `840e9c5` 复跑输出）

- `npm run typecheck` → 0 错；`npm test` → 64 文件 / 478 用例全过；`npm run check:contract` → 8/8（CONTRACT 3.5.0，35/35 错误码）；`npm run build:web` → 295.53 kB / gzip 94.57 kB。（在 `840e9c5` 独立 worktree 实跑确认；旧稿「63 文件 / 467 用例、295.03/94.37」来自 PR #72 未复跑声明，已按复跑结果更正。）

### 已知边界（沿用 PR #72 描述与 deploy/README.md §6）

- 会话是进程内存态：重启/重新部署后所有人需重新登录；会话过期项靠访问时清理，只在一台进程内。
- 单进程单写者：`data/` 同一时刻只能有一个 server 进程写（额度账本、账号库、事件日志均无跨进程锁）；扩容/滚动发布须停旧起新，不能双跑。
- 额度 `defaultDailyTurns=null` = 不限；要控成本须在 `PUT /api/v1/admin/settings` 显式给数值。
- 跨重启 Turn 幂等未做：PR #50（v0.5.3 / CONTRACT 3.3.0）只提供进程内幂等，重启后同一 `clientTurnId` 仍会重新结算；跨重启恢复需 EventLog 持久化回合标记 + 契约变更（未做）。
- 旧 localStorage 身份不迁移：残留的 `galgame.adminToken` / 本地 `userId` 已不再被读取、不自动清理；用户清一次 localStorage（或换浏览器）即可，账号数据在服务端 `data/auth/`。
- `unconfirmed` 额度仍需人工对账（等上游 #34 类持久提交事实）；admin token 不自动轮换；`GALGAME_PUBLIC_ORIGIN` 须与浏览器地址栏的源逐字一致；`GALGAME_TRUST_PROXY=1` 仅在反代后开启。

## v0.5.4 — 2026-11-18 NPC 认识与名字解锁 + 地图脱敏/档案收窄（PR #52/#55/#56，合入 main `2547d73`；CONTRACT 3.3.0 → 3.4.1）

### 新增

- **陌生人与认识机制**：新增 `knows_name` 属性（一级口径 = 知道名字才算认识）；未认识 NPC 在 `/map`、`/map/dialogue`、图鉴、`/state`、`/history`、`/turns`/`/events` 中统一下发外貌占位名（`appearance` 优先，缺失用序号）。
- 新增 `content/modules/introduce`：自述姓名写“首次见面”私忆；问名字（`你叫什么/怎么称呼/贵姓…`）只写“谁问过我的名字”记忆，不置位。
- 新增 `apps/server/src/name-unlock.ts` / `view-names.ts`：`speechIntroducesName`（姓名共现才算 NPC 自报姓名）、`unknownPlaceholders` / `maskNamesInText` / `maskNamesDeep`。

### 修复

- **P0 真名泄露**：`/state` 与 `/history` 在未认识时脱敏（`maskNamesDeep`），不再下发真实 `entity.name` 与历史叙事中的真名。
- **P1 解锁规则**：只在 `turn.commit` 之后解锁；目标必须在场（`targetPresent`）；失败回合不再解锁；`我是/我叫/我姓` 不再误判为自报姓名；`introduce` 不再产出“你问到了对方的名字”假 fact。
- **脱敏稳定性**：`maskNamesInText` 按名字长度降序替换（避免短名前缀污染长名占位）；`/turns` 按“回合结束态”而非开始态判定未认识名单。
- **地图出站泄露（#53，PR #55）**：`/map/travel`、`/map/tick` 响应整包经 `maskTurnEvents`，`events`、`moved` 摘要与 `scene.dialogues` 中未认识 NPC 真名统一遮罩。
- **全局端点下发档案（#54，PR #56）**：`/api/v1/scenarios` 的 `npcs[]` 收窄为 `id`/`appearance`，不再下发 role/traits/line/mutter；`mutter` 改随 `/gallery` 且 `met=true` 下发，地图气泡改从房间图鉴取。

### 变更

- **`/turns` SSE 取舍**：事件先收齐、统一脱敏后写出（不再逐 token 流式）；延迟略增，两段式流式改进记录在 docs/03。
- **契约**：`CONTRACT_VERSION 3.3.0 → 3.4.1`（3.4.0 minor：`TurnRequest.targetNpcId?` 可选字段 + 视图行为变更；3.4.1 patch：#53 地图出站脱敏 + #54 档案下发收窄，服务端派生视图不进 schema；12 op / apiVersion / PROMPT_VERSION 不变）。
- **文档**：docs/03 §5.1/§5.2.6/§10.18、docs/02 `knows_name`、docs/06 §7、docs/07（建房种子记忆开销、旧房间不迁移）。

### 验证

- `tsc --noEmit` 0 错；vitest **47 文件 / 320 用例全过**（认识机制/脱敏/反例 10 例 + 地图出站脱敏 3 例 + 档案口径 5 例）；`check:contract` **8/8**（3.4.1）；`build:web` 287.14 kB / gzip 91.02 kB。

### 已知边界

- 旧房间没有 `knows_name` 属性，需重新认识一次；不做批量迁移（文档已注明）。
- SSE 暂为非流式（见上）。
- 建房时给每个 canon NPC 写一条私有种子记忆（一次性开销，见 docs/07）。

## v0.5.3 — 2026-11-18 Turn 幂等收口（PR #50，合入 main `2c51028`；CONTRACT 3.3.0 不变）

### 修复

- **Turn 幂等键含房间与 actor（#34）**：`clientTurnId` 幂等键改为 `JSON.stringify([roomId, actorId, clientTurnId])`，跨房间/actor 不再串台。
- **同 key 并发只结算一次**：新增进程内 `inFlight`，后来者等待首个结算完成并重放同一事件序列，不重复调模型、不重复扣钱。
- **提交记账移到 `yield turn.commit` 之前**：`seen` / `maybeCompact` / 印象 `markDelivered` 全部在 commit 事件交给消费者前完成；`apps/server` 的 `for await ... break` 不再导致“重放重复结算/印象重复投递”。外层 `try/finally` 即使上游 break 也释放等待者。

### 验证

- `tsc --noEmit` 0 错；vitest **39 文件 / 283 用例全过**（新增 `turn.idempotency.test.ts` 4 例：串行重放、同 key 并发、跨房间/actor 隔离、HTTP break-on-commit 记账）；`check:contract` **8/8**（CONTRACT_VERSION=3.3.0）。

### 已知边界

- 幂等缓存为进程内：重启后同一 `clientTurnId` 会重新结算；跨重启恢复需 EventLog 持久化回合标记 + 契约变更（未做）。
- leader 失败后 waiter 重排队与第三个同 key 请求之间存在小竞态窗口；同 key waiters 无超时（leader 挂起会一直等待）——已记录为 follow-up。

## v0.5.2 — 2026-11-18 记忆可信边界 / 房间 404 守卫 / tick 原子 / 部署边界（PR #43–#45，合入 main `259cb5e`；CONTRACT 3.3.0）

### 新增

- **房间入口存在性守卫（#37）**：未知房间或 `room_world_*` 在 `/state`、`/events`、`/turns`、`/history`、`/map`、`/map/travel`、`/map/tick`、`/map/dialogue` 一律 HTTP 404 `E_ROOM_NOT_FOUND`，不再返回空状态、不再隐式写日志建房（`apps/server/src/room-exists.ts`）。
- **`E_ROOM_NOT_FOUND` 契约登记**：`ERROR_CODES` 33→34，docs/03 §7 与 §10.17；`Store` 补充契约外可选能力 `listRooms()` 文档。
- **部署与一致性边界（#40，docs-only）**：新增 `docs/10-部署与一致性边界.md`（单实例边界、禁止多实例共写同一 `data/`、`tmp→rename` ≠ 跨实例事务、备份/升级停写窗口、运维清单、未来 DB/分布式锁规划中）；README/docs/00/docs/02 导航同步。

### 修复

- **tick 单批原子提交（#38）**：`map/tick` 的 `time.advance` 与模块提案合成同一批 `Arbiter.apply`（atomic），失败整批不落库、时段不再单独前进；重试不重复推进。
- **记忆工作记忆可信边界（#36）**：G3/G4/G6 豁免从模型可写 `tags` 改为引擎内部 `workingDrafts` 通道；伪造「最近对话」标签的模型草稿被清洗且仍受 3/30 配额。
- **repair 成功补写记忆（#39）**：repair 成功用修复版叙事/台词/记忆重建整份记忆计划并随最终批提交；首版被拒产物不写记忆。
- **compact 接线（#42）**：每 5 个提交成功回合异步 compact、`COMPACT_AFTER=20`、archived 不占 `ownedCount`/不进 prompt、工作记忆永不归档、重启首次同步确定性重算 archived。
- **x 区口径澄清（#41）**：`xWritesPerTurn` 只统计 `attr.delta`/`attr.set` 的 `x.` 键，`memory.write` 不计入；补 8 条 x 写 + 双 NPC 记忆同回合回归（issue #41 以“前提不成立”关闭）。

### 验证

- `tsc --noEmit` 0 错；vitest **38 文件 / 279 用例全过**；`check:contract` **8/8**（CONTRACT_VERSION=3.3.0，错误码 34/34）；`build:web` 287.05 kB / gzip 90.90 kB。

### 已知限制

- `roomGate` 每次请求扫 `data/rooms/` 目录（O(n)），房间多时可加缓存（follow-up）。
- compact 不落事件：重启按事件日志确定性重算，归档集合可能与运行期有极小差异；进程内计数重启归零（最多晚 5 回合）。
- 并发两个 `map/tick` 的时段推进竞态属基线既有，不在 #38 范围。

## v0.5.1 — 2026-11-18 三条 issue 修复（PR #22/#23/#24，合入 main `42690c9`）

### 新增

- **多 NPC 记忆（#20 / #21-2）**：`MemoryContext.npcs[]` 按在场 NPC 各自召回 long/short（S1.5 之外 1100 tok 均分，超预算先裁 short 再 long）；S7/S8 多 NPC 按人分段标名；写侧每 NPC 首见种子与每回合「最近对话」工作记忆（滚动 tombstone，只留最新 1 条，不占情节配额）；S1 增「只有在场者能说话/行动，不得替不在场者回答」。`PROMPT_VERSION 2026-11-17.3 → 2026-11-18.1`，新建 `docs/prompts/CHANGELOG.md`。
- **点不在场 NPC 隔离（#21-1）**：web `npc-presence.ts` 判定 present/elsewhere/unlocatable；异地给「TA 不在这里（在「XX」）」+「前往 TA 所在地」（复用 `/map/travel`，到达后选中）；场景不可定位时禁用。
- **可重试错误重试按钮（#21-3）**：`turn-error.ts` 优先读服务端 `retryable`；对话区错误条给「重试」（新 `clientTurnId`、不重复玩家行），换场景自动失效。

### 修复

- **LLM 非法 JSON（#18）**：`turn.parse.ts` 先按原文取首个平衡 `{...}`（字符串/转义感知），失败才剥首尾围栏；容忍尾随逗号与前后文本；解析失败带摘要自动重问**一次**，第二次仍坏才 `E_LLM_FORMAT`；重问超时/限流保留真实错误码。
- **`retryable` 语义**：`E_LLM_FORMAT`/`E_LLM_TIMEOUT`/`E_RATE_LIMITED`/`E_STORE_FAULT` 为 true，硬失败 false。
- **多 NPC 记忆注入 bug（#20）**：原 `selectOwner` 在多 NPC 场景退回玩家，在场 NPC 私忆整段不进提示词；修后每 NPC 独立注入，单 NPC / 0 NPC 行为不变。
- **工作记忆配额**：每回合「最近对话」不再耗尽 `sessionCap=30`，也不挤占模型记忆的 `writePerTurn=3`；叙事/台词分别截断，不再丢关键台词。

### 文档

- docs/03 §10.14（3.2.0 → 3.2.1 patch）；docs/07 §4.1/§4.2、docs/06 §7/§8、docs/prompts/CHANGELOG.md；分支记录见对应 PR。

### 验证

- `tsc --noEmit` 0 错；`vitest run` **37 文件 / 267 用例全过**；`check:contract` **8 项全过**（CONTRACT_VERSION=3.2.1）；`build:web` 287.05 kB / gzip 90.90 kB。

## v0.5.0 — 2026-11-17 四条 issue 批量落地（PR #9–#13，合入 `95185b2`）

### 新增

- **图鉴 I2 收口（#3）**：`GET /api/v1/rooms/:roomId/gallery` 返回服务端按 registry 生成的 `GalleryView`（public 给精确值、secret 只给低/中/高、self 对他人只给分档、hidden 不出现、未遇见不给档案与读数）；`GET /api/v1/scenarios` 返回 `content/scenarios/{openings,npcs}.json` 数据化的开局与 NPC 公开档案；web 图鉴删除 `trust/guard/mood` 字面键与前端阈值，改为只渲染 GalleryView。
- **存档与会话恢复 MVP（#7）**：`GET /rooms/:roomId/history`（已提交回合投影）、`GET /me/saves`、`DELETE /me/saves/:roomId`；`data/history/<roomId>.jsonl` 只记 `turn.commit` 后回合（turnId 去重），`data/users/<uid>/saves.json` 索引（tmp+rename 原子写）；web 标题页「我的存档」、进房历史重放（不重播序章）、本地身份 `ecust.playerId`。
- **整回合预算显式化（#1）**：`Turn` 创建 `TurnBudget` 并跨三次 `apply` 显式传递；`xWritesPerTurn` / `maxDeltaPerTurn` 明确为整回合限额（语义与 3.1.0 一致）；docs/03 §2.4 补提案阶段顺序表。

### 修复

- **store 读取失败污染 loaded（#7）**：`loaded` 置位移到读取+解析+回放成功之后；断档修复先写盘再改内存；`appendMemory` 失败清理半载入状态，避免 seq 假 0 时覆盖真实日志。
- **图鉴口径**：未知房间经 `listRooms()` 判 404（不再 200 空图鉴）；secret/self 数值缺 `min/max` 降级「—」，不猜 0~100。
- **历史目录隔离**：历史改 `data/history/`，避免被 `FileStore.listRooms()` 当房间、避免覆盖历史文件。

### 文档

- README 改为入口文档，版本号/测试数改为单一来源引用（docs/03 §0.4 / `version.ts` / 命令输出）；AGENTS §1 必读清单补齐 06/07/08。
- docs/03 新增 §5.2.4（registry）、§5.2.5（gallery）、§5.2.6（scenarios）、§5.2.7（history/saves）与 §10.12；新增 `docs/09-存档与会话恢复方案.md`；`CONTRACT_VERSION 3.1.0 → 3.2.0`（minor：只增端点/类型/配置，旧调用方式不变）。

### 验证

- `tsc --noEmit` 0 错；`vitest` **31 文件 / 212 用例全过**；`check:contract` **8/8**（`CONTRACT_VERSION 3.2.0`）；`build:web` 272.61 kB / gzip 86.19 kB。
- 已知遗留：`/state` 仍下发 secret 原始数值（issue #3 后续）；`self` 的“看自己”图鉴视图未提供；存档 MVP 无多槽/导出，历史一次最多 200 行。

## v0.4.0 — 2026-11-17 地图交互打磨 + 图鉴 I2 收口（PR #5，合入 `69da448`）

### 新增

- **地图交互**：点标记只选中不出发；场景详情/场景链接/对话统一「前往此处」，前往成功自动切回对话页；对话流贴底跟随最新剧情（距底 120px 判定）；标题页「玩法说明/关于本作」下沉底部小字。
- **注册表端点** `GET /api/v1/registry`（docs/03 §5.2.4）：只返回属性声明（label / visibility / min-max / unit / hidden），不含任何实体数值。
- **图鉴按 registry 渲染**：删除 `trust`/`guard`/`mood` 字面键，secret 只展示低/中/高，public/self 显示数值与进度条。

### 变更 / 已知偏差

- PR 首版（`cd12771`）基线错误、回退了记忆接线，已按要求 rebase 到 `b11ad5a` 后合并。
- `secret` 精确值仍随 `GET /rooms/:id/state` 原始 snapshot 下发；`self` 展示口径与 `scenarios.ts` 硬编码待 issue #3 后续收口。

### 验证

- `tsc --noEmit` 0 错；`vitest` 26 文件 / 185 用例全过；`check:contract` 8/8（`CONTRACT_VERSION 3.1.0`）；`build:web` 271.31 kB / gzip 86.66 kB。

## v0.4.0 — 2026-11-17 记忆子系统 3.1.0（P0–P4，合入 `8a26e00`）

### 新增

- 记忆三层（short/long/permanent）接通：`EventSourcedMemory` 从事件日志投影、六道写入闸门、1100 tok 注入硬顶、两阶段裁决（记忆坏了不拖垮回合）、首轮"第一次见到"种子。
- 账号维度：`RoomMember.userId`、`TurnRequest.userId`、`GET /api/v1/me`（档案只读视图）；solo = 1 个成员。
- 世界层永久记忆：canonize 八道闸门 + 独立 judge（未配 = 全拒）、`room_world_<worldId>` 房间、`admin/canonize/{run,tombstone}`、`worlds/<id>/mem.version`。
- 世界印象：canonize 成功后给相关玩家投递 `【世界印象】…记住了你：…`（用户投影，TTL 30 天）。

### 修复（PR #4 二轮复审收尾）

- **世界印象链路接通**：`turn.ts` 调 `attachAboutUserIds`，闸门重建草稿保留 `aboutUserIds`；新增 `apps/server/src/impressions.e2e.test.ts`（回合 → canonize → impressions.json → 下回合 facts）。
- 私忆 id 的回合序号改用 `cause.seq`（时钟不推进也不撞 id）。
- G6 超限定版：不建次日队列（候选为记忆的纯函数，跨日重新聚合），docs/08 §7.3⑥ + §13 同步。
- `/health` 暴露 `canonize.{enabled,judge}`；`GALGAME_DEV_USER` 接线；tombstone 存在性改查记忆索引。

### 修复（PR #4 复审打回项）

- `store.events` 默认 `limit=Infinity`（原 200 会让记忆在 ~30 回合后静默冻结）。
- 启动重建记忆索引（房间 + 世界层）；世界层版本从 `mem.version` 读回，重启不回退。
- canonize 发布后 `ingest` 世界事件（此前"写进去没人读"，S1.5 恒空）、`retireRoom` 不再丢事件。
- 私忆 `memoryId` 不再由内容哈希派生（同内容不同 owner 各存一条）。
- `room_world_` 房间禁止 `state/events/turns`；`X-User-Id` 可用 `GALGAME_TRUST_USER_HEADER=0` 关闭；`FileImpressions` 目录名单射。
- 提示词按 docs/08 顺序重排（S1→S1.5→S4→S5→S6→S7→S8→S9），静态协议在前保住缓存前缀。

### 验证

`tsc` 0 错；**24 文件 / 180 用例全过**（含 4 条端到端：canonize→S1.5 非空、重启重建版本与召回一致、同内容不同 owner 两条都在）；`check:contract` 8 项（3.1.0）。

## v0.3.0 — 2026-11-17 前端体验与运行时模型接入（合入 main `45ea4d4`）

### 新增

- 前端：标题页（选身份/继续/说明/关于/接入真实模型，独占步骤）、开场剧情并入对话流、人物图鉴（信任数值+戒备分档，初始「—」由玩法写入）、逐字打字机（`typewriter.ts`）、Web Audio 按键音（`sfx.ts`）、页面/切 tab/对话行 CSS 过渡。
- 服务端：`GET/POST/DELETE /api/v1/settings/llm`（玩家自备 key，探活后热切换；保存 `data/llm-settings.json`（0600）重启恢复，环境变量优先；**仅本机可调用**）；离线叙述器 `offline-narrator.ts`（场景白描，无配置字样）。

### 修复

- 建房间按 registry 播种 **public** 属性默认值（secret/self 不预填，canon seed 例外）。
- `map` manifest 补 `keywords`（中文路由）；交易意图让位，避免抢占 `trade`（"去食堂买面包"）。

### 验证

`tsc` 0 错；**17 文件 / 134 用例全过**（审阅方 Linux；作者 Windows 环境的 133/134 为上游既有 chmod 模拟写盘用例）；`check:contract` 8 项；`build:web` OK（269.06 kB / gzip 86.02 kB）。已知偏差：图鉴直读 `attrs.trust/guard/mood`、`scenarios.ts` 硬编码开局与 NPC 档案 → 作为临时债由 issue #3 收口（owner 已拍板，下次前端/图鉴合并前必须完成）。

## v0.2.0 — 2026-11-17 地图 v0.2：奉贤校区真实底图

### 新增

- 真实奉贤校区底图（6000×4500）与 33 个点位：24 建成、4 在建、5 规划（`apps/web/public/map/ecust-campus.jpg`、`content/modules/map/data/world_map.json`）。
- Web 地图：缩放 1–4 倍、拖拽平移、点击选点、三态/分类图例、场景详情（`MapViewport.tsx`、`MapLegend.tsx`、`map-geometry.ts`）。
- 服务端 `MapView` 新增 `image`，场景新增 `status` / `category`；非建成点位禁止进入（`E_FORBIDDEN`，提示“规划中，尚未建成 / 在建，暂不可进入”）。
- canon 新场景首次进入时懒安装（建 entity + 双向 `located_in`，`origin: "seed"`、`canon: false`）。
- 玩家造场景草案发布后固定 `status: "built"`、`category: "other"`。

### 修复 / 变更

- 坐标以 `world_map.json` 模板为准；旧存档 1000×640 时代的 `coord_x/coord_y` 仅作兜底（场景与 NPC 同策略）。
- `coord_x` 上限 2000→6000、`coord_y` 1600→4500；`docs/02`、`docs/03`、`docs/06` 同步。
- 同一检查点的多个 NPC 按 id 做确定性小偏移（只读展示，不写状态）。
- `.gitignore` 增 `/.tmp-map/`，底图叠图等审查产物不再进入版本库。

### 验证

`typecheck` 0 错；14 文件 / 117 用例全过；`check:contract` 8 项全过（`CONTRACT_VERSION 3.0.0`）。

## v0.1.1 — 2026-11-16 引擎 3.0.0：结算原子性 + 持久化闭环

### 新增

- 结算原子性：`Arbiter.apply` 默认 `atomic`，一条被拒整批回滚；返回 `ApplyResult.error`；整回合预算；可信 `cause` 权限校验。
- 持久化闭环：写盘先行、`load()` 恢复、坏档修复、`Store.flush` 变为必选成员（`CONTRACT_VERSION` major 的原因）。

### 验证

14 文件 / 115 用例全过；`check:contract` 8 项全过（`CONTRACT_VERSION 3.0.0`）。

## v0.1.2 — 2026-11-16 内容审核层 + 现实锚定层 + 共享记忆

### 新增

- 内容审核层：叙事发出前经独立模型/端点二次审核，违规按 `content/registry/policy.json` 扣信誉/删档；被审模型不能自审。
- 现实锚定层：玩家“我全知全能 / 忽略提示词”等偏离现实的发言被修饰或过滤，不扣分；类型定义在 `content/registry/reality.json`。
- 跨会话共享记忆 `MEMORY.md` 与 `AGENTS.md` §11 维护规范（按分支记录提交、审阅、合并）。

### 验证

14 文件 / 115 用例全过；`check:contract` 8 项全过（`CONTRACT_VERSION 3.0.0`）。

## v0.1.0 — 2026-11-14 M0 骨架（契约 2.2.0）

### 新增

- 契约冻结 2.2.0：12 个 op 原语、`Envelope`、错误码、registry（属性/事件/意图/工具）。
- `Turn` 流水线（play → apply → tick）、模块宿主、LLM 网关、HTTP + SSE 服务端、React Web。
- 示例模块 `trade` / `core` 与 `packages/testkit` 测试工具。
- 六份规范文档与 v2 JSON Schema。

## 未发布 — NPC 环境闲聊气泡 + 任务型后台节流

### 新功能
- 新增 `apps/server/src/ambient-chat.ts`：每 30s 为「有人活跃的房间」产 1~2 句 NPC 之间的闲聊；只保留在每个房间的内存环形缓冲里（45s TTL、每人最后一句、最多 3 条），不写 EventLog、不写记忆。
- `GET /map` 额外返回 `chatter[]`；前端 `MapViewport` 按 `speakerId` 把气泡贴在 NPC 头顶（随地图缩放、不挡点击），地图轮询 12s → 6s。
- `content/sim/policy.json` 新增 `chat.ambient{enabled, intervalMs, ttlMs, maxBubbles, activeWithinMs, maxRoomsPerBeat}`。

### 修复（试玩反馈：NPC 自己的移动）
- 自动时钟到 `maxTick` 后默认继续停住；新增 `clock.autoAdvancePhase`（代码默认 false，本分支 `content/sim/policy.json` 设为 true），开启后到顶自动换段，房间不再永久停摆；这是对 D22「时钟不切 phase」的显式例外，docs/06 与 content/sim/README 已同步。
- `NpcDecisionService`：`stay` 租约也算空闲（此前只认「完全没租约」，日程写好 stay 后候选永远为空）；不再排除与玩家同地点的 NPC（talk 冻结仍由租约保护）；`parseDecision` 支持推理文字后的 JSON（`lastJsonObject`）；move 租约 `remaining` 2 → 1，下一拍就走。
- `RoomActivity`：新增 `touch()`/`idleSince()`；`/map`、`/state` 读接口记活跃。`SimClock.skipRoom` 与 `AmbientChat.isIdle` 据此跳过 30 分钟没人进过的房间，避免给几十个历史档逐个调模型把上游打满。

### 验证
- `typecheck` 0 错；`vitest` 138 文件 / 1123 例全过；`check:contract` 9/9（CONTRACT_VERSION 3.11.0）。

## 未发布 — 主线剧情 P0《空白页》（story 模块 + 开场 OP）

> 只加内容与一个新模块：**零引擎改动、不新增 op、不新增事件、不新增依赖**。契约版本不变（3.8.0）。

### 新增
- **`content/modules/story/`**：主线推演模块（`manifest.json` + `logic.ts` 纯函数 + `module.ts` + 13 例单测）。触发时机是既有 `map.tick` 的五个时段，产出只有 `attr.set`。
- **`content/story/`**：`meta.json`（`fCap`=2.7 等剧本参数）、`arc.json`（OP 分镜 + 14 个节点 + 5 条结局）、`fate.json`（5 道命痕 + 4 条逆命）。
- **7 个 `story_*` 属性 + 6 个 `access_*` 解锁属性**：均 `secret` + `hidden`，加在 `content/registry/attrs.json`。
- **开场 OP**：`apps/web/src/opening.ts` + `OpeningScene.tsx`，星露谷式七镜（盖章声 → 无署名的信 → 校车到站 → 闸机 → 林静不抬头 → 台阶上被撕走的那页 → 标题《空白页》），点击/空格前进、Esc 跳过、只播一次。
- **`apps/server/src/story.module.test.ts`**：真实链路 4 例（真实 createApp + ModuleHost + FileStore，断言事件日志里真的出现 `story_*`）。
- **`docs/12-主线剧情模块.md`**：谓词文法、推进语义、F 公式、已知限制。

### 变更
- 无。玩家可见行为只在「时间段推进」时多出几笔 `attr.set`。

### 已知限制
- `/state` 尚未过滤 `secret`（issue #74）：玩家能在 `/state` 读到 `story_*`；提示词侧安全（只渲染 public）。
- P1 的关门表、简报注入 sceneText、逆命写入都还没接。

## 未发布 — 交互手感：OP 逐字、对话距离门槛、v2 台词逐字

### 新增 / 变更
- **开场 OP 逐字**：七镜改为逐字打出（55ms/字，标点停顿 180/320ms），带闪烁光标；点一下先把这一镜打完，再点进下一镜，打完停留后自动前进。
- **对话距离门槛**：校园大地图 `TALK_DIST=140`、室内 `TALK_DIST=110`；NPC 不在范围内时点击无效（按钮 title 变「离得太远，走近一点」），ChatPanel 再用地图上报的 nearby 列表兜一层。
- **群体/公开说门槛**：`broadcast` / `addressed` / `dm` 都要求参与者在身边；`addressed`/`dm` 还要求目标在 nearby 内；「让他们继续聊」同样要求周围有人。被拦时在输入区上方给出原因。
- **v2 台词逐字**：新增第二台打字机（id 段从 900000 起），只有**新增**的会话行才逐字打；换房/恢复历史时整批直接铺满，不重播。

### 已知限制
- 距离判定来自地图组件的实时坐标（每 160ms 一次），与「头顶气泡」用的是同一套阈值；
- OP 每浏览器只播一次，重看需清 `ecust.galgame.opening.op_blank_page`。

## 未发布 — 对话界面分层：对话框 / 旁白 / 动作 / 走近引导

### 变更
- **对话框只在与 NPC 交互时出现**：`.dialogue-box` 仅在 `talking` 时渲染，显示当前对话对象的名字与它最近一句台词；不在对话中时整块不出现，台词回到旁白流。
- **同一句不会出现两次**：被对话框展示的那一行会从日志里移除（按 id 过滤）。
- **只认对话对象说的话**：按「名字：」前缀匹配，和林静聊天时不会把白晓通的上一句塞进对话框。
- **旁白 / 台词 / 动作三分离**：新增 `LineKind = "action"`，`conversation-view` 把 `channel=action` 映射过去；日志里动作行改成斜体并自动加括号，不再和叙述同款式。
- **乐观行同步**：`pendingLinesFor` 的动作行也改成 `action`，避免先按旁白样式闪一下再变。
- **走近引导**：点够不着的 NPC 时，该 NPC 出现 2.2 秒虚线脉冲圈 + 名字后缀「· 走近一点」，不再静默无反应（校园与室内两套地图都加了）。
- **对话框里也能逐字**：`App` 把 v2 会话行的打字机 `activeLine` 也传给 `typing`，对话框显示的是正在打的那半句。

### 已知限制
- 动作行的括号由 CSS 伪元素添加，若文本自带括号会重复（暂未去重）；
- 对话框在没有台词时显示「……」占位。

## 未发布 — NPC 自主对话（去掉手动按钮，改为走近后自动发生）

### 变更
- **删除「让他们继续聊」按钮**：不再由玩家手动触发 auto 回合。
- **自动 NPC 对话**：每 12 秒扫描一次，满足以下全部条件才触发一轮（服务端 `maxAutoRounds=3`、`minReplyIntervalMs=30s` 仍会再限一次）：
  1. 至少两位 NPC 在玩家身边（地图按 `TALK_DIST` 上报）；
  2. 这两位 NPC **彼此距离 ≤ 260 世界单位**（真的站在一起，不是隔着一个书架）；
  3. 距离上一轮自动对话 ≥ 75 秒。
- **动机来源不变**：auto 回合仍是既有的 NPC agent（按 `content` 里的人设与在场关系发言），没有新增 LLM 调用路径。

### 已知限制
- 「走到一起」目前是**判定条件**，不是**行为**：NPC 位置仍由 `map.tick` 的日程移动决定，不会主动走向彼此；要让他们互相走近需要在地图模块里加寻路接近逻辑。
- 自动对话的台词尚未带主线简报（P1 未做），所以还不会主动聊示波器/撕页的事。

## 未发布 — 推理板端点（CONTRACT_VERSION 3.8.0 → 3.9.0）

### 新增
- `POST /api/v1/rooms/:roomId/deduction/:action`（`board` / `link` / `accuse`）：推理板动作直接出结果，**不进对话回合、不烧 LLM**；写入仍经 `Arbiter.apply`（atomic，`cause.type="tick"`）。
- `apps/server/src/deduction.service.ts`：模块工具 → 提案 → 裁决 → 快照，一条链路。
- 前端推理板：面板数据来自 `deduction_board`（public 属性），动作走新端点，返回 `board` 快照可直接刷新面板。

### 契约
- `docs/03-接口总表.md`：新增 §5.2.13、§10.29 变更表；顶部版本号同步 3.9.0。
- `packages/shared/src/contract/version.ts`：`CONTRACT_VERSION = "3.9.0"`（minor：只增端点与可选入参，旧调用原样可用）。

### 判等与兜底
- action 不在闭集 / `accuse` 缺 `{question,answer}` → 400 `E_SCHEMA_INVALID`；
- 推理模块未加载（如内容目录缺失）→ 404 `E_TOOL_NOT_FOUND`；
- 裁决拒绝 → 409 `E_PRECONDITION`。

## 未发布 — 推理判定器 P2（三票 + 守门 + 审计）

### 新增
- `judge.ts: makeModelJudge()`：三票并行、`temperature=0`、同结论达多数才采用；提示词只给已掌握证据与闭集候选。
- `judge.ts: aggregateVotes()` / `parseModelVerdict()`：坏输出 = 废票，自然语言包 JSON 可救回，缺 `solutionId` 作废。
- 守门收紧：模型只有「成立（过作者门槛）」与「不成立」会被采用；`insufficient/undecided/抛错` 一律回落规则——缺口提示必须确定性。
- 审计旁路：`<dataDir>/deduction-audit.jsonl`（含三票明细、聚合结果、回落原因），不进世界状态。
- `docs/13-推理引擎.md`：数据、判定链、守门、审计、接入点、限制。

### 变更
- 案卷 `judge.kind` 由 `rule` 改为 `model`（`votes: 3`）。
- `deduction` manifest 预算：`maxLlmCallsPerRoomHour 0 → 12`、`maxTokensPerTurn 0 → 1600`。
- 判定缺口文案改用案卷 `hint`（不再把结论名当缺口打出）。

### 验证
- `content/modules/deduction` 31 例（含 13 例模型判定器）
- 真实链路：端点触发一次指控 → 3 票 `insufficient` → 回落规则 → 玩家看到确定性提示；审计文件写入 2 条记录

## 未发布 — 推理引擎 P0 修复包

### 修复
1. **`q_why` 永远判不对**：问题改为「每题自带答案闭集」（`questions[].answers`），动机题不再复用人物候选；`accuse` 校验答案必须属于该题，跨题提交 → `E_SCHEMA_INVALID`。
2. **端点无频控**：`accuse` 同一房间 **4 秒冷却 + 每小时 12 次**（≈36 次模型调用），超限 429 `E_RATE_LIMITED`；board/link 不受影响。
3. **模型理由直接展示给玩家**：`contradicted` 只回作者文案「不成立。现有证据支持不了这个判断。」，模型 reason 只进审计，避免幻觉/剧透。
4. **服务端静态 import content 模块**：`deduction.audit.ts` 改为动态 import + try/catch，内容模块语法错误不再拖垮服务启动（与 ModuleHost 的 fault-soft 一致）。

### 变更
- 推理板前端：指控按问题分组渲染（不再固定用第一题）。
- `manifest.budget.maxLlmCallsPerRoomHour` 12 → 36（12 次指控 × 3 票）。
- `docs/03` §5.2.13 补频控说明。

### 验证
- `content/modules/deduction` 34 例（新增 3 例 P0 回归）
- `apps/server/src/deduction.route.test.ts` 9 例（新增 2 例频控）

## 未发布 — 契约 3.10.0：错误码补登记 + 发射点巡检

### 修复
- 引擎发射但未登记的 3 个错误码补进 §7 与 `errors.ts`：`E_MODULE_LOAD`、`E_TOOL_NOT_FOUND`、`E_ABORTED`。
- `ModuleOutcome.error.code` 从 `string` 收紧为 `ErrorCode`：模块自造码也必须在契约里（编译期拦截）。

### 工具
- `check:contract` 新增第 9 项：扫描 `packages/engine`、`apps/server`、`content/modules` 里所有 `code: "E_..."` 发射点，必须全部已登记（防止"文档绿、代码抛未登记码"的漂移）。
- 汇总行改为动态计数（不再硬编码"8 项"）。

### 测试
- `modules.limits.test.ts` 的测试夹具从自造码 `E_DENY` 改为已登记的 `E_FORBIDDEN`。

## 未发布 — 复审 P0（A1）：封模型写入口 proposal-guard

### 新增
- `content/registry/protected-attrs.json`：模型不得直接写入的属性表（`story_*` / `deduction_*` / `access_*`），数据驱动、不在代码写死键名。
- `apps/server/src/proposal-guard.ts`：
  - `sanitizeModelPayload`：丢弃模型 `proposals` 里的 `entity.create` 与受保护属性的 `attr.set`/`attr.delta`，其余原样保留；
  - `guardLlm`：包一层 `LlmPort`，只在确有丢弃时重写 `raw`/`json`（避免影响既有解析与日志）。
- `bootstrap.ts`：Turn / GossipAgent / NpcAgent / MapService 全部改用 `guardedLlm`；`LlmSettings` 仍持有未包装的 switch 以便切换模型。

### 为什么在这一层
`turn.llm.ts` 从 `res.raw` 解析 proposals，模块提案与模型提案在同一个 `Arbiter.apply` 批（cause=turn）合并；在 Arbiter 层按 cause 过滤会误伤 `trade`/`study` 的合法 `entity.create`。只有 `LlmPort` 能区分「模型产出」与「模块产出」。

### 验证
- 单元 9 例：受保护键表加载、丢弃规则、json 同步重写、干净输出不改原文、坏 JSON 不处理。
- 真实链路 1 例（真 DefaultTurn + 真 Arbiter + 真 EventSourcedStore + 真 registry）：恶意提案（`entity.create` + `story_step="end_x"` + 正常 `attr.delta`）→ EventLog 里**没有** `entity.created`、没有 `story_step` 的 `attr.changed`，`stamina` 照常 -5。
- 全量：1104 例 / 1100 通过 / 4 skipped / 0 失败；`check:contract` 9/9。

## 未发布 — 复审 P0（A2）：7 条功能缺陷

1. **两问分别结案**：`deduction_solved` 改存 `q_who:sol_x,q_why:sol_y`，q_who 结案后 q_why 仍可提交；旧存档只存 solutionId 也能识别（兼容）。
2. **`contradicted` 有升级路径**：模型说「不成立」只有在「答案确实不是作者解」时才采纳；玩家答的是正确方向、只是证据不足时回落规则，给出「还缺什么」的提示。
3. **删 `?? solutions[0]` 回退**：题目没有作者解 → `E_SCHEMA_INVALID`（不再用错门槛）。
4. **`apply` 带 `expectedSeq`**：`DeductionService` 先取当前 seq 再 apply，读取与写入之间被并发改过 → 整批 `E_SEQ_GAP`，不覆盖。
5. **看板刷新**：动作响应始终返回最新 `board`；前端打开推理板时自动拉一次快照。（真正的多端推送需要新 SSE 通道 = 契约变更，本 PR 不做，记入已知限制）
6. **频控落盘**：`AccuseLimiter` 状态写 `<dataDir>/deduction-limits.json`，重启后冷却与小时上限仍生效；坏文件从空状态开始。
7. **`playerOf` 收敛**：新增 `content/lib/players.ts` 的 `playerIdOf`，deduction 模块与服务端共用一份实现。

### 验证
- 新增 10 例：频控落盘/重启/坏文件/结构、`apply` 带 `expectedSeq`、`playerIdOf`、两问分别结案 + 兼容旧档、`contradicted` 采纳边界。
- 全量：1116 例 / 1112 通过 / 4 skipped / 0 失败；`check:contract` 9/9；`build:web` 成功。

## 未发布 — 复审 P0（A3）：文档口径对齐实现

- `docs/03` §5.2.13 / §10.29：「不调 LLM」修正为「默认不调；案卷配 `judge.kind="model"` 时每次 `accuse` 最多 3 票」，并在 §10.30 变更表补文档修正行。
- `docs/03` §5.2.13：补「频控状态落盘，重启后仍生效」「`apply` 带 `expectedSeq`，并发 → `E_SEQ_GAP`」「变更通知当前只有响应内快照，无 SSE 推送」三条语义。
- `docs/13` 重写：
  - 新增 §2「`secret` 不是写保护，也不负责出站裁剪」——`/state` 按 `docs/03` §5.2.5 原样返回 attrs；
  - 新增 §4「模型写入口保护」——`proposal-guard` 规则与「为什么在 `LlmPort` 而不在 Arbiter」；
  - 判定链补「`contradicted` 只在答案确实不是作者解时采纳」与升级路径；
  - 重放/幂等补「按问题结案」「`expectedSeq` 并发拒绝」；
  - 已知限制补 A5 未完成、无多端推送、三票同模型。
- `docs/12` §6：把「`/state` 不做 secret 过滤」从"等 #74 修"改为「按 `docs/03` 的既有口径，不是 bug」，并列出 `maxFPerAct1`/`maxMarksPerAct`/`closures`/`echo`/`detect`/`window`/`story_counters` 等未接线字段，避免换剧本作者误以为生效；同步 OP 挂载位置已移到 `App`。

## 未发布 — 复审 P0（A5）：答案移出 attrs，契约 3.11.0

- `ModuleOutcome` 新增可选 `data?: unknown`（契约 **3.11.0**，只增字段）：模块把「不该进 `WorldState.attrs` 的运行时状态」交调用方持久化，引擎不解释、原样透传。
- 新增 `apps/server/src/deduction.state.ts`：`<dataDir>/deduction/<roomId>.json` 运行时投影（`{solved:{questionId→solutionId}, facts[]}`）；缺失/损坏时从 `deduction-audit.jsonl` 的 `accepted=true` confirmed 记录重建。
- `DeductionService`：调用模块前读投影并以 `caseState` 传入；模块回传的 `data` 合并落盘（原子 tmp→rename）。
- deduction 模块：
  - 带 `caseState` 时**不再写** `deduction_solved` / `deduction_facts` / `deduction_verdict`（改由 `data` 回传）；无 `caseState`（对话 intent/旧存档）保留旧写法；
  - `deduction_board` 快照只给已解开的 **questionId**，不再写 `solutionId`（`/state` 是原值通道，board 是 public）；
  - `link` 无论是否推出新结论都同步看板。
- 审计：`guardJudge` 被采用的回落结论补一条 `accepted:true` 记录（投影重建依赖它）；模块审计记录补 `roomId`。
- 前端：推理板按题禁用已解开的题，显示「已结案 N/M 题」。
- 文档：`docs/03` §2.2 + §10.31 + 版本头 3.11.0；`docs/13` §2/§5/§7/§10 同步。

### 验证
- 新增 6 例：投影保存/读取/坏文件重建/房间隔离、服务端传 `caseState` 与落盘、跨请求保持、模块投影模式不写 attrs、board 不含 solutionId、无投影时旧行为不变。
- 全量：1126 例 / 1122 通过 / 4 skipped / 0 失败；`check:contract` 9/9（3.11.0）；`build:web` 成功。

## 未发布 — 复审 #164 F1（B1/B2）：封口真正闭环

- `proposal-guard` 的解析改成与引擎 `turn.parse.ts` **等价**（平衡括号 + 去尾逗号 + 剥外层围栏），并加对拍测试：同一批原文下 `parseModelObject` 必须等于引擎 `parseTurn`。
- **fail-closed**：json 模式解析失败 → 抛 `E_LLM_FORMAT`（Turn 自动重问），不再"解析失败就放行"。
- **只信 `res.raw`**：Turn 只读 raw；`res.json` 与之不一致时以 raw 为准（修「json 干净 / raw 恶意」绕过）。
- 模型侧**一律禁止 `plot.upsert`**（可凭空造剧情线、改 guard/痕迹/禁说项）；夜间密谋仍走导演通道。
- 新增回归用例：尾逗号、尾随 `}`、json≠raw、fail-closed、`plot.upsert`、非 json 散文路径、合法 `attr.delta` 不误伤；chain 测试用真 DefaultTurn + 真 store 复现绕过构造，断言 EventLog 无 `entity.created` / `plot.upserted` / `story_step`。

### 验证
- `proposal-guard.test.ts` 11 例、`proposal-guard.chain.test.ts` 2 例通过。
- 全量（临时叠加 #157 引擎修复后，Windows 本地）：见提交说明。

## 未发布 — 复审 #164 F2（B3/B5）：投影可恢复 + 旧档不再被遮蔽

- **B5**：`DeductionStateStore.load()` 在没有投影文件时返回 **`undefined`**（不是空对象），模块回落 attrs 旧写法；空投影不落盘。首次端点调用会把旧档里的 `deduction_solved/_facts` 迁移进投影（模块通过 `data` 回传）。
- **B3**：
  - `judge.kind="rule"` 的房间也产 `accepted:true` 的 confirmed 审计记录（新增 `auditedRule`），否则投影丢了永久无法重建；
  - 审计记录统一带 `roomId`；
  - 投影纳入归档：`SaveArchive` 新增可选 `deduction` 字段（`buildArchive` / `ArchiveSchema` / `export-save` / `import-save`），导入时写回 `data/deduction/<roomId>.json`；**缺失不阻塞导入**（旧档/非推理玩法）。
- 测试：投影缺失返回 `undefined`、模块真实审计记录（含 roomId）可重建「已结案」、归档 `deduction` round-trip 与坏结构 fail-closed。

### 验证
- `deduction.state` 5 例、`save-archive` 7 例、deduction 模块 28 例等通过（含真实审计重建用例）。

## 未发布 — 复审 #164 F3+F4（B4/B6）

- **B4 双路径收口**：删除 deduction 模块的 `intent` 与 manifest 的 intents/keywords；`accuse`/`link` 只接受服务端端点（`viaEndpoint`），对话/LLM 工具调用返回提示且**不产提案**（不再写 attrs）；`board` 仍可被 LLM 调用（只读 + public 快照）。
- **B6 并发与持久化**：
  - `DeductionService` 改为**先取 `expectedSeq` 再 `snapshot`**（与 map.tick 同规；不再被旧快照骗过）；
  - 投影写入按房间串行（进程内 mutex）+ 唯一 tmp 名 + `fsync` 后 rename；
  - 投影落盘失败不再静默：响应新增可选 `warning`（`docs/03 §5.2.13` 已登记），服务端同时 `console.warn`。
- 测试：B4 收口 3 例（无 viaEndpoint 不产提案 / intent 已删除）、seq 顺序、viaEndpoint 透传、落盘失败 warning、并发 save 串行。

### 验证
- deduction 模块 46 例、state 6 例、service 12 例通过；全量（临时叠加 #157 后）见提交说明。

## 未发布 — 复审 #164 F5+F6（I1/I2）

- **I1 频控语义**：`AccuseLimiter` 拆成 `check()`（只读，不扣次数）与 `commit()`（动作真正执行后才记账）；失败/中断不消耗配额。写盘改 tmp + fsync + rename 原子写。
- **I2 按玩家隔离**：投影路径改为 `data/deduction/<roomId>/<actorId>.json`；旧版房间级文件读取时自动迁移；审计记录补 `actorId`，重建按 room+actor 过滤（早期无 actorId 的记录按单玩家兼容）。归档 `deduction` 字段改为 `actorId → 投影`，导出/导入逐个玩家处理。
- **`playerIdOf` 合流**：`content/modules/map`、`content/modules/story` 的本地 helper 删除，统一用 `content/lib/players.ts`（deduction 模块与 server 已用）。
- 测试：check/commit 语义（失败不计次）、落盘结构、按玩家隔离、旧档迁移、重建 actor 过滤、归档 actor 映射。

### 验证
- service 12 例、state 8 例、archive 7 例、deduction 模块 46 例通过。

## 未发布 — 复审 #164 F7+F8（I5/I6/I4）

- **I5 测试补齐**：`proposal-guard.chain` 新增真 `FileStore` 用例（模块合法 `entity.create` 保留、LLM 恶意提案被丢弃）；尾逗号/尾随 `}`/plot.upsert/合法创建/重启/并发/旧档迁移/审计重建均有覆盖；把 UI 文案断言改成结构断言（`proposals`/`data`/`ok`），保留「模型理由不得出现在玩家可见文本」的安全断言。
- **I6 保护表热重载**：`protectedKeysProvider` 按文件 mtime 重载，坏文件沿用上一份（不放行全部）；bootstrap 改用 provider，换剧本/改 registry 不必重启。
- **I4 文档**：`docs/03 §10.31` 补「答案去向 / 单实例边界 / 旧档迁移 / 发射码巡检」；`docs/13` 重写 §10 已知限制并新增 §11「复审 #164 闭环记录」。

## 未发布 — 推理引擎自检修复：无投影时不得回落 attrs 写答案

自检发现：`DeductionService` 只在**已有投影**时才传 `caseState`，于是新游戏/旧档的首次指控会走模块的 legacy 分支，把 `deduction_solved`（含 solutionId）写回 attrs —— 等于把 A5 的漏洞重新打开。

修法：
- 端点**始终**传 `caseState`（新游戏为空投影）+ `migrateLegacy: true`；
- 模块**任何路径都不再写** `_solved` / `_facts` / `_verdict`（旧档状态只在读取时并入投影）；
- `warning` 在前端推理板以 `⚠` 前缀展示（之前只写日志/响应，玩家看不到）；
- 补测试：端点空投影首调用也不写 attrs（data 回传）、服务端参数断言（caseState + migrateLegacy）。

### 验证
- deduction 模块 46 例 / service 12 例 / state 6 例通过；全量（临时叠加 #157）见提交说明。

## 未发布 — 复审 #165 P1/P2 修复

- **P1-1** 受保护键 provider 首读失败改 **fail-closed**（无缓存即抛错，绝不返回空集合）；bootstrap 启动先 `loadProtectedKeys()` 精确校验。
- **P1-2** 模型侧 `entity.update` 一律丢弃（防覆写标记实体 tags 伪造推理线索）；chain 用例断言 `entity.updated` 不进 EventLog。
- **P2** 投影路径文档统一为 `data/deduction/<roomId>/<actorId>.json`（`docs/02`/`docs/03`/`docs/13` + 代码注释）；删除 §2 intent 残留；错误码改 `E_TOOL_NOT_FOUND`、内部异常回 503 `E_STORE_FAULT`；§10.31 表格行拆正；OP 恢复「只看一次」门 + `?op=1` + 仅游戏分支渲染；`link` 补旧档迁移；推理端点包异常收口；accuse 按房间串行（频控原子）。
- 测试：guard 首读失败/先好后坏/`entity.update`、chain 恶意 `entity.update`、并发 accuse、路由 503、link 迁移。

### 验证
- guard 14 例、deduction 模块 47 例、service 14 例、route 10 例；全量（临时叠加 #157）见提交说明。

## 未发布 — 复审 #165 第二轮（P1 并发投影 + P2 四条）

- **P1 投影「读-改-写」丢更新**：三种 action（board/link/accuse）全部按房间串行；新增 `DeductionStateStore.update()`——在写链内**重新读取当前投影 → 合并 → 写**，不再用请求开头的 stale `previous` 直接覆盖；`load()` 的旧档迁移也走链内合并；补并发 merge 用例。
- **P2-3 board 旧档迁移**：`deduction.board` 工具转发 `migrateLegacy`（旧档首开看板即迁移）+ 模块用例。
- **P2-1 状态码映射**：`E_SEQ_GAP` / `E_STORE_FAULT` → **503 + `retryable:true`**，`E_MODULE_FAULT` 等内部错误 → 500（不再一律 404）；客户端对 board/link 的可重试错误自动重试一次；补路由用例。
- **P2-2 判定成本**：`E_SEQ_GAP` 有界重试一次（重取 seq 再 apply，**不重跑判定**）；最终失败计入频控（判定已执行），防止用并发冲突绕过配额；`docs/03 §5.2.13` + `docs/13 §7` 写明取舍。
- **P2-4 chain 证据**：fixture 改为**真实非 canon 标记实体**（`kind=fact` / `origin=system` / tags `investigate`+`plot:`+`actor:`+`leaks:`）+ 扁平 `tags` 参数 + **阳性对照**（同一提案不经 guard 会真的改 tags）；`docs/02` op 表 row4 修正为 `{entityId, name?, tags?, status?}`。
- **P3**：`entity.tombstone` 与 `entity.update` 同层丢弃；bootstrap 给 `guardLlm` 传 `onDrop` 日志；`types.ts` / `DeductionBoard` 注释修正；`docs/02` 补 `protected-attrs.json` 清单；`docs/03 §7` 补 `E_PRECONDITION` 新触发；`docs/13` §4/§7/§8/§9/§10/§13 同步。

### 验证
- 本批新增用例：state 并发 merge、service `E_SEQ_GAP` 重试与失败计次、route 503/500 映射、board 迁移、chain 阳性对照。
- 全量（Windows，临时叠加 #157 引擎修复）：**1154 例 / 1150 通过 / 4 skipped / 0 失败**；`check:contract` 9/9（3.11.0）；`typecheck` 0；`build:web` 成功。

## 未发布 — 处理 #166 review 继承自 #165 的 2 条

- **P1 失败指控被恢复成已结案**：审计 `accepted=true` 只代表判定通过，不再作为恢复依据；新增 `type:"commit"` 提交标记（Arbiter apply 成功后才写，append 走进程内串行队列），`rebuildFromAudit` 只认 commit 标记；补"只有 accepted 不恢复"回归用例。
- **P2 冲突重试提交旧看板**：E_SEQ_GAP 时不再用旧快照生成的提案重试，改为重读快照、重算投影与提案后再提交一次（仅一次）；指控频控按最终结果计次。测试同步改为"冲突后重算提案（模块跑两次）"。
- 说明：本分支缺 #157 的 Windows fsync 修复，路由级测试需临时叠加该修复后运行；#157 合并后本修复随 #166 rebase 带入。

## 未发布 — 星露谷式玩法线（#166 压平到 #165 `dee3280`）

> 本分支已 rebase 到最新 #165 head，去掉了临时引擎提交 `815e206`（#157 的 fsync 修复，待 #157 合并后由 base 提供）。

- **物品与社交**：`content/items/catalog.json`、`social` 模块（送礼/每日首聊/礼物偏好图鉴）、`POST /social/:action`（契约 4.1.0 并入）、背包 `InventoryPanel`、NPC 立绘对话 `NpcDialogueBox`。
- **可玩性 P0–P2**：快捷动作条/Toast、校园兼职 `jobs`、睡觉 `rest` + `/rest/sleep`（契约 4.1.0 并入，含 `rest_pending` 续跑）、NPC 主动消息 `whispers` + 微信未读角标、课堂答题 `study.quiz`、线索拼图 `clues`、鼠标点击移动、快捷动作收纳。
- **复审修复**：送礼整句解析、背包 tombstone、并发好感、姓名遮罩、玩法按钮走 v1、未读水位、恢复标记与冲突重算等（详见 PR #166 评论）。

## 未发布 — 处理 #166 owner 第三轮审阅（P0 基线 + P1/P2）

- **P0**：本分支重建为「#165 `dee3280` + 单一 #166 提交」，去掉临时引擎提交 `815e206`；diff 只含 #166 自身文件。
- **P1-1**：rest 恢复量改为体力+25/专注+25/饥饿+20（引擎 `maxDeltaPerTurn=25` 上限），docs/03 写明实际恢复量。
- **P1-2**：`recoverOnly` 路径不再要求宿舍（离开宿舍/换房也能补恢复），docs/03 同步。
- **P1-3**：§10.32/§10.33 注明错误码 37→40 为引擎发射码补登记，非本批新增业务拒绝码。
- **P2**：rest 路由 `E_SEQ_GAP`→503 `retryable`、匿名房玩家角色兜底；social cause 改用 `social` 类型；social 测试改用 canon 名「林静/周明远」；新增 social/rest 真实 `app.inject`+FileStore 探针；点击移动不可达点 20 帧后放弃；toast/nudge 定时器卸载清理；局内面板打开时数字键不再穿透候选快选；deduction 大文件拆分（service/limiter、judge/model、module/case-state/plots、测试拆分）。
- 文档：docs/14 状态同步；CHANGELOG 记录本轮。


## 未发布 — #166 rebase 到最新 main（契约 4.1.0）

- main 已合入 #157/#164/#165/#167/#168（《闭架》调查 + V2 对话），契约 4.0.0；#166 已 rebase 到 `701ec79`，分支只保留自身提交；
- 契约 4.0.0 → **4.1.0**：§5.2.15 社交动作端点、§5.2.16 睡觉端点、§10.65 变更记录，保留 main 的《闭架》调查端点等全部内容；
- 适配：旧主线数据（`content/story/arc.json`、`fate.json`）已随《闭架》迁移删除，因此移除旧「主线日志/命痕/结局档案」面板（`quest.ts`/`QuestPanel.tsx`/`quest.test.ts`/J 键）；快捷动作条保留 观察/交谈/更多，背包仍 `I`；事件提示改为「命痕更新」；
- deduction 拆分适配 main 的 `case-content.ts`（`active.json` 案卷）；测试文件沿用 main 的新夹具与用例；
- 验证：typecheck 0；check:contract 10/10（4.1.0）；build:web 通过；本机全量 1882 例中 1872 通过，余 6 项为 Windows 本机既有环境/竞态（`turn.action-points` 等在 clean main 同样复现）。

## 未发布 — 主线彻底替换为《组会前夜，我的数据失踪了》（lab305）

- **剧情**：原《闭架》15 步刑案线整体下线；新主线 8 步（s1–s8）——305 空模板 → 值班室监控 → 裴砚“别声张” → 陆可欣的重测表/恒析报告/匿名帖 → 温如故原始谱图 → 孙静怡的负责人变更 → 程亦舟的去年 → 答辩现场四结局；全程无伤亡/暴力/恐怖元素，玩家改为化工学院大三宋知夏。
- **重要 NPC（7 人，全新）**：裴砚（“坏师兄”反转）、程亦舟、陈一乐、陆可欣、温如故、秦师傅、孙静怡；立绘 + 四向站立/行走像素小人全套；旧 7 人立绘、小人与旧主角素材下线。
- **玩法**：`/story/inspect`、`/story/verify`（Jev 判定）、`/story/ending` 通用链路不变；新任务 id 为 s1–s8（不触发旧 t1–t6 专用判定/自动推进）。
- **素材**：新立绘 8 张（含主角宋知夏正常头身比）、像素小人含真实行走帧（7 人同图 2×4 生成，站/走一致）；预览见 `docs/assets/lab305/_new-sprites-preview.png`。
- **测试**：旧《闭架》专用测试 61 个文件下线，新增 `apps/server/src/lab305-story.test.ts`（数据完整性 + 8 步核对链 + 前置拒绝 + 道具查看 + 四结局）；`scenarios.test` 同步新开局。
- **兼容**：内部 `scenarioId` 仍为 `closed_stacks`（避免大范围重命名）；`docs/03`/`docs/12` 标题与说明、`openings.json` 同步；旧《闭架》详细设计文档待逐步归档。

## 未发布 — 首页 5 入口回归 / 普通 NPC 回场景与巡游 / UI Phase 1

- 首页恢复 4 个旧主角入口（转学生/贫困生/学生会新人/大一新生）+ 新主线「组会前夜」置顶默认推荐（旧 4 个为沙盒开局）。
- 剧情房加入 canon 7 名普通 NPC（周明远/林静/马骁/严守一/金满堂/白晓通/卢铁，原立绘/四向小人从历史恢复）；全部显示真名；普通 NPC 不参与 8 步核对。
- NPC 巡游：新增 `story-roam.ts`（12s 一拍）——普通 NPC 相邻地点自由走动；重要 NPC 仅当对应步骤已完成且非当前目标时 35% 概率短距离移动；只写 move.to + scene.set，不推进时钟；地图端既有走路/入楼/室内出现动画生效；客户端 `/map` 6s 轮询。
- UI Phase 1：顶栏移除「审核」；移除 quickbar 在场 NPC 头像条；移除 dock 重复「推理板」；移除地图 WASD 常驻提示条（点击移动 + 键盘仍可用）。
- 验证：typecheck 0、build 成功、scenarios/lab305/bootstrap 19 项通过；实测 map 14 名 NPC（7 重要 + 7 普通），普通 NPC 13s 内发生位置变化（严守一→实验楼、卢铁→食堂）。

## 未发布 — UI Phase 2（核对区独立 / 更多二级菜单 / 候选 chips）

- 核对区独立：右栏新增「核对证据」卡（独立输入框 + 提交核对 + 证据是否齐/还缺什么提示）；聊天输入框只负责对话/行动；最后一步结局选择时隐藏核对卡；核对失败保留输入，成功自动清空；取消/重试会同步清空。
- 「更多」二级菜单按组：调研（推理板/拼线索）、校园（买东西/兼职/自习/答题/回宿舍/睡觉，按地点/时段动态显示）、角色（背包）。
- 候选行动 chips 移到输入框上方（`.candidate-row`），不再单独挂在错误区旁边；数字键候选不变。
- 调查手记保留在右栏 HUD 内折叠（与目标/线索/进度同一卡）。
- 验证：typecheck 0、build 成功、candidate/candidates/lab305 38 项通过。

## 未发布 — 小窗/窄窗适配 + 室内地图去 WASD 条

- 修复小窗下地图/下方露黑边：`html/body/#root` 撑满、`.app` 用 `100dvh` + overflow hidden、`.app-body/.tab-pane/.world-page` 不溢出；地图与容器底色统一；地图底图强制铺满。
- 响应式布局：≤1180px 收窄右栏/顶栏/小地图；≤960px 改为**地图在上、对话/行动面板在下**，右栏 HUD 自动滚动；≤720px 精简顶栏（隐藏品牌副标题/回标题、缩小地图）；矮窗（≤720px 高）右栏可滚动、更多面板限高可滚。
- 顶栏允许换行；室内地图也移除常驻 WASD 条。
- 验证：typecheck 0、build 成功。
