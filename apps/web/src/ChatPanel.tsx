/**
 * 对话页 = 2D 场景 + 底部对话框。
 *
 * 场景里用 WASD 走动、点 NPC 说话、点门换地方；
 * 对话框始终在底部（叙事要一直看得见），点 NPC 之后标题变成"和谁在说话"，
 * 输入框的提示也跟着换 —— 但输入仍然是自然语言，不受对话对象限制。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hudStats } from "./hud-stats.ts";
import InventoryPanel from "./InventoryPanel.tsx";
import NpcDialogueBox from "./NpcDialogueBox.tsx";
import { localPanelsOpen } from "./overlay-gate.ts";
import { nearbyNpcs, type NearbyNpc } from "./inventory.ts";
import { runSocial } from "./social-api.ts";
import { runSleep } from "./sleep-api.ts";
import type { ViewPatch, WorldState } from "../../../packages/shared/src/contract/types.ts";
import CampusMap from "./CampusMap.tsx";
import CandidatePanel from "./CandidatePanel.tsx";
import BubbleLine from "./BubbleLine.tsx";
import InteriorMap from "./InteriorMap.tsx";
import { speakLine, stopSpeaking, ttsOn, setTtsOn } from "./tts.ts";
import DeductionBoard, { parseBoard } from "./DeductionBoard.tsx";
import { runDeduction, type DeductionReq } from "./deduction-api.ts";
import MiniMap from "./MiniMap.tsx";
import { candidateKeyIndex } from "./candidate-keys.ts";
import { buildCandidates } from "./candidates.ts";
import type { Candidate, SuggestionInput } from "./candidates.ts";
import { getMap } from "./api.ts";
import type { MapView } from "./api.ts";
import { interiorFor, interiorNpcSpot } from "./interior.ts";
import { planNpcTalk } from "./npc-presence.ts";
import { validateUtteranceDraft } from "./conversation-api.ts";
import type { UtteranceDraft, UtteranceModeInfo } from "./conversation-api.ts";
import {
  decideCandidateActivation,
  modeAfterNpcPick,
  modeAfterSceneChange,
  resolveComposer,
  type EffectiveComposer,
} from "./conversation-compose.ts";
import { StoryCommitRefreshGate, type StoryCommitSignal } from "./story-refresh.ts";
import InvestigationHud from "./InvestigationHud.tsx";
import { useInvestigation } from "./useInvestigation.ts";
import { shouldClearDraft, type DraftSnapshot } from "./story-verify.ts";
import { CLOSED_STACKS_SCENARIO, type EndingChoice } from "./story-api.ts";
import { npcArtId, phaseLabel } from "./ui.ts";
import type { Line, LineKind } from "./ui.ts";

/** 点了一个不在场的 NPC：只给说明与「前往」，不建立对话 */
type BlockedNpc =
  | { kind: "elsewhere"; id: string; name: string; locId: string; locName: string; error?: string }
  | { kind: "unlocatable"; id: string; name: string; reason: string }
  /** 同场景但离得太远：必须走到人身边才能开口 */
  | { kind: "tooFar"; id: string; name: string; reason: string };

export interface ChatPanelProps {
  state: WorldState | null;
  panels: ViewPatch["panels"];
  pos: ViewPatch["position"];
  lines: Line[];
  /** 正在打字的那一行（打字机状态）；null = 没有在打 */
  typing: { kind: LineKind; text: string } | null;
  busy: boolean;
  /**
   * 已知的两个全屏遮罩（地图 MapOverlay、局内调试面板 DebugPanel）之一是否打开。
   * 显式登记而非「任意 dialog」：遮罩只是叠在上面、不会卸载 ChatPanel，所以数字键
   * 快选必须显式关掉；新增局内 dialog 需同步登记到 fullScreenOverlayOpen。
   * 否则遮罩里按 1 会穿透成 onPick→send，真的发出一个回合（PR #127 P1）。
   */
  overlayOpen: boolean;
  err: string;
  input: string;
  onInput: (value: string) => void;
  /** 提交行动；带上当前对话对象，服务端才知道你在跟谁说话 */
  onSend: (target?: { id: string; name: string } | null) => void;
  /** 物品栏/NPC 面板的按钮动作：直接发一句指定文本（走 App 的 send，兼容 v1/v2） */
  onQuickSend?: (text: string, target?: { id: string; name: string } | null) => void;
  /** 每回合结束后的快捷行动建议（点击即说出这句话）；空数组 = 不显示 */
  suggestions: SuggestionInput[];
  /** 提交候选行动；返回 send 的 Promise 时，数字键快选在 settle 后解除自锁（见 busyRef） */
  onPick: (text: string, target?: { id: string; name: string } | null) => Promise<void> | undefined;
  /** 当前室内场景 id（App 持有，跨 tab 保留）；null = 校园大地图 */
  inside: string | null;
  /** 进入 / 退出室内地图 */
  onInsideChange: (locId: string | null) => void;
  /** 点左上角小地图：展开全屏地图选点 */
  roomId: string;
  /** 当前认证角色；换身份时调查核对快照必须整体作废 */
  actorId: string;
  /** 状态版本号：与 GalleryPanel 一致，解锁 NPC 后据此重拉地图气泡 */
  version?: number;
  onOpenMap: () => void;
  /** 当前开局身份（用于左上角显示自己的头像） */
  heroId: string;
  /** 走到点位旁：静默同步世界状态（不往对话流里刷字）；返回是否真的到达 */
  onEnterScene: (locId: string) => Promise<{ ok: boolean; message?: string }>;
  /** 点击对话区 = 跳过打字动画 */
  onSkipLog: () => void;
  /** 上一回合失败且服务端标记可重试：重发最后一次玩家输入 */
  onRetry: () => void;
  retryable: boolean;
  /** v2 conversation.phase=listening：等待插话态（服务端 30s 自动恢复 speaking 后前端清掉） */
  waitingForInterjection?: boolean;
  /** 还有更早的已提交历史（服务端 hasEarlier）：显示"加载更早" */
  hasEarlier: boolean;
  loadingEarlier: boolean;
  onLoadEarlier: () => void;
  /** v2 会话：说话类型清单（来自 GET /conversation/modes）；不提供则走 v1 老流程 */
  v2Modes?: UtteranceModeInfo[];
  /** v2 会话：让在场 NPC 自己聊一轮（玩家不说话）；不提供则不显示按钮 */
  onAutoRound?: () => void;
  /** v2 会话：提交一条完整 utterance（mode/target/content/action），与 onSend 二选一 */
  onSendUtterance?: (draft: UtteranceDraft) => void;
  /** 真实 conversation.committed（含同 ID 重放）触发的只读手记刷新信号 */
  conversationCommit?: StoryCommitSignal | null;
  /** v2 回合的乐观玩家行：等引擎把自己的 delivery 投回来就清掉（避免点了发送没反应） */
  pendingLines?: { kind: LineKind; text: string }[];
  /** 行动点已归零：显示「推进时段」入口，避免玩家卡在“行动点不足”里找不到出口 */
  zeroActionPoints?: boolean;
  /** 推进时段（服务端 tick advance）：回满行动点 */
  onRest?: () => void;
}

