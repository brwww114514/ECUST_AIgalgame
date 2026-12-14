/**
 * G0 诊断探针（opt-in，不属于 npm test；默认不阻断 CI）：
 *
 *   npx tsx scripts/g0-audit-probe.ts           # 只打印发现，退出码 0
 *   npx tsx scripts/g0-audit-probe.ts --strict  # 有缺陷时退出码 1
 *
 * 边界：所有 HTTP/装配/恢复都走 createApp + registerRoutes；只替换 LlmSwitch 的模型端口
 * （与测试的 spy 同一网络边界），Jev 用本地假判定。直接函数检查（deliver/format/validate/
 * evidenceShownToNpc）会单独标注；模拟旧档不是真实迁移。输出不含密钥。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { EventLog } from "../packages/engine/src/store.ts";
import type { LlmPort, LlmRequest, LlmResult } from "../packages/shared/src/contract/types.ts";
import {
  deliver,
  formatDeliveryFor,
  loadConversationPolicy,
  loadModes,
  validateUtterance,
} from "../packages/engine/src/v2/index.ts";
import { closedStacks } from "../content/story/closed-stacks/closed-stacks-data.ts";
import { closedStacksKnowledge } from "../content/story/closed-stacks/closed-stacks-knowledge.ts";
import { evidenceShownToNpc } from "../content/story/closed-stacks/closed-stacks.ts";
import { testimonyUnlocked } from "../content/story/closed-stacks/closed-stacks.ts";
import { createApp, type App } from "../apps/server/src/bootstrap.ts";
import { LlmSwitch } from "../apps/server/src/llm-switch.ts";
import { registerRoutes } from "../apps/server/src/routes.ts";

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

type Sse = { type: string; data: Record<string, unknown> };
function sse(body: string): Sse[] {
  return body
    .split("\n\n")
    .filter(Boolean)
    .flatMap((block) => {
      const type = /^event: (.+)$/m.exec(block)?.[1];
      const raw = /^data: (.+)$/m.exec(block)?.[1];
      return type && raw ? [{ type, data: JSON.parse(raw) as Record<string, unknown> }] : [];
    });
}
function commitOf(events: Sse[]): Record<string, unknown> | undefined {
  return events.find((entry) => entry.type === "conversation.committed")?.data;
}

class RecordingLlm implements LlmPort {
  readonly calls: { req: LlmRequest; prompt: string }[] = [];
  playerId = "";
  async chat(req: LlmRequest): Promise<LlmResult> {
    const raw = JSON.stringify({
      kind: "speak",
      utterance: { mode: "addressed", target: this.playerId, content: "收到。" },
    });
    this.calls.push({ req, prompt: req.messages.map((m) => `${m.role}:\n${m.content}`).join("\n\n") });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  }
}

interface Runtime {
  app: FastifyInstance;
  deps: App;
  llm: RecordingLlm;
}

const dataDir = await mkdtemp(join(tmpdir(), "galgame-g0-probe-"));
const headers = { origin: "https://galgame.test", "x-user-id": "u_probe" };

async function makeApp(): Promise<Runtime> {
  const deps = await createApp({
    port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "probe",
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  });
  const sw = (deps.settings as unknown as { sw: LlmSwitch }).sw;
  const llm = new RecordingLlm();
  sw.use(llm);
  const app = Fastify();
  registerRoutes(app, deps);
  return { app, deps, llm };
}

async function post(app: FastifyInstance, url: string, payload: unknown): Promise<{ statusCode: number; body: string; json: () => Record<string, unknown> }> {
  const res = await app.inject({ method: "POST", url, headers, payload: payload as Record<string, unknown> });
  return { statusCode: res.statusCode, body: res.body, json: () => res.json() as Record<string, unknown> };
}

async function talk(app: FastifyInstance, path: string, body: Record<string, unknown>): Promise<Sse[]> {
  const res = await post(app, `${path}/conversation`, body);
  if (res.statusCode !== 200) throw new Error(`conversation HTTP ${res.statusCode}: ${res.body.slice(0, 200)}`);
  return sse(res.body);
}

async function verify(app: FastifyInstance, path: string, payload: Record<string, unknown>) {
  return post(app, `${path}/story/verify`, payload);
}
async function inspect(app: FastifyInstance, path: string, step: string, propId: string): Promise<void> {
  const res = await post(app, `${path}/story/inspect`, { step, propId });
  if (res.statusCode !== 200 || res.json().ok !== true) throw new Error(`inspect failed: ${res.body}`);
}
async function move(app: FastifyInstance, path: string, actorId: string, locId: string): Promise<void> {
  const res = await post(app, `${path}/map/travel`, { actorId, locId });
  if (res.statusCode !== 200 || res.json().ok !== true) throw new Error(`move failed: ${res.body}`);
}

function acceptJudge() {
  return { decide: async () => ({ answers: {
    verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } },
    complete: { type: "noul", noul: 1 },
  } }) };
}
function rejectJudge() {
  return { decide: async () => ({ answers: {
    verdict: { type: "choice", choice: "reject", probabilities: { accept: 0, reject: 1 } },
    complete: { type: "noul", noul: 0 },
  } }) };
}

function isCandidateQuestions(questions: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(questions, "support");
}

function candidateAnswers(hit: boolean): Record<string, unknown> {
  const yes = { choice: "hit", probabilities: { hit: 0.99, miss: 0.01 } };
  const no = { choice: "miss", probabilities: { hit: 0.01, miss: 0.99 } };
  const x = { choice: "none", probabilities: { none: 0.9, reverse: 0.05, deny: 0.05 } };
  return { A: hit ? yes : no, B: hit ? yes : no, X: x, support: hit ? yes : no };
}

let runtime = await makeApp();
let { app, deps, llm } = runtime;
try {
  const created = await post(app, "/api/v1/rooms", { mode: "solo", scenarioId: closedStacks.scenarioId });
  if (created.statusCode !== 200) throw new Error(`create room failed: ${created.body}`);
  const { roomId, actorId } = created.json() as { roomId: string; actorId: string };
  const path = `/api/v1/rooms/${roomId}`;
  llm.playerId = actorId;

  // ---------------------------------------------------------------- 1) 种子记忆：错误地点 + 是否 ingest
  const state0 = await deps.store.snapshot(roomId);
  const events0 = await deps.store.events(roomId, 0);
  const memEvents0 = events0.filter((entry) => entry.type === "memory.written");
  const seedEvents = memEvents0.filter((entry) => {
    const payload = entry.payload as { tags?: unknown; content?: unknown };
    return Array.isArray(payload.tags) && payload.tags.includes("闭架") && typeof payload.content === "string";
  });
  const npcIds = Object.values(state0.entities).filter((entity) => entity.kind === "npc").map((entity) => entity.id);
  const locOf = (id: string) => state0.links.find((link) => link.kind === "located_in" && link.from === id)?.to;
  const actualLocs = [...new Set(npcIds.map(locOf).filter((loc): loc is string => typeof loc === "string"))];
  const seedIds = seedEvents
    .map((entry) => (entry.payload as { memoryId?: unknown }).memoryId)
    .filter((id): id is string => typeof id === "string");
  if (seedEvents.length === 0) {
    // G1a：闭架身份/关系/场景改由 closedStacksKnowledge 投影，不再写固定地点 seed。
    ok("seed-memory-location", `闭架房间没有 seed memory（实际 locId=${actualLocs.join(",")}）；身份/关系由 story 投影提供，不依赖随机召回`);
    const initialView = closedStacksKnowledge(state0, "npc_closed_lin");
    if (!initialView?.profile?.includes("林静")) {
      finding("story-profile-missing", "没有 seed memory 时，林静的 story 投影也没有身份/关系");
    }
  } else {
    const staticLocs = seedEvents.filter((entry) => {
      const content = (entry.payload as { content?: unknown }).content;
      return typeof content === "string" && content.includes("地点在图书馆");
    });
    if (staticLocs.length === seedEvents.length && seedEvents.length >= npcIds.length) {
      finding("seed-memory-location", `${seedEvents.length}/${npcIds.length} 个 NPC 的 seed memory 都写“地点在图书馆”，实际 locId=${actualLocs.join(",")}`);
    } else {
      ok("seed-memory-location", `seed=${seedEvents.length}, 静态图书馆=${staticLocs.length}`);
    }
    const liveSeed = seedIds.filter((id) => deps.memory.has(id));
    if (seedIds.length === 0) {
      finding("seed-memory-no-id", "seed memory.written 事件缺少 memoryId，无法核对投影");
    } else if (liveSeed.length === 0) {
      finding("seed-memory-not-ingested", `事件日志 ${seedIds.length} 条 seed memory，live memory 命中 0 条；createRoom 直接 arbiter.apply 后未 ingest`);
    } else if (liveSeed.length < seedIds.length) {
      finding("seed-memory-partial-ingest", `seed memory 只有 ${liveSeed.length}/${seedIds.length} 条进入 live memory`);
    } else {
      ok("seed-memory-not-ingested", `seed memory 已 ingest ${liveSeed.length}/${seedIds.length}`);
    }
  }
  const recall = await deps.memory.recall({
    roomId, ownerId: "npc_closed_lin", budgetTokens: 500,
    nowTurn: (state0.clock.day ?? 0) * 100 + (state0.clock.tick ?? 0), tags: ["图书馆"], about: [actorId],
  });
  note(`林静开局 memory.recall=${recall.length} 条；必要身份/关系由 story 投影提供，不把 recall 当唯一真源`);

  // ---------------------------------------------------------------- 2) 同 ID 拒绝重放
  await inspect(app, path, "t1", "lib_stretcher");
  let rejectCalls = 0;
  deps.storyJudge = { decide: async (_context: Record<string, unknown>, questions: Record<string, unknown>) => { rejectCalls += 1; return isCandidateQuestions(questions) ? { answers: candidateAnswers(false) } : rejectJudge().decide(); } };
  const rejectText = "我把工作证给你看：周文英今晚在这里值班吗？";
  await verify(app, path, { step: "t1", target: "npc_closed_lin", text: rejectText, clientTurnId: "probe-reject-same" });
  await verify(app, path, { step: "t1", target: "npc_closed_lin", text: rejectText, clientTurnId: "probe-reject-same" });
  if (rejectCalls === 2) {
    finding("same-id-reject-replay", `同 clientTurnId 同文本拒绝两次，judgeCalls 1→${rejectCalls}；拒绝分支没有幂等缓存`);
  } else if (rejectCalls === 1) {
    ok("same-id-reject-replay", "同 ID 拒绝重放只调用一次");
  } else {
    finding("same-id-reject-replay-unexpected", `同 ID 拒绝重放 judgeCalls=${rejectCalls}`);
  }

  // ---------------------------------------------------------------- 3) 接受 + 同 ID 接受重放
  let acceptCalls = 0;
  deps.storyJudge = { decide: async (_context: Record<string, unknown>, questions: Record<string, unknown>) => { acceptCalls += 1; return isCandidateQuestions(questions) ? { answers: candidateAnswers(true) } : acceptJudge().decide(); } };
  const beforeAcceptIds = new Set((await deps.store.events(roomId, 0)).map((entry) => entry.id));
  const acceptText = "我把工作证给你看：上面写着周文英，五十二岁，闭架库管理员。她今晚是在这里值班吗？";
  const accept1 = await verify(app, path, { step: "t1", target: "npc_closed_lin", text: acceptText, clientTurnId: "probe-accept-t1" });
  if (accept1.json().accepted !== true) throw new Error(`accept failed: ${accept1.body}`);
  const accept2 = await verify(app, path, { step: "t1", target: "npc_closed_lin", text: acceptText, clientTurnId: "probe-accept-t1" });
  if (accept2.json().accepted !== true) throw new Error(`accept replay failed: ${accept2.body}`);
  if (acceptCalls !== 1) finding("accept-replay-called-judge", `同 ID 接受重放 judgeCalls=${acceptCalls}，应为 1`);
  else ok("accept-replay", "同 ID 接受重放未重复调用 Jev");

  // 新增事件按 ID 对照，不依赖 all.length===0 / 单句匹配。
  const afterAcceptEvents = await deps.store.events(roomId, 0);
  const newEvents = afterAcceptEvents.filter((entry) => !beforeAcceptIds.has(entry.id));
  const newMemoryEvents = newEvents.filter((entry) => entry.type === "memory.written");
  const newMemoryRows = newMemoryEvents.map((entry) => {
    const payload = entry.payload as { memoryId?: unknown; ownerId?: unknown; content?: unknown };
    return {
      eventId: entry.id,
      actorId: entry.actorId,
      memoryId: typeof payload.memoryId === "string" ? payload.memoryId : "",
      ownerId: typeof payload.ownerId === "string" ? payload.ownerId : "",
      live: typeof payload.memoryId === "string" ? deps.memory.has(payload.memoryId) : false,
    };
  });
  if (newMemoryRows.length === 0) {
    finding("verify-memory-missing", "接受核对后新增事件里没有 memory.written");
  } else {
    note(`verify 新增记忆按事件 ID/owner 对照：${newMemoryRows.map((row) => `${row.eventId} causeActor=${row.actorId} owner=${row.ownerId} mem=${row.memoryId} live=${row.live}`).join("; ")}`);
    const live = newMemoryRows.filter((row) => row.live);
    if (live.length === 0) {
      finding("verify-memory-not-ingested", `接受核对新增 ${newMemoryRows.length} 条 memory.written（owner=${[...new Set(newMemoryRows.map((r) => r.ownerId))].join(",")}），live memory 命中 0 条；路由直接 arbiter.apply 未 ingest`);
    } else if (live.length < newMemoryRows.length) {
      finding("verify-memory-partial-ingest", `接受核对新增 ${newMemoryRows.length} 条 memory.written，只有 ${live.length} 条进入 live memory`);
    } else {
      ok("verify-memory-not-ingested", `新增 ${newMemoryRows.length} 条记忆均已 ingest`);
    }
  }
  const state1 = await deps.store.snapshot(roomId);
  const linView = closedStacksKnowledge(state1, "npc_closed_lin");
  const unlocked = testimonyUnlocked(state1, "npc_closed_lin", "t1");
  if (!unlocked) {
    finding("t1-testimony-not-unlocked", "t1 已接受但 testimonyUnlocked=false");
  } else if (!linView) {
    finding("lin-knowledge-missing", "t1 已接受，但 closedStacksKnowledge 没有返回 Lin 的视图");
  } else if (linView.withheld.length > 0) {
    finding("withheld-after-unlock", `t1 证词已交付，但 Lin 的 withheld 仍有 ${linView.withheld.length} 条（首条：${linView.withheld[0]?.text}）`);
  } else if (!JSON.stringify(linView.authoritative).includes("周文英今晚值班")) {
    finding("t1-testimony-not-in-view", "t1 已接受，但 Lin 的 projection 没有正式证词");
  } else {
    ok("withheld-after-unlock", "解锁后 withheld 已清空，正式证词进入 projection");
  }

  // ---------------------------------------------------------------- 4) 实际走完 t2/t3/t4，再查 premise
  await inspect(app, path, "t2", "lib_keyboard");
  const t2 = await verify(app, path, {
    step: "t2", target: "npc_closed_lin",
    text: "钥匙板上少了一个闭架库备用钥匙的钩子，另一把钥匙在古籍部。案发时段有没有人用过那把钥匙？",
    clientTurnId: "probe-t2",
  });
  if (t2.json().accepted !== true) throw new Error(`t2 failed: ${t2.body}`);
  await move(app, path, actorId, "loc_canteen");
  const stateCanteen = await deps.store.snapshot(roomId);
  const t3 = await verify(app, path, {
    step: "t3", target: "npc_closed_ma",
    text: "17:25 刷我校园卡的是同宿舍学生助理陈默。你是不是借了我的卡从侧门进去的？进去做什么？",
    clientTurnId: "probe-t3",
  });
  if (t3.json().accepted !== true) throw new Error(`t3 failed: ${t3.body}`);
  await move(app, path, actorId, "loc_library");
  await inspect(app, path, "t4", "lib_doorlock");
  await move(app, path, actorId, "loc_health");
  const t4 = await verify(app, path, {
    step: "t4", target: "npc_closed_bai",
    text: "门锁上有新鲜黄铜划痕，周文英口袋里的钥匙是书柜钥匙，不是门钥匙。法医说她的伤是怎么造成的、她能不能自己锁门？",
    clientTurnId: "probe-t4",
  });
  if (t4.json().accepted !== true) throw new Error(`t4 failed: ${t4.body}`);
  const state4 = await deps.store.snapshot(roomId);
  const step4 = state4.entities[actorId]?.attrs.story_step;
  const lin4 = closedStacksKnowledge(state4, "npc_closed_lin");
  const t4Unlocked = testimonyUnlocked(state4, "npc_closed_bai", "t4");
  const bai4 = closedStacksKnowledge(state4, "npc_closed_bai");
  if (!t4Unlocked) finding("t4-testimony-not-unlocked", `t4 接受后 testimonyUnlocked=false，step=${String(step4)}`);
  if (!lin4) {
    finding("premise-missing", `t4 后 closedStacksKnowledge 没有返回 Lin 的视图，step=${String(step4)}`);
  } else if (JSON.stringify(lin4).includes("门从里面锁着") || JSON.stringify(lin4).includes("钥匙在她口袋里")) {
    finding("stale-premise-after-t4", `t1–t4 实际完成（step=${String(step4)}），Lin projection 仍含旧判断；t4 证词只说明“从里面锁”是未经证实的判断、锁孔有划痕、口袋钥匙是书柜钥匙；数据没有“警方破门”事实，不能据此说门被撬开`);
  } else {
    ok("stale-premise-after-t4", "t4 后 projection 不再出现旧反锁/口袋门钥匙");
  }
  if (JSON.stringify(bai4).includes("等尸检报告")) {
    finding("bai-stale-report-wait", "t4 已完成，老许的 projection 仍写“等尸检报告”");
  }

  // ---------------------------------------------------------------- 5) 旁听 notice / target 自指（直接函数边界）
  const modes = await loadModes("content/v2/utterance-modes.json");
  const policy = await loadConversationPolicy("content/v2/conversation-policy.json");
  const canteenPresent = stateCanteen.room.scene.presentIds;
  const bystander = canteenPresent.find((id) => id !== actorId && id !== "npc_closed_ma" && stateCanteen.entities[id]?.kind === "npc");
  if (!bystander) {
    finding("notice-no-bystander", "食堂实际在场列表里找不到非目标的 NPC，无法验证旁听 notice");
  } else {
    const noticeUtterance = {
      id: "utt_probe_notice", speaker: actorId, mode: "addressed", target: "npc_closed_ma", content: "你好", action: "",
    };
    const delivered = deliver(noticeUtterance, { recipients: [bystander], modes });
    if (delivered.length === 0) {
      finding("notice-no-delivery", "实际食堂旁听者没有收到任何投递");
    } else {
      const actors = canteenPresent.map((id) => ({
        id,
        name: stateCanteen.entities[id]?.kind === "plr" ? "玩家" : stateCanteen.entities[id]?.name ?? id,
        kind: stateCanteen.entities[id]?.kind ?? "unknown",
      }));
      const rendered = formatDeliveryFor(bystander, actors, delivered[0]!);
      if (!rendered.trim()) {
        finding("notice-empty-render", `旁听投递渲染为空（bystander=${bystander}）`);
      } else if (!rendered.includes("这句话是对")) {
        finding("notice-missing", `旁听投递存在，但没有 addressed notice（bystander=${bystander}）：${rendered.slice(0, 80)}`);
      } else {
        const inside = /<player_input[^>]*>([\s\S]*?)<\/player_input>/.exec(rendered)?.[1] ?? "";
        if (inside.includes("系统提示") || inside.includes("这句话是对")) {
          finding("system-notice-in-player-text", `旁听者看到的系统 notice 被包进 <player_input>：${rendered.slice(0, 120)}`);
        } else {
          ok("system-notice-in-player-text", "系统 notice 未混入 player_input");
        }
      }
    }
    note("notice/target 检查是直接函数边界：deliver/formatDeliveryFor/validateUtterance，输入用食堂实际 presentIds；不是 HTTP 投递。");
  }
  const selfTarget = validateUtterance(
    { id: "utt_probe_self", speaker: actorId, mode: "addressed", target: actorId, content: "对自己说" },
    modes, policy, canteenPresent,
  );
  if (selfTarget.ok) finding("target-self", "addressed 允许 target=speaker 自指（validateUtterance 只查在场）");
  else ok("target-self", "自指被拒绝");

  // ---------------------------------------------------------------- 6) 普通聊天同 ID 重放
  const beforeChat = llm.calls.length;
  const chat1 = await talk(app, path, {
    actorId, clientTurnId: "probe-chat-1",
    utterance: { mode: "addressed", target: "npc_closed_bai", content: "法医怎么说？" },
  });
  const chatCommit1 = commitOf(chat1);
  if (!chatCommit1) {
    finding("chat-no-commit", `普通聊天没有 committed：${JSON.stringify(chat1.map((e) => e.type))}`);
  }
  const afterChatCalls = llm.calls.length;
  const chat2 = await talk(app, path, {
    actorId, clientTurnId: "probe-chat-1",
    utterance: { mode: "addressed", target: "npc_closed_bai", content: "法医怎么说？" },
  });
  const chatCommit2 = commitOf(chat2);
  if (!chatCommit1 || !chatCommit2) {
    finding("chat-replay-no-commit", "聊天重放缺少 committed");
  } else if (llm.calls.length !== afterChatCalls) {
    finding("chat-replay-called-model", `同 ID 聊天重放新增 ${llm.calls.length - afterChatCalls} 次模型调用`);
  } else if (chatCommit2.turn !== chatCommit1.turn || chatCommit2.sessionId !== chatCommit1.sessionId) {
    finding("chat-replay-different-turn", "聊天重放返回了不同 turn/session");
  } else {
    ok("chat-replay", `未新增模型调用，session=${String(chatCommit1.sessionId)} turn=${String(chatCommit1.turn)}`);
  }
  note(`chat1 新模型调用 ${afterChatCalls - beforeChat} 次，重放新增 ${llm.calls.length - afterChatCalls} 次`);

  // ---------------------------------------------------------------- 7) 模拟旧档（直接函数边界）
  const old = await deps.createRoom("solo", "u_probe_old", closedStacks.scenarioId);
  const seq = await (deps.store as EventLog).load(old.roomId);
  await deps.arbiter.apply(old.roomId, [{ op: "attr.set", args: { entityId: old.actorId, key: "story_step", value: "t4" }, by: "probe", reason: "模拟旧档" }], {
    v: 1, id: `evt_probe_old_${old.roomId}`, roomId: old.roomId, seq: seq + 1, ts: Date.now(),
    actorId: "system", type: "room.bootstrap", payload: {},
  });
  const oldState = await deps.store.snapshot(old.roomId);
  const shown = [...evidenceShownToNpc(oldState, "npc_closed_lin")];
  const oldLin = closedStacksKnowledge(oldState, "npc_closed_lin");
  const oldText = JSON.stringify(oldLin);
  if (shown.length > 0) {
    finding("old-save-shown-backfill", `模拟 step-only 旧档：evidenceShownToNpc 回填了 ${shown.length} 条 require（[${shown.join(",")}]），不能凭步数推断出示`);
  } else {
    ok("old-save-shown-backfill", "step-only 旧档没有回填出示过的 require");
  }
  if (!oldText.includes("旧档推断") || !oldText.includes("周文英今晚值班")) {
    finding("old-save-testimony-missing", "step-only 旧档没有从已完成步骤推断本人已交付证词");
  } else {
    ok("old-save-testimony", "step-only 旧档只推断本人已交付证词，并标“旧档推断”");
  }

  // ---------------------------------------------------------------- 8) 重启：记忆投影、聊天重放、历史
  const memoryIds = newMemoryRows.map((row) => row.memoryId).filter((id) => id.length > 0);
  await app.close();
  runtime = await makeApp();
  app = runtime.app;
  deps = runtime.deps;
  llm = runtime.llm;
  llm.playerId = actorId;

  if (memoryIds.length > 0) {
    const visible = memoryIds.filter((id) => deps.memory.has(id));
    if (visible.length === memoryIds.length) {
      note(`重启 rebuild 后 ${visible.length}/${memoryIds.length} 条 verify 记忆可见：证明此前是进程内 ingest 缺失，不是事件没写`);
    } else {
      finding("verify-memory-not-visible-after-restart", `重启后 verify 记忆只有 ${visible.length}/${memoryIds.length} 条可见`);
    }
  }

  const beforeRestartChat = llm.calls.length;
  const restartChat = await talk(app, path, {
    actorId, clientTurnId: "probe-chat-1",
    utterance: { mode: "addressed", target: "npc_closed_bai", content: "法医怎么说？" },
  });
  const restartCommit = commitOf(restartChat);
  if (llm.calls.length !== beforeRestartChat) {
    finding("restart-chat-replay-called-model", `重启后重发旧聊天 ID 新增 ${llm.calls.length - beforeRestartChat} 次模型调用`);
  } else if (!restartCommit) {
    finding("restart-chat-replay-no-commit", "重启后重发旧聊天 ID 没有 committed");
  } else if (!chatCommit1 || restartCommit.turn !== chatCommit1.turn || restartCommit.sessionId !== chatCommit1.sessionId) {
    finding("restart-chat-replay-different", `重启后旧 ID 返回 turn/session 不同：${String(restartCommit.turn)}/${String(restartCommit.sessionId)} vs ${String(chatCommit1?.turn)}/${String(chatCommit1?.sessionId)}`);
  } else {
    ok("restart-chat-replay", `重启后旧 ID 未调用模型，复用 session=${String(restartCommit.sessionId)} turn=${String(restartCommit.turn)}`);
  }

  const beforeNewChat = llm.calls.length;
  const historyText = "再说一次，法医怎么说？";
  const newChat = await talk(app, path, {
    actorId, clientTurnId: "probe-chat-2",
    utterance: { mode: "addressed", target: "npc_closed_bai", content: historyText },
  });
  const newCalls = llm.calls.slice(beforeNewChat);
  if (!commitOf(newChat)) {
    finding("restart-new-chat-no-commit", "重启后新聊天没有 committed");
  } else if (newCalls.length !== 1) {
    finding("restart-new-chat-call-count", `重启后新聊天模型调用 ${newCalls.length} 次，应为 1`);
  } else {
    const prompt = newCalls[0]!.prompt;
    // G2 起两层数据块带「｜」标记：更早的对话在 user/assistant 消息里，这一轮在最后一条 user
    const match = /【更早的对话｜[^\n]*\n([\s\S]*?)\n【这一轮｜/.exec(prompt);
    if (!match) {
      finding("restart-history-section-missing", "重启后新聊天 prompt 缺少“更早的对话/这一轮”边界，不能标 OK");
    } else if (match[1]!.includes("（没有更早的对话）")) {
      finding("restart-history-lost", "重启恢复后“更早的对话”为空；recentBySession 是 WeakMap，不随会话快照落盘（仅证词/状态保留不能替代）");
    } else if (!match[1]!.includes("法医怎么说？")) {
      finding("restart-history-missing-first", "重启后历史区存在，但没有上一轮玩家原话");
    } else {
      ok("restart-history", "重启后“更早的对话”包含上一轮");
    }
  }

  console.log(`\n=== G0 probe summary: findings=${findings.length} notes=${notes.length} ===`);
  for (const entry of findings) console.log(`- ${entry}`);
} finally {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}

if (STRICT && findings.length > 0) process.exitCode = 1;
