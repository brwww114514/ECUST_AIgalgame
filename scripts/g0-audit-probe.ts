/**
 * G0 诊断探针（opt-in，不属于 npm test；默认不阻断 CI）：
 *
 *   npx tsx scripts/g0-audit-probe.ts           # 只打印发现，退出码 0
 *   npx tsx scripts/g0-audit-probe.ts --strict  # 有缺陷时退出码 1
 *
 * 目的：把「现状审计」里靠读代码能看见、但现有测试没断言的风险，用真实
 * createApp/FileStore/Arbiter/ConversationHostV2 跑一遍并留下可重跑证据。
 * 不修改生产逻辑；不调用真实模型；输出不含密钥。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { EventLog } from "../packages/engine/src/store.ts";
import { MockLlm } from "../packages/llm/src/mock.ts";
import { AuditGate, DEFAULT_AUDIT_POLICY, NoopAudit } from "../packages/engine/src/index.ts";
import {
  ConversationAudit,
  ConversationHostV2,
  NpcAgent,
  SceneManager,
  loadConversationPolicy,
  loadModes,
  loadSnapshot,
  sessionSnapshotPath,
  type SceneAgentPort,
} from "../packages/engine/src/v2/index.ts";
import { formatDeliveryFor, validateUtterance, deliver } from "../packages/engine/src/v2/index.ts";
import { closedStacks } from "../content/story/closed-stacks/closed-stacks-data.ts";
import { closedStacksKnowledge } from "../content/story/closed-stacks/closed-stacks-knowledge.ts";
import { evidenceShownToNpc, testimonyUnlocked } from "../content/story/closed-stacks/closed-stacks.ts";
import { verifyClosedStacks } from "../content/story/closed-stacks/closed-stacks-verify.ts";
import { createApp } from "../apps/server/src/bootstrap.ts";
import { registerRoutes } from "../apps/server/src/routes.ts";
import { loadLorebook, selectWorldInfo } from "../apps/server/src/lorebook.ts";

process.env.GALGAME_GOSSIP_SCAN_MS = "0";
const STRICT = process.argv.includes("--strict");
const findings: string[] = [];
const notes: string[] = [];

function finding(id: string, text: string): void {
  findings.push(`${id}: ${text}`);
  console.log(`[FINDING] ${id} ${text}`);
}
function ok(id: string, text: string): void {
  console.log(`[OK] ${id} ${text}`);
}
function note(text: string): void {
  notes.push(text);
  console.log(`[NOTE] ${text}`);
}

const dataDir = await mkdtemp(join(tmpdir(), "galgame-g0-probe-"));
const app = Fastify();
const deps = await createApp({
  port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "probe",
  trustUserHeader: true,
  llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
  audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
});
const headers = { origin: "https://galgame.test", "x-user-id": "u_probe" };
registerRoutes(app, deps);

try {
  const created = await app.inject({
    method: "POST", url: "/api/v1/rooms", headers,
    payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
  });
  const { roomId, actorId } = created.json<{ roomId: string; actorId: string }>();
  const path = `/api/v1/rooms/${roomId}`;
  const state0 = await deps.store.snapshot(roomId);

  // 1) 开局记忆已写进事件日志，但进程内 memory 投影是否已经 ingest？
  const npcIds = Object.values(state0.entities).filter((e) => e.kind === "npc").map((e) => e.id);
  const memEvents = (await deps.store.events(roomId, 0)).filter((e) => e.type === "memory.written");
  const seededInLog = memEvents.filter((e) => {
    const content = (e.payload as { content?: unknown }).content;
    return typeof content === "string" && content.includes("地点在图书馆");
  });
  const liveMemories = deps.memory.all(roomId);
  if (seededInLog.length >= npcIds.length && npcIds.length > 0) {
    finding("seed-memory-location", `${seededInLog.length}/${npcIds.length} 个 NPC 的事件日志开局记忆都写「今晚 20:10 左右，地点在图书馆」，与各自实际 locId 无关`);
  } else {
    ok("seed-memory-location", `只命中 ${seededInLog.length}/${npcIds.length}`);
  }
  if (liveMemories.length === 0 && memEvents.length > 0) {
    finding("seed-memory-not-ingested", `事件日志已有 ${memEvents.length} 条 memory.written，但进程内 memory 投影为 0；createRoom 直接 arbiter.apply 后没有 ingest，首局请求读不到开局记忆（重启 rebuild 后才出现）`);
  } else {
    ok("seed-memory-not-ingested", `live memory=${liveMemories.length}`);
  }

  // 2) 这条开局记忆在真实地点的召回里是否真的被用到
  const nowTurn = (state0.clock.day ?? 0) * 100 + (state0.clock.tick ?? 0);
  const recall = await deps.memory.recall({
    roomId, ownerId: "npc_closed_lin", budgetTokens: 500, nowTurn, tags: ["图书馆"], about: [actorId],
  });
  if (recall.length === 0) {
    finding("seed-memory-recall", `林静在图书馆的召回为空（live memory=${liveMemories.length}；即使补 ingest，无地点 tag 的分数约 0.30 < 阈值 0.35）`);
  } else {
    ok("seed-memory-recall", `召回 ${recall.length} 条`);
  }

  // 3) 真实路由查看工作证，然后跑一次「拒绝」核对，看重复调用
  await app.inject({ method: "POST", url: `${path}/story/inspect`, headers, payload: { step: "t1", propId: "lib_stretcher" } });
  let judgeCalls = 0;
  deps.storyJudge = {
    decide: async () => {
      judgeCalls += 1;
      return { answers: { verdict: { choice: "reject", probabilities: { accept: 0 } }, complete: 0 } };
    },
  };
  const rejectionText = "工作证上写着周文英，她今晚是在这里值班吗？";
  for (const id of ["reject-1", "reject-2"]) {
    await app.inject({
      method: "POST", url: `${path}/story/verify`, headers,
      payload: { step: "t1", target: "npc_closed_lin", text: rejectionText, clientTurnId: id },
    });
  }
  if (judgeCalls === 2) {
    note(`同一句被拒后换 clientTurnId 会再调一次 Jev（${judgeCalls} 次），拒绝不是幂等缓存；这是成本/重试策略风险，不是正确性错误`);
  }

  // 4) 接受一次核对，检查解锁后 withheld 是否仍原样存在
  deps.storyJudge = { decide: async () => ({ answers: { verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: 1 } }) };
  const accepted = await app.inject({
    method: "POST", url: `${path}/story/verify`, headers,
    payload: { step: "t1", target: "npc_closed_lin", text: rejectionText, clientTurnId: "accept-1" },
  });
  if (accepted.json().accepted !== true) throw new Error(`probe accept failed: ${accepted.body}`);
  const state1 = await deps.store.snapshot(roomId);
  const verifyMemEvents = (await deps.store.events(roomId, 0)).filter((e) => {
    const content = (e.payload as { content?: unknown }).content;
    return e.type === "memory.written" && typeof content === "string" && content.includes("老馆员确认：周文英今晚值班");
  });
  if (verifyMemEvents.length > 0 && deps.memory.all(roomId).length === 0) {
    finding("verify-memory-not-ingested", `核对通过写入了 ${verifyMemEvents.length} 条玩家/NPC 记忆事件，但进程内 memory 投影仍为 0；/story/verify 路由直接 arbiter.apply 未 ingest`);
  }
  const linView = closedStacksKnowledge(state1, "npc_closed_lin")!;
  const unlocked = testimonyUnlocked(state1, "npc_closed_lin", "t1");
  if (unlocked && linView.withheld.length > 0) {
    finding("withheld-after-unlock", `t1 证词已交付（testimonyUnlocked=${unlocked}），但 withheld 仍含「${linView.withheld[0]}」；提示词同时要求「不要确认」`);
  } else {
    ok("withheld-after-unlock", "解锁后 withheld 已清空");
  }

  // 5) 共享 premise 是否仍把已被推翻的判断当事实
  const premise = linView.premise.join("｜");
  if (premise.includes("门从里面锁着") && premise.includes("钥匙在她口袋里")) {
    finding("stale-premise", "所有 NPC 的共享 premise 仍写「门从里面锁着，钥匙在她口袋里」；t4 已证明门是撬开的、口袋钥匙是书柜钥匙");
  } else {
    ok("stale-premise", "premise 未同时包含两条旧判断");
  }

  // 6) addressed 的系统 notice 是否被包进 player_input
  const utterance = {
    id: "utt_probe", speaker: actorId, mode: "addressed", target: "npc_closed_lin",
    content: "你好", action: "",
  };
  const present = state1.room.scene.presentIds;
  const bystander = present.find((id) => id !== actorId && id !== "npc_closed_lin") ?? "npc_closed_ma";
  const delivered = deliver(utterance, { recipients: [bystander], modes: await loadModes("content/v2/utterance-modes.json") });
  const actorList = present.map((id) => ({ id, name: state1.entities[id]?.kind === "plr" ? "玩家" : state1.entities[id]?.name ?? id, kind: state1.entities[id]?.kind ?? "unknown" }));
  const rendered = delivered[0] ? formatDeliveryFor(bystander, actorList, delivered[0]) : "";
  if (rendered.includes("<player_input") && rendered.includes("这句话是对")) {
    finding("system-notice-in-player-text", `旁听者看到的「这句话是对…说的」系统 notice 被包进 <player_input>：${rendered.slice(0, 120)}`);
  } else {
    ok("system-notice-in-player-text", "系统 notice 未混入 player_input");
  }

  // 7) target 自指是否被校验挡住
  const selfTarget = validateUtterance(
    { id: "utt_self", speaker: actorId, mode: "addressed", target: actorId, content: "对自己说" },
    await loadModes("content/v2/utterance-modes.json"),
    await loadConversationPolicy("content/v2/conversation-policy.json"),
    present,
  );
  if (selfTarget.ok) {
    finding("target-self", "addressed 模式允许 target=speaker 自指（validateUtterance 只查在场，不查 target!==speaker）");
  } else {
    ok("target-self", "自指被拒绝");
  }

  // 8) 重启后「更早的对话」是否丢失（recentBySession 不落快照）
  const modes = await loadModes("content/v2/utterance-modes.json");
  const policy = await loadConversationPolicy("content/v2/conversation-policy.json");
  const lorebook = await loadLorebook("content");
  const worldInfo = lorebook
    ? (state: typeof state1, _npcId: string, input: string) => {
        const loc = state.entities[state.room.scene.locId]?.name ?? "";
        const pr = state.room.scene.presentIds.map((id) => state.entities[id]?.name).filter((n): n is string => typeof n === "string");
        return { ...(lorebook.authorNote ? { authorNote: lorebook.authorNote } : {}), entries: selectWorldInfo(lorebook, [input, loc, ...pr].join("\n")) };
      }
    : undefined;
  const scene: SceneAgentPort = { describe: async () => "probe scene", summarize: async () => "probe summary" };
  const store = deps.store as EventLog;
  const makeHost = (llm: MockLlm) => new ConversationHostV2({
    store, arbiter: deps.arbiter, registry: deps.registry, memory: deps.memory, modes, policy,
    scene: new SceneManager(scene, () => 1000),
    npc: new NpcAgent({ llm, modes, policy, ...(worldInfo ? { worldInfo } : {}), story: closedStacksKnowledge }),
    audit: new ConversationAudit(new NoopAudit(), DEFAULT_AUDIT_POLICY, new AuditGate({ arbiter: deps.arbiter, store, registry: deps.registry, audit: new NoopAudit(), policy: DEFAULT_AUDIT_POLICY })),
    now: () => 1000,
  });
  const llm1 = new MockLlm({ handler: () => JSON.stringify({ kind: "speak", utterance: { mode: "addressed", target: actorId, content: "答复一" } }) });
  const host1 = makeHost(llm1);
  const session1 = await host1.open({ roomId, participants: [...state1.room.scene.presentIds] });
  for await (const _ of host1.run(session1.id, {
    clientTurnId: "probe-history-1",
    utterance: { id: "utt_probe_1", speaker: actorId, mode: "addressed", target: "npc_closed_lin", content: "第一句会被记住吗？" },
  })) { /* drain */ }
  const snapshot = host1.exportSessions(roomId);
  const llm2 = new MockLlm({ handler: () => JSON.stringify({ kind: "silent", reason: "probe" }) });
  const host2 = makeHost(llm2);
  host2.restoreSessions(snapshot, roomId);
  const session2 = host2.getByRoom(roomId)!;
  for await (const _ of host2.run(session2.id, {
    clientTurnId: "probe-history-2",
    utterance: { id: "utt_probe_2", speaker: actorId, mode: "addressed", target: "npc_closed_lin", content: "第二句还能看到上一句吗？" },
  })) { /* drain */ }
  const p2 = llm2.requests.map((r) => r.messages.map((m) => m.content).join("\n")).join("\n");
  const historyBlock = /【更早的对话】\n([\s\S]*?)\n【这一轮】/.exec(p2)?.[1] ?? "";
  if (historyBlock.includes("（没有更早的对话）")) {
    finding("restart-history-lost", "重启恢复后「更早的对话」为空；recentBySession 是 WeakMap，未随会话快照落盘");
  } else {
    ok("restart-history-lost", "重启后更早对话仍在");
  }

  // 9) 旧档回填：已完成步骤会把证据算成「已向该 NPC 出示」
  const old = await deps.createRoom("solo", "u_probe_old", closedStacks.scenarioId);
  const seq = await store.load(old.roomId);
  await deps.arbiter.apply(old.roomId, [{ op: "attr.set", args: { entityId: old.actorId, key: "story_step", value: "t4" }, by: "probe", reason: "模拟旧档" }], {
    v: 1, id: `evt_probe_old_${old.roomId}`, roomId: old.roomId, seq: seq + 1, ts: Date.now(),
    actorId: "system", type: "room.bootstrap", payload: {},
  });
  const oldState = await deps.store.snapshot(old.roomId);
  const shown = [...evidenceShownToNpc(oldState, "npc_closed_lin")];
  if (shown.length > 0) {
    note(`旧档 step=t4 时，林静的 story_known_evidence 被回填为 [${shown.join(",")}]，没有对应的真实出示事件（按已完成步骤推断）`);
  }

  console.log(`\n=== G0 probe summary: findings=${findings.length} notes=${notes.length} ===`);
  for (const f of findings) console.log(`- ${f}`);
} finally {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}

if (STRICT && findings.length > 0) process.exitCode = 1;