/** 自动 NPC 对话：扫描间隔与冷却（服务端的 maxAutoRounds 还会再限一次） */
const AUTO_CHAT_SCAN_MS = 12_000;
const AUTO_CHAT_COOLDOWN_MS = 75_000;
/** 两位 NPC 之间的最大距离（世界坐标）：超过就不算"站在一起" */
const AUTO_CHAT_PAIR_DIST = 260;
export default function ChatPanel({
  state,
  panels,
  pos,
  lines,
  typing,
  busy,
  overlayOpen,
  err,
  input,
  onInput,
  onSend,
  onQuickSend,
  suggestions,
  onPick,
  roomId,
  actorId,
  version = 0,
  onOpenMap,
  heroId,
  onEnterScene,
  onSkipLog,
  onRetry,
  retryable,
  waitingForInterjection = false,
  hasEarlier,
  loadingEarlier,
  zeroActionPoints = false,
  onRest,
  onLoadEarlier,
  v2Modes,
  onSendUtterance,
  conversationCommit,
  onAutoRound,
  pendingLines,
  inside: insideSceneId,
  onInsideChange,
}: ChatPanelProps) {
  const [talking, setTalking] = useState<{ id: string; name: string } | null>(null);
  /** 周围可说话的 NPC（由地图每 160ms 上报；对话/公开说都以它为门槛） */
  /** null = 地图还没上报（放行）；[] = 确实没人在旁边（拦） */
  const [nearby, setNearby] = useState<string[] | null>(null);
  /** 星露谷式面板：物品栏 / 当前打开的 NPC 互动 */
  const [invOpen, setInvOpen] = useState(false);
  const [npcOpenId, setNpcOpenId] = useState<string | null>(null);
  /** 点左上角地点/头像图标 → 画面中心弹出「当前调查」卡（原右侧 305 模板卡） */
  const [caseOpen, setCaseOpen] = useState(false);
  /** 最近打开过互动框的 NPC：点「交谈」时按顺序换下一个人，而不是永远第一个 */
  const lastNpcOpenRef = useRef<string | null>(null);
  /** "更多"动作面板：把场景类按钮收起来，保持底栏清爽 */
  const [moreOpen, setMoreOpen] = useState(false);
  const [toasts, setToasts] = useState<{ id: number; text: string }[]>([]);
  /** toast 淡出定时器：卸载时统一清理，避免 setState-after-unmount */
  const toastTimersRef = useRef<number[]>([]);
  const prevStateRef = useRef<WorldState | null>(null);
  const prevRoomRef = useRef<string>("");

  const playerId = state?.room.members.find((m) => m.role === "player")?.actorId ?? "";
  const npcs: NearbyNpc[] = state && playerId ? nearbyNpcs(state, playerId) : [];
  const npcOpen = npcOpenId ? (npcs.find((n) => n.id === npcOpenId) ?? null) : null;

  useEffect(() => () => {
    for (const id of toastTimersRef.current) window.clearTimeout(id);
    toastTimersRef.current = [];
  }, []);

  const say = (text: string, target?: { id: string; name: string } | null) => {
    onQuickSend?.(text, target ?? null);
  };

  /** 按钮动作优先走 3.12.0 端点；端点不可用时回退成自然语言回合（v1/v2 都能兜底） */
  const socialAction = async (action: "gift" | "talk", args: { npcId?: string; itemId?: string }) => {
    try {
      const res = await runSocial(roomId, action, args);
      const loc = state?.room.scene.locId;
      if (loc) await onEnterScene(loc);
      // #166 P2：展示接口返回的 facts（收礼反应/今日为何没变化），不再静默吞掉
      if (res.facts?.length) {
        const batch = res.facts.slice(0, 3).map((text, i) => ({ id: Date.now() + i, text }));
        setToasts((cur) => [...cur, ...batch].slice(-4));
        toastTimersRef.current.push(window.setTimeout(() => setToasts((cur) => cur.filter((x) => !batch.some((b) => b.id === x.id))), 3600));
      }
    } catch (e) {
      setSpeakErr(e instanceof Error ? e.message : "社交操作失败");
      // 提交状态不明（网络断开/响应丢失）：先静默核对一次状态，再让玩家决定是否重试
      const loc = state?.room.scene.locId;
      if (loc) void onEnterScene(loc);
    }
  };
  const sceneLocId = state?.room.scene.locId ?? "";

  /** 睡觉（3.13.0）：宿舍 + 傍晚/晚上才显示按钮；成功后静默同步到新一天 */
  const sleepNow = async () => {
    try {
      await runSleep(roomId);
      const loc = state?.room.scene.locId;
      if (loc) await onEnterScene(loc);
    } catch (e) {
      setSpeakErr(e instanceof Error ? e.message : "睡觉失败");
    }
  };
  useEffect(() => {
    const prev = prevStateRef.current;
    const roomId = state?.room.id ?? "";
    const sameRoom = prevRoomRef.current === roomId;
    prevRoomRef.current = roomId;
    prevStateRef.current = (state ?? null) as WorldState | null;
    // 换房/回档时状态整体替换：不做差分会冒出一串无关提示
    if (!prev || !state || !playerId || !sameRoom) return;
    const out: string[] = [];
    const labels: Record<string, string> = { money: "金钱", stamina: "体力", focus: "专注", hunger: "饥饿" };
    for (const key of Object.keys(labels)) {
      const b = prev.entities[playerId]?.attrs[key];
      const a = state.entities[playerId]?.attrs[key];
      const bv = typeof b === "number" ? b : 0;
      const av = typeof a === "number" ? a : 0;
      if (av !== bv) out.push(`${labels[key]} ${av > bv ? "+" : ""}${av - bv}`);
    }
    for (const id of state.room.scene.presentIds) {
      if (id === playerId) continue;
      const entity = state.entities[id];
      if (!entity || entity.kind !== "npc") continue;
      const b = prev.entities[id]?.attrs["affinity"];
      const a = entity.attrs["affinity"];
      const bv = typeof b === "number" ? b : 0;
      const av = typeof a === "number" ? a : 0;
      if (av !== bv) out.push(`${entity.name} 好感 ${av > bv ? "+" : ""}${av - bv}`);
    }
    const bm = prev.entities[playerId]?.attrs["story_marks"];
    const am = state.entities[playerId]?.attrs["story_marks"];
    if (typeof am === "string" && am !== bm) out.push("命痕更新");
    if (out.length > 0) {
      const batch = out.slice(0, 4).map((text, i) => ({ id: Date.now() + i, text }));
      setToasts((cur) => [...cur, ...batch].slice(-4));
      toastTimersRef.current.push(window.setTimeout(() => setToasts((cur) => cur.filter((x) => !batch.some((b) => b.id === x.id))), 3200));
    }
  }, [state, playerId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      const key = e.key.toLowerCase();
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (key !== "i") return;
      if (overlayOpen || busy) return;
      e.preventDefault();
      setInvOpen((v) => !v);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [overlayOpen, busy]);
  /** 开口前的距离校验提示（说完一句或换方式就清掉） */
  const [speakErr, setSpeakErr] = useState<string | null>(null);
  /** 推理板是否展开 */
  const [boardOpen, setBoardOpen] = useState(false);
  /** 剧情面板是否展开（与推理板同一悬浮位置，互斥） */
  /** 端点返回的最新快照（优先于 /state 里的旧值） */
  const [boardOverride, setBoardOverride] = useState<ReturnType<typeof parseBoard>>(null);
  const [boardFacts, setBoardFacts] = useState<string[]>([]);
  const [boardBusy, setBoardBusy] = useState(false);
  /** 上一次自动 NPC 对话的时间戳（冷却用） */
  const lastAutoRef = useRef(0);
  /** NPC 朗读开关：默认开，关掉后不再读新台词，已在读的立刻停 */
  const [tts, setTts] = useState(ttsOn());
  /** 已经朗读到第几行了（按 lines 数组长度推进；历史被替换时自动重置） */
  const spokenCountRef = useRef(0);
  /** 点击时记的是占位名；对方自报姓名解锁后，用权威状态里的真名覆盖标题/输入框 */
  const talkingName = talking ? (state?.entities[talking.id]?.name ?? talking.name) : "";
  const [blocked, setBlocked] = useState<BlockedNpc | null>(null);
  /** 「前往 TA 所在地」成功后，等位置真的切过去再选中这个人（避免被换场景的清理 effect 覆盖） */
  const [pendingTalk, setPendingTalk] = useState<{ id: string; name: string; locId: string } | null>(null);
  const [travelling, setTravelling] = useState(false);
  const [map, setMap] = useState<MapView | null>(null);
  /**
   * 当前所在室内地图对应的场景 id；null = 在校园大地图。
   * 这个标记必须由 App 持有：切「图鉴」等 tab 会卸载 ChatPanel（key={tab}），
   * 本地 state 会丢，回来就落到大地图，看起来像「被传送到楼外」。
   */
  const inside = insideSceneId;
  const setInside = onInsideChange;
  /** 刚点了入口、等世界状态真的走到该场景后再切渲染 */
  const [enteringInterior, setEnteringInterior] = useState<string | null>(null);
  /** v2 demo：当前说话类型（mode）与动作文本（action）；仅在 v2Modes 提供时显示 */
  const [mode, setMode] = useState("broadcast");
  /** 用户是否在方式下拉里显式选过：显式私语/私信/广播绝不被点选或换场景改掉 */
  const [modeExplicit, setModeExplicit] = useState(false);
  const [action, setAction] = useState("");
  /** 调查房：输入框切到"核对证据"，与普通 NPC 对话共用同一个输入框。 */
  const [verifyMode, setVerifyMode] = useState(false);
  /** Phase 2：核对区独立输入（与聊天输入分离） */
  const [verifyInput, setVerifyInput] = useState("");
  const [endingChoice, setEndingChoice] = useState<EndingChoice["id"] | null>(null);
  // 进房后用户尚未选择说话类型/输入内容时，不提前弹校验提示（避免一进房就报"请填写说话内容或动作"）
  const [v2Touched, setV2Touched] = useState(false);
  const isInvestigation = heroId === CLOSED_STACKS_SCENARIO;
  const investigation = useInvestigation(roomId, actorId, isInvestigation);
  const commitGate = useRef(new StoryCommitRefreshGate());
  const dockBusy = busy || investigation.pending;
  const logRef = useRef<HTMLDivElement | null>(null);
  // 完成回调必须读“回调发生时”的真实草稿，不能读点击闭包里的旧值。
  const inputRef = useRef(input);
  inputRef.current = input;
  const talkingRef = useRef(talking);
  talkingRef.current = talking;
  const viewRef = useRef(investigation.view);
  viewRef.current = investigation.view;
  const roomRef = useRef(roomId);
  roomRef.current = roomId;
  const actorRef = useRef(actorId);
  actorRef.current = actorId;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const modeExplicitRef = useRef(modeExplicit);
  modeExplicitRef.current = modeExplicit;
  const v2ModesRef = useRef(v2Modes);
  v2ModesRef.current = v2Modes;
  function captureDraft(): DraftSnapshot {
    return {
      roomId: roomRef.current,
      actorId: actorRef.current,
      step: viewRef.current?.step ?? "",
      target: talkingRef.current?.id ?? viewRef.current?.current?.target,
      text: inputRef.current,
      talkingId: talkingRef.current?.id ?? null,
    };
  }

  // 提交信号只刷当前调查房、当前角色的权威手记；换房/换角色/开关调查房时重置闸门。
  useEffect(() => {
    commitGate.current.reset();
  }, [roomId, actorId, isInvestigation]);
  useEffect(() => {
    if (!commitGate.current.accept(conversationCommit ?? null, roomId, actorId, isInvestigation)) return;
    investigation.refreshFromServer();
  }, [conversationCommit, roomId, actorId, isInvestigation]);

  useEffect(() => {
    // 换房/换身份/换调查步骤/结束调查时，不把上一段的核对模式或结果带过来。
    setVerifyMode(false);
    setEndingChoice(null);
  }, [roomId, actorId, investigation.view?.step, isInvestigation]);

  useEffect(() => {
    if (!investigation.view?.current) setVerifyMode(false);
  }, [investigation.view?.current]);
  // 是否"跟着最新一条走"：玩家往上翻历史时不打扰，回到底部附近后自动恢复跟随
  const stickRef = useRef(true);
  /**
   * 数字键快选读的「最新 busy」：keydown 监听是 effect 里的闭包，
   * onPick→send→setBusy(true) 要等本次事件结束才提交；同一帧内的第二次按键
   * 若读到闭包里的旧 busy 就会连发。这里每次渲染同步 ref，并在真正发出候选后
   * 立刻置 true 兜住提交前的空窗（PR #127 P2）。
   * 复位：onPick 返回的 Promise settle 时复位（成功/失败/守卫提前返回都有路径），
   * 另由 busy prop 的 effect 同步兜底，避免只等 prop 翻转造成自锁（PR #127 复审 P3）。
   */
  const busyRef = useRef(busy);
  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  const scrollToBottom = () => {
    const el = logRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  };

  useEffect(() => {
    stickRef.current = true;
    scrollToBottom();
  }, []);

  useEffect(() => {
    if (stickRef.current) scrollToBottom();
  }, [lines, typing?.text, investigation.facts]);

  // 朗读新出现的 NPC 台词：只读 kind=npc 的行，旁白/系统提示/玩家自己的话都不读。
  // 用「已读到第几行」推进而不是按 id 比较：切房间/加载更早历史会整体换掉 lines。
  useEffect(() => {
    if (lines.length < spokenCountRef.current) {
      // 历史被替换（换房、回到更早状态）：从头计
      spokenCountRef.current = lines.length;
      return;
    }
    const fresh = lines.slice(spokenCountRef.current);
    spokenCountRef.current = lines.length;
    if (!tts) return;
    for (const line of fresh) {
      if (line.kind === "npc") speakLine(line.text, true);
    }
  }, [lines, tts]);

  // v2 modes 到位后校正默认值：不硬编码 "broadcast"，服务端清单若去掉它也能落到第一个合法 mode
  // 换说话方式就把上一句的距离提示收掉，避免一直挂着
  useEffect(() => {
    setSpeakErr(null);
  }, [mode]);

  useEffect(() => {
    if (v2Modes && v2Modes.length > 0 && !v2Modes.some((m) => m.id === mode)) {
      setMode(v2Modes[0]!.id);
    }
  }, [v2Modes, mode]);

  // 换地点/切房后把旧对话对象清掉；只回收未显式选择的 addressed，显式方式保留。
  useEffect(() => {
    setTalking(null);
    setNpcOpenId(null);
    setPendingTalk((current) => (
      current && pos?.locId && pos.locId !== current.locId ? null : current
    ));
    const next = modeAfterSceneChange(modeRef.current, modeExplicitRef.current, v2ModesRef.current ?? []);
    if (next !== null) setMode(next);
  }, [pos?.locId]);

  useEffect(() => {
    setTalking(null);
    setNpcOpenId(null);
    setPendingTalk(null);
    setSpeakErr(null);
    const next = modeAfterSceneChange(modeRef.current, modeExplicitRef.current, v2ModesRef.current ?? []);
    if (next !== null) setMode(next);
  }, [roomId, actorId]);

  // 进室内：等 pos 真的落到该场景再切渲染，避免"人在路上就已经在馆里"
  useEffect(() => {
    if (!enteringInterior) return;
    if (pos?.locId === enteringInterior) {
      setInside(enteringInterior);
      setEnteringInterior(null);
      return;
    }
    // 传送失败或超时：清掉等待，留在原地
    const t = window.setTimeout(() => setEnteringInterior(null), 3000);
    return () => window.clearTimeout(t);
  }, [enteringInterior, pos?.locId]);

  // 被传送到别处（点了小地图 / 世界状态变化）：自动退出门内地图
  useEffect(() => {
    if (inside && pos?.locId && pos.locId !== inside) setInside(null);
  }, [inside, pos?.locId]);

  // 「前往 TA 所在地」：travel 成功会推进 pos.locId，等它到位再选中目标 NPC
  useEffect(() => {
    if (!pendingTalk || pos?.locId !== pendingTalk.locId) return;
    // 玩家主动点人并选择前往后，到达应和当前场景点选一致：未显式选方式时进入 addressed，
    // 显式私语/私信/广播保留；只选中对象，不自动发送任何聊天。
    selectPresentNpc({ id: pendingTalk.id, name: pendingTalk.name });
    setPendingTalk(null);
    setBlocked(null);
  }, [pos?.locId, pendingTalk]);

  // 地图数据：每次换地点重拉一次，顺便更新 NPC 的实时位置
  useEffect(() => {
    if (!roomId) return;
    let alive = true;
    const loadMap = () => {
      getMap(roomId)
        .then((m) => {
          if (alive) setMap(m);
        })
        .catch(() => undefined);
    };
    loadMap();
    // NPC 巡游：定时刷新 /map，让 loc 变化触发行走/入楼动画
    const timer = window.setInterval(loadMap, 6000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [roomId, pos?.locId]);

  /**
   * 时间推进不在这里做：权威时间只能由服务端推进（MapPanel 的「推进时段」或后续的服务端定时），
   * 前端定时器会让多 tab 叠加推进、并在玩家挂机时白烧剧情成本（PR #148 审阅 P1-c）。
   */

  /**
   * 点 NPC（issue #21-1）：只有和玩家同场景的人才打开对话；
   * 在别处的人不建立对话对象，改为提示 + 一键前往（复用地图 travel）。
   */
  /**
   * 开口门槛：公开说 / 对某人说 / 私信都要求「参与者在身边」。
   * nearby 是地图按 TALK_DIST 上报的实时列表；空数组代表地图还没上报（放行，避免误封）。
   */
  const speakBlocked = (target: { id: string; name: string } | null): string | null => {
    if (!v2Active) return null;
    if (npcOpen) return null;
    // 只有「对某人说 / 私信」才需要身边有人。
    // broadcast 不拦：输入框同时用来执行行动（"去一食堂""看看书架"），
    // 拦了会让这些操作看起来点了没反应。
    if (mode !== "addressed" && mode !== "dm") return null;
    if (!target) return "先点一个身边的 NPC，再说这句话。";
    if (nearby !== null && !nearby.includes(target.id)) return `${target.name} 不在你身边，走近一点。`;
    return null;
  };

  /** 只有“主动点选当前场景在场 NPC”才走这里：可把未显式选择的方式自然切到 addressed。 */
  const selectPresentNpc = (target: { id: string; name: string }) => {
    setTalking(target);
    setV2Touched(true);
    setSpeakErr(null);
    if (isInvestigation && v2Active && v2Modes) {
      setMode(modeAfterNpcPick(mode, modeExplicit, v2Modes));
    }
  };

  useEffect(() => {
    if (!caseOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setCaseOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [caseOpen]);

  const openNpcBox = (id: string) => {
    lastNpcOpenRef.current = id;
    setNpcOpenId(id);
    setSpeakErr(null);
    const npc = npcs.find((n) => n.id === id);
    if (npc) {
      setTalking({ id: npc.id, name: npc.name });
      setV2Touched(true);
      // 无论从地图点还是「交谈」打开，都切到 addressed，保证发送时带 target
      setMode(modeAfterNpcPick(mode, modeExplicit, v2Modes ?? []));
    }
  };

  const activateCandidate = (candidate: Candidate) => {
    const activation = decideCandidateActivation(candidate, (id) => state?.entities[id]?.name ?? id);
    if (activation.kind === "ignore") return;
    if (activation.kind === "select") {
      const target = activation.target;
      const presentIds = state?.room.scene.presentIds;
      if (presentIds && !presentIds.includes(target.id)) {
        setTalking(null);
        return;
      }
      if (nearby !== null && !nearby.includes(target.id)) {
        setBlocked({ kind: "tooFar", id: target.id, name: target.name, reason: "离得有点远，走近一点再说话" });
        return;
      }
      setBlocked(null);
      selectPresentNpc(target);
      setSpeakErr(null);
      return;
    }
    // 场景行动/移动不是对谁说话，不继承当前 talking。
    setSpeakErr(null);
    return onPick(candidate.text, null);
  };

  const talkTo = (id: string, fallbackName: string) => {
    if (busy || !map) return;
    // 刚进房间还没跑过回合时 view.position 可能为空：以服务端地图的 player.locId 兜底，
    // 否则同场景的人会被误判成"在别处"。
    const currentLocId = pos?.locId || map.player.locId || "";
    const plan = planNpcTalk(map.npcs, map.scenes, id, fallbackName, currentLocId);
    if (plan.kind === "present") {
      // 必须走到身边才能开口：nearby 由地图按 TALK_DIST 判定后上报（空数组 = 还没上报，放行）
      if (nearby !== null && !nearby.includes(id)) {
        setTalking(null);
        setNpcOpenId(null);
        setBlocked({ kind: "tooFar", id, name: plan.npc.name || fallbackName, reason: "离得有点远，走近一点再说话" });
        return;
      }
      setBlocked(null);
      selectPresentNpc({ id: plan.npc.id, name: plan.npc.name || fallbackName });
      openNpcBox(plan.npc.id);
      return;
    }
    setTalking(null);
    setNpcOpenId(null);
    if (plan.kind === "unlocatable") {
      setBlocked({ kind: "unlocatable", id, name: plan.name, reason: plan.reason });
      return;
    }
    setBlocked({ kind: "elsewhere", id, name: plan.npc.name || fallbackName, locId: plan.locId, locName: plan.locName });
  };

  const goToBlocked = async () => {
    if (!blocked || blocked.kind !== "elsewhere" || travelling || busy) return;
    const target = blocked;
    const roomAtStart = roomRef.current;
    const actorAtStart = actorRef.current;
    setTravelling(true);
    setPendingTalk(null);
    setBlocked({ ...target, error: undefined });
    const res = await onEnterScene(target.locId);
    setTravelling(false);
    if (!res.ok) {
      setBlocked({ ...target, error: res.message ?? "无法到达" });
      return;
    }
    // 失败/取消或换房后不迟到选人：异步到达只在同一房间/角色下才排队。
    if (roomRef.current !== roomAtStart || actorRef.current !== actorAtStart) return;
    setPendingTalk({ id: target.id, name: target.name, locId: target.locId });
  };

  /** 时段的外观：颜色和图标，让时间在画面上一眼能认出来 */

const PHASE_META: Record<string, { name: string; icon: string; color: string }> = {
  morning: { name: "早上", icon: "☀", color: "#ffd479" },
  noon: { name: "中午", icon: "☀", color: "#fff3c0" },
  afternoon: { name: "下午", icon: "⛅", color: "#ffb877" },
  evening: { name: "傍晚", icon: "◐", color: "#ff8f63" },
  night: { name: "夜里", icon: "☾", color: "#7ea6ff" },
};

  // 室内视图：当前场景是否挂了室内地图，以及馆内的 NPC（位置按索引落到馆内座位点）
  const insideInterior = inside ? interiorFor(inside) : null;
  const interiorNpcs = useMemo(() => {
    if (!map || !inside) return [];
    return map.npcs
      .filter((n) => n.locId === inside)
      .map((n, i) => ({ ...n, ...interiorNpcSpot(i) }));
  }, [map, inside]);

  // v2 demo：当前说话类型与本地校验（规则对齐引擎 delivery.ts，避免用户第一次点就吃 E_SCHEMA_INVALID）
  // v2 接管玩家主动对话；调查面板只负责查看/核对/结局，不再用 v2Active 兼管调查。
  const v2Active = Boolean(v2Modes && v2Modes.length > 0 && onSendUtterance);
  const panelRows = Object.values(panels ?? {})[0] ?? [];
  const stats = hudStats(panelRows); // v2 也扣行动点（#153 复审 P1），必须显示
  const currentMode = v2Modes?.find((m) => m.id === mode);

  // 自动 NPC 对话：不再需要「让他们继续聊」按钮。
  // 条件是「至少两位 NPC 就在你身边」（nearby 由地图按 TALK_DIST 上报）——
  // 他们真的走到了一起，你才听得到；隔着半个校园不会凭空开聊。
  // 冷却 75s，服务端的 maxAutoRounds 还会再限一次。
  useEffect(() => {
    if (!onAutoRound || !v2Active || isInvestigation || !state) return;
    const timer = window.setInterval(() => {
      if (busy) return;
      if (nearby === null || nearby.length < 2) return;
      // 两位 NPC 还得真的"站在一起"（彼此距离 ≤ AUTO_CHAT_PAIR_DIST），
      // 不能出现一个人在门口、一个人在书架尽头还隔空聊的情况。
      const close = nearby.filter((id) => {
        const n = map?.npcs.find((x) => x.id === id);
        return Boolean(n);
      });
      const pair = close.some((id, i) =>
        close.some((other, j) => {
          if (j <= i) return false;
          const a = map?.npcs.find((x) => x.id === id);
          const b = map?.npcs.find((x) => x.id === other);
          return Boolean(a && b) && Math.hypot(a!.x - b!.x, a!.y - b!.y) <= AUTO_CHAT_PAIR_DIST;
        }),
      );
      if (!pair) return;
      const now = Date.now();
      if (now - lastAutoRef.current < AUTO_CHAT_COOLDOWN_MS) return;
      lastAutoRef.current = now;
      setSpeakErr(null);
      onAutoRound();
    }, AUTO_CHAT_SCAN_MS);
    return () => window.clearInterval(timer);
  }, [onAutoRound, v2Active, isInvestigation, state, busy, nearby, map]);
  const investigationComposer: EffectiveComposer | null = isInvestigation && v2Active && v2Modes
    ? resolveComposer({
        modes: v2Modes,
        mode,
        content: input,
        action,
        selected: talking ? { id: talking.id, name: talkingName } : null,
        presence: {
          presentIds: state ? state.room.scene.presentIds : null,
          // 互动框打开时只按“同场景在场”判定，避免 NPC 走动/位置微调让目标突然不可用
          nearbyIds: npcOpen ? null : nearby,
        },
      })
    : null;
  const draft: UtteranceDraft = investigationComposer
    ? investigationComposer.draft
    : {
        mode,
        ...(talking ? { target: talking.id } : {}),
        ...(currentMode?.contentless ? {} : { content: input }),
        ...(action ? { action } : {}),
      };
  const v2Check = v2Active && v2Modes
    ? (investigationComposer ? investigationComposer.validation : validateUtteranceDraft(draft, v2Modes))
    : { ok: true };
  // Phase 2：核对区独立成卡，聊天输入不再兼作核对模式
  const verifyActive = false;
  const verifyReady = Boolean(investigation.view?.verify?.ready);
  const submitDisabled = dockBusy || !state || (verifyActive
    ? !input.trim() || !investigation.view?.current
    : !v2Check.ok);

  // 候选行动：只依赖 suggestions，kind 由来源给出；去重/编号在纯函数里做（见 candidates.ts）
  const candidates = useMemo(() => isInvestigation ? [] : buildCandidates(suggestions), [isInvestigation, suggestions]);

  // 推理板快照：模块写在玩家身上的 public 属性，前端只读
  const boardSnapshot = useMemo(() => {
    const pid = state?.room.members.find((m) => m.role === "player")?.actorId;
    return parseBoard(pid ? state?.entities[pid]?.attrs["deduction_board"] : undefined);
  }, [state]);
  /** 推理板动作：直接打 3.9.0 端点，不进对话回合、不烧 LLM */
  const deductionAction = useCallback(
    async (req: DeductionReq) => {
      if (!roomId || boardBusy) return;
      setBoardBusy(true);
      setBoardFacts([]);
      try {
        const res = await runDeduction(roomId, req);
        setBoardFacts([
          ...(res.facts.length > 0 ? res.facts : ["（这次没有新的结论）"]),
          ...(res.warning ? [`⚠ ${res.warning}`] : []),
        ]);
        if (res.board) setBoardOverride(parseBoard(res.board));
      } catch (e) {
        setBoardFacts([e instanceof Error ? e.message : "推理板请求失败"]);
      } finally {
        setBoardBusy(false);
      }
    },
    [roomId, boardBusy],
  );

  // ---- 立绘的「正在说话」判定 ----
  // 台词本身已经全部按气泡渲染进日志；liveSpeech/lastSpeech 只用来决定立绘什么时候出现。
  const liveSpeech = typing && typing.kind === "npc" ? typing : null;
  const lastSpeech = useMemo(() => {
    // 只认「正在对话的这个人」说的话：台词前缀是「名字：」，对不上就不让立绘亮起来，
    // 免得和林静聊天时把白晓通的上一句当成她在说话。
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const l = lines[i];
      if (!l || l.kind !== "npc") continue;
      if (!talkingName) return l;
      if (l.text.startsWith(`${talkingName}：`) || l.text.startsWith(`${talkingName}:`)) return l;
    }
    return null;
  }, [lines, talkingName]);
  /**
   * 立绘只在「正在说话」时出现：
   * - 打字中（liveSpeech）常显；
   * - 说完后停留 2.6 秒就收起，不常驻。
   */
  const [standeeVisible, setStandeeVisible] = useState(false);
  useEffect(() => {
    if (!talking) {
      setStandeeVisible(false);
      return;
    }
    if (liveSpeech) {
      setStandeeVisible(true);
      return;
    }
    if (!lastSpeech) {
      setStandeeVisible(false);
      return;
    }
    setStandeeVisible(true);
    const timer = window.setTimeout(() => setStandeeVisible(false), 2600);
    return () => window.clearTimeout(timer);
  }, [talking, Boolean(liveSpeech), lastSpeech?.id]);

  // 数字键 1–6 快选：只在对话页标签激活时挂载（切走 tab 即卸载，故「切页面」不靠这里判断）。
  // 已知两个全屏遮罩（地图 MapOverlay、局内调试面板 DebugPanel）不会卸载本组件，
  // 必须由 App 传 overlayOpen 显式关掉这套语义；新增局内 dialog 需登记到 fullScreenOverlayOpen。
  // 否则遮罩打开时按 1 仍会 onPick→send，真的发出一个回合（PR #127 P1）。
  // 其余判定（repeat/修饰键/表单/可编辑元素/busy/范围）都在 candidate-keys.ts 的纯函数里，可独立测试。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const index = candidateKeyIndex(
        { key: e.key, repeat: e.repeat, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey },
        {
          // 局内面板（背包/NPC/日志/更多）打开时数字键不能穿透成候选快选（#166 P2-7）
          overlayOpen: overlayOpen || localPanelsOpen({ invOpen, npcOpenId, moreOpen }),
          busy: busyRef.current,
          ready: Boolean(state),
          count: candidates.length,
          targetTag: el?.tagName ?? null,
          targetIsContentEditable: el?.isContentEditable ?? false,
        },
      );
      if (index === null) return;
      e.preventDefault();
      const picked = activateCandidate(candidates[index - 1]);
      // 只锁定实际发送的回合。切换对话对象或被距离校验拦下时，没有请求可等待。
      if (picked) {
        busyRef.current = true;
        void picked.then(
          () => { busyRef.current = false; },
          () => { busyRef.current = false; },
        );
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
}, [candidates, state, overlayOpen, invOpen, npcOpenId, moreOpen, talking, talkingName, onPick, activateCandidate]);

  // 「更多」二级菜单分组：按地点/时段动态显示
  const canShop = sceneLocId === "loc_canteen" || sceneLocId === "loc_library";
  const canWork = canShop;
  const canStudy = sceneLocId === "loc_library" || sceneLocId.startsWith("loc_teaching") || sceneLocId === "loc_lab_25";
  const canQuiz = sceneLocId === "loc_teaching_1" || sceneLocId === "loc_library" || sceneLocId.startsWith("loc_lab");
  const canClue = canQuiz;
  const canSleep = sceneLocId === "loc_dorm3" && (state?.clock.phase === "evening" || state?.clock.phase === "night");
  /** 在 NPC 互动框里直接对选中 NPC 说话（回车/发送），与底部输入框同一提交路径 */
  const sendDialogChat = () => {
    if (!state || !talking || busy || !input.trim()) return;
    if (v2Active && onSendUtterance) {
      if (!v2Check.ok) {
        setSpeakErr(v2Check.reason ?? "这句话现在还不能发送");
        return;
      }
      const block = investigationComposer ? null : speakBlocked({ id: talking.id, name: talkingName });
      if (block) {
        setSpeakErr(block);
        return;
      }
      setSpeakErr(null);
      onSendUtterance(draft);
      setAction("");
      return;
    }
    onSend({ id: talking.id, name: talkingName });
  };
  /** 提交独立核对框的内容（不再借用聊天输入框） */
  const submitVerify = () => {
    const text = verifyInput.trim();
    if (!text || dockBusy || !state) return;
    const target = talking?.id ?? investigation.view?.current?.target;
    void investigation.verify(text, target).then((res) => {
      if (res.accepted) setVerifyInput("");
    });
  };

  return (
    <div className="world-page">

      <div className="world-shell">
        {insideInterior ? (
          <InteriorMap
            key={inside ?? insideInterior.image}
            interior={insideInterior}
            npcs={interiorNpcs}
            heroSrc={`/heroes/hero-${heroId}-down.png`}
            talkingTo={talking?.id ?? ""}
            busy={dockBusy}
            onTalk={talkTo}
            onExit={() => setInside(null)}
            onNearbyChange={setNearby}
            props={investigation.view?.current?.props.filter((prop) => prop.locId === inside)}
            onInspect={(propId) => void investigation.inspect(propId)}
          />
        ) : (
          <CampusMap
            map={map}
            roomId={roomId}
            version={version}
            heroSrc={`/heroes/hero-${heroId}-down.png`}
            talkingTo={talking?.id ?? ""}
            busy={dockBusy}
            onTalk={talkTo}
            onEnter={onEnterScene}
            onEnterInterior={setEnteringInterior}
            onNearbyChange={setNearby}
          />
        )}
        <div className="world-hud-left">
          <MiniMap roomId={roomId} locId={pos?.locId ?? ""} onOpen={onOpenMap} />
          <button
            type="button"
            className={`hud-place${isInvestigation && investigation.view ? " hud-place-btn" : ""}`}
            onClick={() => {
              if (isInvestigation && investigation.view) setCaseOpen(true);
            }}
            title={isInvestigation && investigation.view ? "点击查看当前调查：305 里的空模板" : undefined}
            aria-label={isInvestigation && investigation.view ? "查看当前调查" : undefined}
          >
            {heroId && (
              <img
                className="hud-face"
                src={`/portraits/hero-${heroId}.jpg`}
                alt=""
                onError={(e) => {
                  e.currentTarget.style.display = "none";
                }}
              />
            )}
            <div>
              <strong>{pos?.name ?? "—"}</strong>
              {isInvestigation && investigation.view ? (
                <span className="hud-case-hint">{investigation.view.completed}/{investigation.view.total} · 调查 ▸</span>
              ) : !isInvestigation ? (
                <span>{state ? `第 ${state.clock.day} 天 · ${phaseLabel(state.clock.phase)}` : "—"}</span>
              ) : null}
            </div>
          </button>
        </div>

        <div className="world-hud-right">
          {state && !isInvestigation && (
            <div className="hud-clock" data-phase={state.clock.phase}>
              <i aria-hidden="true">{PHASE_META[state.clock.phase]?.icon ?? "☀"}</i>
              <div>
                <b>第 {state.clock.day} 天</b>
                <span>{PHASE_META[state.clock.phase]?.name ?? phaseLabel(state.clock.phase)}</span>
              </div>
            </div>
          )}
          {!isInvestigation && stats.map((r) => (
            <span className="hud-stat" key={r.label}>
              <i>{r.label}</i>
              <b>
                {String(r.value)}
                {r.unit ?? ""}
              </b>
            </span>
          ))}
        </div>

        {lines.length === 0 && !typing && (
          <div className="world-hint">WASD 走动 · 走近 NPC 点他说话 · 右侧也能直接输入行动</div>
        )}

        {/* 视觉小说式立绘：说话时从左侧滑入，站在对话框边上 */}
        {talking && standeeVisible && (
          <div className="standee" key={talking.id}>
            <img
              src={`/portraits/${npcArtId(talking.id)}.jpg`}
              alt=""
              onError={(e) => {
                e.currentTarget.style.display = "none";
              }}
            />
          </div>
        )}
      </div>

      {boardOpen && (
        <DeductionBoard
          snapshot={boardOverride ?? boardSnapshot}
          busy={busy || boardBusy}
          lastFacts={boardFacts}
          onClose={() => setBoardOpen(false)}
          onAction={(req) => void deductionAction(req)}
        />
      )}
      <div className={`dialog-dock${talking ? " talking" : ""}`}>
        <div className="dock-main">
        <div className="dock-bar">
          <div className="dock-who">
            {talking ? (
              <>
                <span className="dock-face">
                  <img
                    src={`/portraits/${npcArtId(talking.id)}.jpg`}
                    alt=""
                    onError={(e) => {
                      e.currentTarget.style.display = "none";
                    }}
                  />
                </span>
                <strong>{talkingName || talking.name}</strong>
                <span className="muted">正在对话</span>
                <button type="button" className="btn ghost" onClick={() => setTalking(null)}>
                  结束对话
                </button>
              </>
            ) : (
              <span className="muted">自由行动</span>
            )}
          </div>
          <div className="dock-tools">
            <button
              type="button"
              className={`btn ghost dock-fold${tts ? " on" : ""}`}
              onClick={() => {
                const next = !tts;
                setTts(next);
                setTtsOn(next);
                if (!next) stopSpeaking();
              }}
              title={tts ? "NPC 朗读：开（点一下静音）" : "NPC 朗读：关（点一下开启）"}
              aria-pressed={tts}
            >
              {tts ? "朗读" : "静音"}
            </button>
            <button
              type="button"
              className="btn ghost dock-fold"
              onClick={() => {
                // 一键跳过：停止朗读队列 + 跳过打字动画 + 定位到最新剧情
                stopSpeaking();
                onSkipLog();
              }}
              title="跳过：停止朗读、跳过打字、跳到最新"
              aria-label="跳过朗读与打字动画"
            >
              <svg width="15" height="12" viewBox="0 0 15 12" aria-hidden="true">
                <path d="M1 1 L6.5 6 L1 11 Z" fill="currentColor" />
                <path d="M8 1 L13.5 6 L8 11 Z" fill="currentColor" />
              </svg>
            </button>
          </div>
        </div>

        <div
          className="log"
          ref={logRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
          }}
          onClick={() => {
            stopSpeaking();
            onSkipLog();
            stickRef.current = true;
            requestAnimationFrame(scrollToBottom);
          }}
          title="点击可跳过打字动画与朗读，并定位到最新剧情"
        >
          {hasEarlier && (
            <button
              type="button"
              className="btn ghost load-earlier"
              disabled={loadingEarlier}
              onClick={(e) => {
                // 不触发日志区的"跳过打字 + 滚到底部"
                e.stopPropagation();
                onLoadEarlier();
              }}
            >
              {loadingEarlier ? "正在加载更早…" : "加载更早"}
            </button>
          )}
          {lines.map((l) => (
            <BubbleLine key={l.id} kind={l.kind} text={l.text} />
          ))}
          {pendingLines?.map((l, i) => (
            <BubbleLine key={`pending-${i}`} kind={l.kind} text={l.text} pending />
          ))}
          {investigation.facts.map((text, index) => <BubbleLine key={`investigation-${index}`} kind="fact" text={text} />)}
          {typing && <BubbleLine key="typing" kind={typing.kind} text={typing.text} caret />}
          {busy && !typing && <BubbleLine kind="system" text="…" />}
          {waitingForInterjection && <BubbleLine kind="system" text="对方说完了，等你插话…" />}
        </div>

        {investigation.view?.verify && (
          <div className="investigation-verify" role="status">
            {investigation.view.verify.ready
              ? investigation.view.step === "t3"
                ? "可以分次核对；普通聊天不会判定。只有紧邻当前对象的一次公开直问可能作为追问上下文；点“核对证据”提交这次要核对的内容。"
                : "证据已经齐了：点“核对证据”，把这次要核对的事实说清楚。"
              : `还缺：${investigation.view.verify.missing.map((entry) => entry.name).join("、") || "当前场景/在场条件"}`}
          </div>
        )}
        {investigation.lastVerify && investigation.lastVerify.step === investigation.view?.step && (
          <div className={`investigation-verify-result ${investigation.lastVerify.phase}`} role="status" aria-live="polite">
            <span>{investigation.lastVerify.message}</span>
            {investigation.lastVerify.phase === "unconfirmed" && (
              <button type="button" className="btn" disabled={dockBusy} onClick={() => investigation.discardVerify()}>
                放弃本次核对
              </button>
            )}
            {investigation.lastVerify.phase === "unconfirmed" && investigation.lastVerify.retryable && (
              <button
                type="button"
                className="btn retry"
                disabled={dockBusy}
                onClick={() => {
                  const clickDraft = captureDraft();
                  void investigation.retryVerify().then((res) => {
                    if (res.request && shouldClearDraft(res.request, clickDraft, captureDraft(), {
                      result: res.result,
                      accepted: res.accepted,
                      completedStep: res.completedStep,
                    })) {
                      onInput(""); setVerifyInput("");
                    }
                  });
                }}
              >
                重试上次核对
              </button>
            )}
          </div>
        )}
        {investigation.view?.evidence && investigation.view.evidence.length > 0 && (
          <details className="investigation-evidence">
            <summary>已取得的证据（{investigation.view.evidence.length}）</summary>
            <ul>
              {investigation.view.evidence.map((entry) => (
                <li key={entry.id}><strong>{entry.name}</strong>：{entry.text}</li>
              ))}
            </ul>
          </details>
        )}
        {investigation.view?.endings && investigation.view.endings.length > 0 && (
          <div className="investigation-endings" role="group" aria-label="结局选择">
            {investigation.view.endings.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className={`btn${endingChoice === entry.id ? " active" : ""}`}
                aria-pressed={endingChoice === entry.id}
                onClick={() => setEndingChoice(entry.id)}
                disabled={dockBusy}
              >
                {entry.label}
              </button>
            ))}
            {endingChoice && (
              <button
                type="button"
                className="btn primary"
                disabled={dockBusy}
                onClick={() => {
                  void investigation.ending(endingChoice).then((ok) => {
                    if (ok) setEndingChoice(null);
                  });
                }}
              >
                确认：{investigation.view.endings.find((entry) => entry.id === endingChoice)?.confirm}
              </button>
            )}
          </div>
        )}
        {investigation.error && (
          <div className="err" role="alert">
            <span>{investigation.error}</span>
            <button type="button" className="btn retry" onClick={investigation.reload}>刷新</button>
          </div>
        )}


        {blocked && (
          <div className={`scene-notice${blocked.kind === "unlocatable" ? " unlocatable" : ""}`}>
            <span>
              {blocked.kind === "unlocatable"
                ? `${blocked.name} 不在这里，而且${blocked.reason}，所以没法直接找过去。`
                : blocked.kind === "tooFar"
                  ? `${blocked.name} 就在附近，但${blocked.reason}。`
                  : `${blocked.name} 不在这里（现在在「${blocked.locName}」）。`}
            </span>
            {blocked.kind === "elsewhere" && (
              <button type="button" className="btn" onClick={() => void goToBlocked()} disabled={busy || travelling}>
                {travelling ? "正在前往…" : "前往 TA 所在地"}
              </button>
            )}
            {blocked.kind === "elsewhere" && blocked.error && (
              <em className="notice-err">前往失败：{blocked.error}</em>
            )}
            <button type="button" className="btn ghost" onClick={() => setBlocked(null)} disabled={travelling}>
              知道了
            </button>
          </div>
        )}

        {err && (
          <div className="err">
            <span>{err}</span>
            {retryable && (
              <button type="button" className="btn retry" onClick={onRetry} disabled={busy}>
                重试
              </button>
            )}
          </div>
        )}


        {/* v2 demo：说话类型选择 + @谁（点场景里的 NPC 即 talking）。老流程无 v2Modes 时不显示。
            注意：这里**不能**加 requiresAction 门控——broadcast/addressed/dm 的 requiresAction 是 false，
            一加就会让「让他们继续聊」在默认模式下整块消失（PR #148 审阅 P1-a）。说话类型下拉在 form 里，这里不重复。 */}
        {v2Active && v2Modes && (
          <div className="v2-composer-opts">
            {currentMode?.requiresAction && (
              <input
                className="v2-action"
                value={action}
                onChange={(e) => {
                  setAction(e.target.value);
                  setV2Touched(true);
                }}
                placeholder="伴随动作（必填，自然语言）"
                disabled={busy || !state}
              />
            )}
            {onAutoRound && !isInvestigation && (
              <button
                type="button"
                className="btn ghost v2-auto-round"
                onClick={onAutoRound}
                disabled={busy || !state}
                title="让身边的 NPC 自己接着聊一轮（服务端按轮次限流）"
              >
                让他们继续聊
              </button>
            )}
          </div>
        )}
        {v2Active && investigationComposer && !verifyActive && (
          <div
            className="v2-effective-sender"
            role="status"
            aria-live="polite"
            data-mode={investigationComposer.mode}
            data-target={investigationComposer.target?.id ?? ""}
          >
            说话方式：{investigationComposer.modeInfo?.label ?? investigationComposer.mode} ·{" "}
            {investigationComposer.target ? `对象：${investigationComposer.target.name}` : "无对话对象"}
          </div>
        )}
        {/* 本地校验提示：与引擎规则一致，拦在提交前；进房未交互时不提前打扰（等用户先动一下） */}
        {speakErr && (
          <div className="v2-hint" role="alert">
            {speakErr}
          </div>
        )}
        {v2Active && v2Touched && !v2Check.ok && (
          <div className="v2-hint" role="status">
            {v2Check.reason}
          </div>
        )}
        {zeroActionPoints && onRest && (
          <div className="action-rest" role="status">
            <span>行动点已用完：休息一下推进时段，行动点会回满。</span>
            <button type="button" className="btn" onClick={onRest} disabled={busy}>
              推进时段
            </button>
          </div>
)}
        <div className="px-quickbar" aria-label="背包">
          <button type="button" className="px-quick-btn" onClick={() => setInvOpen(true)} disabled={!state || busy} title="打开背包（I）">
            <img src="/items/notebook.png" alt="" /> 背包 <span className="px-quick-key">I</span>
          </button>
        </div>
        <div className="px-verb-wrap">
          <div className="px-verb-bar" aria-label="快捷动作">
            <button type="button" className="px-verb" onClick={() => say("看看周围")} disabled={busy}>观察</button>
            {npcs.length > 0 && (
              <button
                type="button"
                className="px-verb"
                onClick={() => {
                  const near = npcs.filter((n) => nearby === null || nearby.includes(n.id));
                  const list = near.length > 0 ? near : npcs;
                  const next = list[(list.findIndex((n) => n.id === lastNpcOpenRef.current) + 1) % list.length]!;
                  const pick = (talking ? list.find((n) => n.id === talking.id) : undefined) ?? next;
                  openNpcBox(pick.id);
                }}
                disabled={busy}
              >交谈</button>
            )}
            <button
              type="button"
              className={`px-verb px-verb-more${moreOpen ? " open" : ""}`}
              onClick={() => setMoreOpen((v) => !v)}
              aria-expanded={moreOpen}
              aria-haspopup="menu"
            >
              更多 {moreOpen ? "▴" : "▾"}
            </button>
          </div>
          {moreOpen && (
            <>
              <div className="px-more-backdrop" onClick={() => setMoreOpen(false)} />
              <div className="px-more-panel" role="menu" aria-label="更多动作">
                <div className="px-more-group">
                  <div className="px-more-title">调研</div>
                  <div className="px-more-grid">
                    <button type="button" className="px-more-item" onClick={() => { setBoardOpen(true); setMoreOpen(false); }} disabled={busy}>推理板</button>
                    {canClue && (
                      <button type="button" className="px-more-item" onClick={() => { say("拼线索"); setMoreOpen(false); }} disabled={busy}>拼线索</button>
                    )}
                  </div>
                </div>
                <div className="px-more-group">
                  <div className="px-more-title">校园</div>
                  <div className="px-more-grid">
                    {canShop && (
                      <button type="button" className="px-more-item" onClick={() => { say("看看小店"); setMoreOpen(false); }} disabled={busy}>买东西</button>
                    )}
                    {canWork && (
                      <button type="button" className="px-more-item" onClick={() => { say(sceneLocId === "loc_library" ? "整理书架" : "帮忙跑腿"); setMoreOpen(false); }} disabled={busy}>兼职</button>
                    )}
                    {canStudy && (
                      <button type="button" className="px-more-item" onClick={() => { say("自习"); setMoreOpen(false); }} disabled={busy}>自习</button>
                    )}
                    {canQuiz && (
                      <button type="button" className="px-more-item" onClick={() => { say("课堂小测"); setMoreOpen(false); }} disabled={busy}>答题</button>
                    )}
                    <button type="button" className="px-more-item" onClick={() => { say("回宿舍休息"); setMoreOpen(false); }} disabled={busy}>回宿舍</button>
                    {canSleep && (
                      <button type="button" className="px-more-item" onClick={() => { void sleepNow(); setMoreOpen(false); }} disabled={busy}>睡觉</button>
                    )}
                  </div>
                </div>
                <div className="px-more-group">
                  <div className="px-more-title">角色</div>
                  <div className="px-more-grid">
                    <button type="button" className="px-more-item" onClick={() => { setInvOpen(true); setMoreOpen(false); }} disabled={!state || busy}>背包</button>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
        {(() => {
          const a = state?.entities[playerId]?.attrs ?? {};
          return (typeof a["quiz_q"] === "string" && a["quiz_q"] !== "") || (typeof a["puzzle_q"] === "string" && a["puzzle_q"] !== "");
        })() && (
          <div className="px-verb-bar" aria-label="答题选项">
            <span className="px-quick-empty">选答案：</span>
            {["A", "B", "C", "D"].map((letter) => (
              <button key={letter} type="button" className="px-verb" onClick={() => say(`选${letter}`)} disabled={busy}>
                {letter}
              </button>
            ))}
          </div>
        )}
        {isInvestigation && investigation.view?.current && (!investigation.view.endings || investigation.view.endings.length === 0) && (
          <div className="px-verify-box" role="group" aria-label="核对证据">
            <div className="px-verify-head">
              <strong>核对证据</strong>
              <span className="px-verify-status">
                {verifyReady ? "证据齐了：把这次要核对的事实说清楚（普通聊天不会触发判定）。" : `还缺：${investigation.view.verify?.missing.map((entry) => entry.name).join("、") || "当前场景/在场条件"}`}
              </span>
            </div>
            <div className="px-verify-row">
              <input
                value={verifyInput}
                onChange={(e) => setVerifyInput(e.target.value)}
                placeholder="输入这次要核对的话：把时间、地点、证据或对方的说法说清楚…"
                disabled={dockBusy || !state || !verifyReady}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    submitVerify();
                  }
                }}
              />
              <button
                type="button"
                className="btn primary"
                onClick={submitVerify}
                disabled={dockBusy || !state || !verifyInput.trim() || !investigation.view?.current || !verifyReady}
              >
                提交核对
              </button>
            </div>
            {!verifyReady && <div className="px-verify-hint">先按线索完成上述条件，再回来核对。</div>}
          </div>
        )}
        {candidates.length > 0 && (
          <div className="candidate-row" aria-label="候选行动">
            <CandidatePanel
              candidates={candidates}
              disabled={busy}
              ready={Boolean(state)}
              onActivate={activateCandidate}
            />
          </div>
        )}
        {!npcOpen && (
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            if (verifyActive) {
              if (submitDisabled) return;
              const target = talking?.id ?? investigation.view?.current?.target;
              const clickDraft = captureDraft();
              void investigation.verify(input, target).then((res) => {
                // 用原始 request 对比点击时与完成时真实草稿；重试旧请求时点击草稿是新内容，不会误清。
                if (res.request && shouldClearDraft(res.request, clickDraft, captureDraft(), {
                  result: res.result,
                  accepted: res.accepted,
                  completedStep: res.completedStep,
                })) {
                  onInput(""); setVerifyInput("");
                }
              });
              return;
            }
            if (v2Active && onSendUtterance) {
              if (!v2Check.ok) return;
              const effectiveTarget = investigationComposer?.target
                ?? (talking ? { id: talking.id, name: talkingName } : null);
              // 调查房 V2 的对象/在场/方式有效性已统一由 resolveComposer 校验，
              // 避免 targetPresence=any 的 dm 再被旧的 nearby 门槛误拦。
              const block = investigationComposer ? null : speakBlocked(effectiveTarget);
              if (block) {
                setSpeakErr(block);
                return;
              }
              setSpeakErr(null);
              onSendUtterance(draft);
              setAction("");
              return;
            }
            onSend(talking ? { id: talking.id, name: talkingName } : null);
          }}
        >
          {/* 说话类型放在输入框左侧，只留下拉本身 */}
          {v2Active && v2Modes && (
            <select
              className="v2-mode-select"
              aria-label="说话类型"
              title="说话类型"
              value={mode}
              onChange={(e) => {
                setMode(e.target.value);
                setModeExplicit(true);
                setV2Touched(true);
              }}
              disabled={busy || !state}
            >
              {v2Modes.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          )}
          {v2Active && currentMode?.contentless && !verifyActive ? (
            <div className="v2-contentless-note" role="note">
              此方式只填动作，不说话
            </div>
          ) : (
            <input
              value={input}
              onChange={(e) => {
                onInput(e.target.value);
                setV2Touched(true);
              }}
              placeholder={
                verifyActive
                  ? investigation.view?.step === "t3"
                    ? "输入这次要核对的话；可以分几次核对，普通聊天不会判定。"
                    : "输入这次要核对的话；把时间、地点、证据或对方的说法说清楚。"
                  : isInvestigation
                  ? investigation.view?.step === "t3"
                    ? talking
                      ? `对${talkingName}说话；普通聊天不判定；只有紧邻当前对象的一次公开直问可能提供上下文；核对请点“核对证据”…`
                      : "输入你要调查或告诉对方的话；普通聊天不判定；只有紧邻当前对象的一次公开直问可能提供上下文；核对请点“核对证据”…"
                    : talking
                      ? `对${talkingName}说话，或点“核对证据”提交结论…`
                      : "输入你要调查或告诉对方的事实；核对结论请点“核对证据”…"
                  : v2Active
                  ? talking
                    ? `对${talkingName}说…（自然语言）`
                    : "公开说什么？（自然语言，点 NPC 可改为私下说）"
                  : talking
                    ? `对${talkingName}说…`
                    : "你要做什么？（也可以直接用 WASD 走动）"
              }
              disabled={dockBusy || !state}
            />
          )}
          <button type="submit" disabled={submitDisabled}>
            {verifyActive ? "提交核对" : "行动"}
          </button>
        </form>
        )}
        </div>
      </div>
      {toasts.length > 0 && (
        <div className="px-toast-stack" aria-live="polite">
          {toasts.map((x) => (
            <div key={x.id} className="px-toast">{x.text}</div>
          ))}
        </div>
      )}
      {state && invOpen && (
        <InventoryPanel
          state={state}
          actorId={playerId}
          npcs={npcs}
          busy={busy}
          onClose={() => setInvOpen(false)}
          onGift={(item, npc) => {
            setInvOpen(false);
            void socialAction("gift", { npcId: npc.id, itemId: item.entityIds[0] });
          }}
        />
      )}
      {caseOpen && investigation.view && (
        <div className="case-modal-overlay" role="dialog" aria-modal="true" aria-label="当前调查：305 里的空模板" onClick={() => setCaseOpen(false)}>
          <div className="case-modal" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="case-modal-close" onClick={() => setCaseOpen(false)} aria-label="关闭">×</button>
            <InvestigationHud view={investigation.view} />
            <div className="case-modal-foot">点击空白处或按 Esc 关闭 · 核对证据仍在下方面板</div>
          </div>
        </div>
      )}
      {npcOpen && (
        <NpcDialogueBox
          key={npcOpen.id}
          npc={npcOpen}
          lines={lines}
          busy={busy}
          input={input}
          onInput={onInput}
          onSend={sendDialogChat}
          sendDisabled={submitDisabled || !input.trim()}
          onTalk={(npc) => {
            // 打招呼只加好感，不关闭面板；继续在输入框里打字即可
            void socialAction("talk", { npcId: npc.id });
          }}
          onGift={() => {
            setNpcOpenId(null);
            setInvOpen(true);
          }}
          onClose={() => setNpcOpenId(null)}
          onCloseAll={() => setNpcOpenId(null)}
        />
      )}    </div>
  );
}
