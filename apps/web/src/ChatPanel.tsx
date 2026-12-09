/**
 * 对话页 = 2D 场景 + 底部对话框。
 *
 * 场景里用 WASD 走动、点 NPC 说话、点门换地方；
 * 对话框始终在底部（叙事要一直看得见），点 NPC 之后标题变成"和谁在说话"，
 * 输入框的提示也跟着换 —— 但输入仍然是自然语言，不受对话对象限制。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import InventoryPanel from "./InventoryPanel.tsx";
import NpcDialogueBox from "./NpcDialogueBox.tsx";
import { localPanelsOpen } from "./overlay-gate.ts";
import { nearbyNpcs, type NearbyNpc } from "./inventory.ts";
import { runSocial } from "./social-api.ts";
import QuestPanel from "./QuestPanel.tsx";
import { runSleep } from "./sleep-api.ts";
import type { ViewPatch, WorldState } from "../../../packages/shared/src/contract/types.ts";
import CampusMap from "./CampusMap.tsx";
import CandidatePanel from "./CandidatePanel.tsx";
import InteriorMap from "./InteriorMap.tsx";
import { speakLine, stopSpeaking, ttsOn, setTtsOn } from "./tts.ts";
import DeductionBoard, { parseBoard } from "./DeductionBoard.tsx";
import { runDeduction, type DeductionReq } from "./deduction-api.ts";
import MiniMap from "./MiniMap.tsx";
import { candidateKeyIndex } from "./candidate-keys.ts";
import { buildCandidates } from "./candidates.ts";
import type { SuggestionInput } from "./candidates.ts";
import { getMap } from "./api.ts";
import type { MapView } from "./api.ts";
import { interiorFor, interiorNpcSpot } from "./interior.ts";
import { planNpcTalk } from "./npc-presence.ts";
import { validateUtteranceDraft } from "./conversation-api.ts";
import type { UtteranceDraft, UtteranceModeInfo } from "./conversation-api.ts";
import { phaseLabel } from "./ui.ts";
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
  /** 点左上角小地图：展开全屏地图选点 */
  roomId: string;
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
  /** v2 回合的乐观玩家行：等引擎把自己的 delivery 投回来就清掉（避免点了发送没反应） */
  pendingLines?: { kind: LineKind; text: string }[];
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
  onLoadEarlier,
  v2Modes,
  onSendUtterance,
  onAutoRound,
  pendingLines,
}: ChatPanelProps) {
  const [talking, setTalking] = useState<{ id: string; name: string } | null>(null);
  /** 周围可说话的 NPC（由地图每 160ms 上报；对话/公开说都以它为门槛） */
  /** null = 地图还没上报（放行）；[] = 确实没人在旁边（拦） */
  const [nearby, setNearby] = useState<string[] | null>(null);
  /** 星露谷式面板：物品栏 / 当前打开的 NPC 互动 */
  const [invOpen, setInvOpen] = useState(false);
  const [npcOpenId, setNpcOpenId] = useState<string | null>(null);
  const [questOpen, setQuestOpen] = useState(false);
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
    if (typeof am === "string" && am !== bm) out.push("命痕更新（按 J 看主线日志）");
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
      if (key === "j") {
        if (overlayOpen) return;
        e.preventDefault();
        setQuestOpen((v) => !v);
        return;
      }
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
  /** 当前所在室内地图对应的场景 id；null = 在校园大地图 */
  const [inside, setInside] = useState<string | null>(null);
  /** 刚点了入口、等世界状态真的走到该场景后再切渲染 */
  const [enteringInterior, setEnteringInterior] = useState<string | null>(null);
  /** v2 demo：当前说话类型（mode）与动作文本（action）；仅在 v2Modes 提供时显示 */
  const [mode, setMode] = useState("broadcast");
  const [action, setAction] = useState("");
  // 进房后用户尚未选择说话类型/输入内容时，不提前弹校验提示（避免一进房就报"请填写说话内容或动作"）
  const [v2Touched, setV2Touched] = useState(false);
  const logRef = useRef<HTMLDivElement | null>(null);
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
  }, [lines, typing?.text]);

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

  // 换地点后把对话对象清掉：你走出去，就不该还挂着"和谁说话"
  useEffect(() => {
    setTalking(null);
  }, [pos?.locId]);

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
    setTalking({ id: pendingTalk.id, name: pendingTalk.name });
    // issue #110：选中对话目标即视为"已交互"，否则缺伴随动作时按钮禁用却无提示
    setV2Touched(true);
    setPendingTalk(null);
    setBlocked(null);
  }, [pos?.locId, pendingTalk]);

  // 地图数据：每次换地点重拉一次，顺便更新 NPC 的实时位置
  useEffect(() => {
    if (!roomId) return;
    let alive = true;
    getMap(roomId)
      .then((m) => {
        if (alive) setMap(m);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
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
    // 只有「对某人说 / 私信」才需要身边有人。
    // broadcast 不拦：输入框同时用来执行行动（"去一食堂""看看书架"），
    // 拦了会让这些操作看起来点了没反应。
    if (mode !== "addressed" && mode !== "dm") return null;
    if (!target) return "先点一个身边的 NPC，再说这句话。";
    if (nearby !== null && !nearby.includes(target.id)) return `${target.name} 不在你身边，走近一点。`;
    return null;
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
        setBlocked({ kind: "tooFar", id, name: plan.npc.name || fallbackName, reason: "离得有点远，走近一点再说话" });
        return;
      }
      setBlocked(null);
      setTalking({ id: plan.npc.id, name: plan.npc.name || fallbackName });
      // issue #110：点选在场 NPC 与选方式/输入同等视为"已交互"，让缺参数的校验提示出现
      setV2Touched(true);
      return;
    }
    setTalking(null);
    if (plan.kind === "unlocatable") {
      setBlocked({ kind: "unlocatable", id, name: plan.name, reason: plan.reason });
      return;
    }
    setBlocked({ kind: "elsewhere", id, name: plan.npc.name || fallbackName, locId: plan.locId, locName: plan.locName });
  };

  const goToBlocked = async () => {
    if (!blocked || blocked.kind !== "elsewhere" || travelling || busy) return;
    const target = blocked;
    setTravelling(true);
    setBlocked({ ...target, error: undefined });
    const res = await onEnterScene(target.locId);
    setTravelling(false);
    if (!res.ok) {
      setBlocked({ ...target, error: res.message ?? "无法到达" });
      return;
    }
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
const stats = (Object.values(panels ?? {})[0] ?? []).slice(0, 4);

  // 室内视图：当前场景是否挂了室内地图，以及馆内的 NPC（位置按索引落到馆内座位点）
  const insideInterior = inside ? interiorFor(inside) : null;
  const interiorNpcs = useMemo(() => {
    if (!map || !inside) return [];
    return map.npcs
      .filter((n) => n.locId === inside)
      .map((n, i) => ({ ...n, ...interiorNpcSpot(i) }));
  }, [map, inside]);

  // v2 demo：当前说话类型与本地校验（规则对齐引擎 delivery.ts，避免用户第一次点就吃 E_SCHEMA_INVALID）
  const v2Active = Boolean(v2Modes && v2Modes.length > 0 && onSendUtterance);
  const currentMode = v2Modes?.find((m) => m.id === mode);

  // 自动 NPC 对话：不再需要「让他们继续聊」按钮。
  // 条件是「至少两位 NPC 就在你身边」（nearby 由地图按 TALK_DIST 上报）——
  // 他们真的走到了一起，你才听得到；隔着半个校园不会凭空开聊。
  // 冷却 75s，服务端的 maxAutoRounds 还会再限一次。
  useEffect(() => {
    if (!onAutoRound || !v2Active || !state) return;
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
  }, [onAutoRound, v2Active, state, busy, nearby, map]);
  const draft = {
    mode,
    ...(talking ? { target: talking.id } : {}),
    ...(currentMode?.contentless ? {} : { content: input }),
    ...(action ? { action } : {}),
  };
  const v2Check = v2Active && v2Modes ? validateUtteranceDraft(draft, v2Modes) : { ok: true };
  const submitDisabled = busy || !state || !v2Check.ok;

  // 候选行动：只依赖 suggestions，kind 由来源给出；去重/编号在纯函数里做（见 candidates.ts）
  const candidates = useMemo(() => buildCandidates(suggestions), [suggestions]);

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

  // ---- 对话框与旁白分流 ----
  // 正在逐字打的台词优先（v1/v2 共用 typing 通道）；否则取最后一条已提交的 NPC 台词。
  const liveSpeech = typing && typing.kind === "npc" ? typing : null;
  const lastSpeech = useMemo(() => {
    // 只认「正在对话的这个人」说的话：台词前缀是「名字：」，对不上就不放进对话框，
    // 免得和林静聊天时把白晓通的上一句塞进来。
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const l = lines[i];
      if (!l || l.kind !== "npc") continue;
      if (!talkingName) return l;
      if (l.text.startsWith(`${talkingName}：`) || l.text.startsWith(`${talkingName}:`)) return l;
    }
    return null;
  }, [lines, talkingName]);
  /** 只有「正在和某人说话」时才把台词放进对话框；否则台词留在旁白流里 */
  const speech = talking ? (liveSpeech ?? lastSpeech) : null;
  /**
   * 对话框只在「正在说话」时出现：
   * - 打字中（liveSpeech）常显；
   * - 说完后停留 2.6 秒就收起，不常驻。
   */
  const [boxVisible, setBoxVisible] = useState(false);
  useEffect(() => {
    if (!talking) {
      setBoxVisible(false);
      return;
    }
    if (liveSpeech) {
      setBoxVisible(true);
      return;
    }
    if (!lastSpeech) {
      setBoxVisible(false);
      return;
    }
    setBoxVisible(true);
    const timer = window.setTimeout(() => setBoxVisible(false), 2600);
    return () => window.clearTimeout(timer);
  }, [talking, Boolean(liveSpeech), lastSpeech?.id]);

  /** 对话框里已经展示了这一行，就从日志里移除，避免同一句出现两次 */
  const shownInBox = boxVisible && speech && speech === lastSpeech ? lastSpeech.id : null;
  const logLines = useMemo(
    () => (shownInBox === null ? lines : lines.filter((l) => l.id !== shownInBox)),
    [lines, shownInBox],
  );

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
          overlayOpen: overlayOpen || localPanelsOpen({ invOpen, npcOpenId, questOpen, moreOpen }),
          busy: busyRef.current,
          ready: Boolean(state),
          count: candidates.length,
          targetTag: el?.tagName ?? null,
          targetIsContentEditable: el?.isContentEditable ?? false,
        },
      );
      if (index === null) return;
      e.preventDefault();
      // 发给父组件后本帧内不再接第二发：setBusy(true) 的提交慢于本次事件
      busyRef.current = true;
      const picked = onPick(
        candidates[index - 1].text,
        talking ? { id: talking.id, name: talkingName } : null,
      );
      // 父组件返回 send 的 Promise：成功、失败、守卫提前返回都会在 settle 后解除自锁。
      // 不改成「只依赖 busy prop」：第二次按键可能早于 effect 同步 busy，会重新同帧连发；
      // 因此保留 ref，并补上这条确定性的复位路径。onPick 返回 undefined 时交给 busy effect。
      if (picked) {
        void picked.then(
          () => { busyRef.current = false; },
          () => { busyRef.current = false; },
        );
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [candidates, state, overlayOpen, invOpen, npcOpenId, questOpen, moreOpen, talking, talkingName, onPick]);

  return (
    <div className="world-page">

      <div className="world-shell">
        {insideInterior ? (
          <InteriorMap
            key={insideInterior.image}
            interior={insideInterior}
            npcs={interiorNpcs}
            heroSrc={`/heroes/hero-${heroId}-down.png`}
            talkingTo={talking?.id ?? ""}
            busy={busy}
            onTalk={talkTo}
            onExit={() => setInside(null)}
            onNearbyChange={setNearby}
          />
        ) : (
          <CampusMap
            map={map}
            roomId={roomId}
            version={version}
            heroSrc={`/heroes/hero-${heroId}-down.png`}
            talkingTo={talking?.id ?? ""}
            busy={busy}
            onTalk={talkTo}
            onEnter={onEnterScene}
            onEnterInterior={setEnteringInterior}
            onNearbyChange={setNearby}
          />
        )}
        <div className="world-hud-left">
          <MiniMap roomId={roomId} locId={pos?.locId ?? ""} onOpen={onOpenMap} />
          <div className="hud-place">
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
              <span>{state ? `第 ${state.clock.day} 天 · ${phaseLabel(state.clock.phase)}` : "—"}</span>
            </div>
          </div>
        </div>

        <div className="world-hud-right">
          {state && (
            <div className="hud-clock" data-phase={state.clock.phase}>
              <i aria-hidden="true">{PHASE_META[state.clock.phase]?.icon ?? "☀"}</i>
              <div>
                <b>第 {state.clock.day} 天</b>
                <span>{PHASE_META[state.clock.phase]?.name ?? phaseLabel(state.clock.phase)}</span>
              </div>
            </div>
          )}
          {stats.map((r) => (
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
          <div className="world-hint">WASD 走动 · 走近 NPC 点他说话 · 底部也能直接输入行动</div>
        )}

        {/* 视觉小说式立绘：说话时从左侧滑入，站在对话框边上 */}
        {talking && boxVisible && (
          <div className="standee" key={talking.id}>
            <img
              src={`/portraits/${talking.id}.jpg`}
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
      <div className={`dialog-dock${talking ? " talking" : ""}${candidates.length > 0 ? " has-rail" : ""}`}>
        <div className="dock-main">
        {talking && boxVisible && (
          <div className="dialogue-box" role="group" aria-label={`与${talkingName || talking.name}的对话`}>
            <div className="dialogue-name">{talkingName || talking.name}</div>
            <p className="dialogue-text">
              {speech?.text ?? "……"}
              {liveSpeech && <span className="dialogue-caret" />}
            </p>
          </div>
        )}

        <div className="dock-bar">
          {talking ? (
            <>
              <span className="dock-face">
                <img
                  src={`/portraits/${talking.id}.jpg`}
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
          <button
            type="button"
            className="btn ghost dock-fold"
            onClick={() => {
              // 打开时自动拉一次最新快照：别的 tab/回合改了线索也能看到（目前没有推送通道，见 docs/13）
              if (!boardOpen) void deductionAction({ action: "board" });
              setBoardOpen((v) => !v);
            }}
            aria-pressed={boardOpen}
            title="打开推理板：看线索、推导、提交指控"
          >
            推理板
          </button>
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
          {logLines.map((l) => (
            <p key={l.id} className={`line ${l.kind}`}>
              {l.text}
            </p>
          ))}
          {pendingLines?.map((l, i) => (
            <p key={`pending-${i}`} className={`line ${l.kind} pending`}>
              {l.text}
            </p>
          ))}
          {typing && speech !== liveSpeech && (
            <p className={`line ${typing.kind} typing`}>
              {typing.text}
              <span className="caret" />
            </p>
          )}
          {busy && !typing && <p className="line system">…</p>}
          {waitingForInterjection && (
            <p className="line system interjection-wait">对方说完了，等你插话…</p>
          )}
        </div>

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

        {/* 备选行动挪到右侧独立一列（见文件末尾 .dock-rail），这里不再占正文高度 */}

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
        <div className="px-quickbar" aria-label="背包与在场的人">
          <button type="button" className="px-quick-btn" onClick={() => setInvOpen(true)} disabled={!state || busy} title="打开背包（I）">
            <img src="/items/notebook.png" alt="" /> 背包 <span className="px-quick-key">I</span>
          </button>
          {npcs.length === 0 ? (
            <span className="px-quick-empty">只有你</span>
          ) : (
            npcs.map((n) => (
              <button key={n.id} type="button" className="px-quick-npc" onClick={() => setNpcOpenId(n.id)} title={`好感度 ${n.affinity}/100`}>
                {n.name}
                <img src={n.hearts > 0 ? "/ui/heart_full.png" : "/ui/heart_empty.png"} alt="" />
                {n.hearts}
              </button>
            ))
          )}
        </div>
        <div className="px-verb-wrap">
          <div className="px-verb-bar" aria-label="快捷动作">
            <button type="button" className="px-verb" onClick={() => say("看看周围")} disabled={busy}>观察</button>
            {npcs.length > 0 && (
              <button type="button" className="px-verb" onClick={() => setNpcOpenId(npcs[0]!.id)} disabled={busy}>交谈</button>
            )}
            <button type="button" className="px-verb" onClick={() => setQuestOpen(true)} disabled={busy}>日志</button>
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
                <button type="button" className="px-more-item" onClick={() => { setBoardOpen(true); setMoreOpen(false); }} disabled={busy}>推理板</button>
                {(sceneLocId === "loc_canteen" || sceneLocId === "loc_library") && (
                  <button type="button" className="px-more-item" onClick={() => { say("看看小店"); setMoreOpen(false); }} disabled={busy}>买东西</button>
                )}
                {(sceneLocId === "loc_canteen" || sceneLocId === "loc_library") && (
                  <button type="button" className="px-more-item" onClick={() => { say(sceneLocId === "loc_library" ? "整理书架" : "帮忙跑腿"); setMoreOpen(false); }} disabled={busy}>兼职</button>
                )}
                {(sceneLocId === "loc_library" || sceneLocId.startsWith("loc_teaching") || sceneLocId === "loc_lab_25") && (
                  <button type="button" className="px-more-item" onClick={() => { say("自习"); setMoreOpen(false); }} disabled={busy}>自习</button>
                )}
                {(sceneLocId === "loc_teaching_1" || sceneLocId === "loc_library" || sceneLocId.startsWith("loc_lab")) && (
                  <button type="button" className="px-more-item" onClick={() => { say("课堂小测"); setMoreOpen(false); }} disabled={busy}>答题</button>
                )}
                {(sceneLocId === "loc_teaching_1" || sceneLocId === "loc_library" || sceneLocId.startsWith("loc_lab")) && (
                  <button type="button" className="px-more-item" onClick={() => { say("拼线索"); setMoreOpen(false); }} disabled={busy}>拼线索</button>
                )}
                <button type="button" className="px-more-item" onClick={() => { say("回宿舍休息"); setMoreOpen(false); }} disabled={busy}>回宿舍</button>
                {sceneLocId === "loc_dorm3" && (state?.clock.phase === "evening" || state?.clock.phase === "night") && (
                  <button type="button" className="px-more-item" onClick={() => { void sleepNow(); setMoreOpen(false); }} disabled={busy}>睡觉</button>
                )}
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
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            if (v2Active && onSendUtterance) {
              if (!v2Check.ok) return;
              const block = speakBlocked(talking ? { id: talking.id, name: talkingName } : null);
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
          {v2Active && currentMode?.contentless ? (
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
                v2Active
                  ? talking
                    ? `对${talkingName}说…（自然语言）`
                    : "公开说什么？（自然语言，点 NPC 可改为私下说）"
                  : talking
                    ? `对${talkingName}说…`
                    : "你要做什么？（也可以直接用 WASD 走动）"
              }
              disabled={busy || !state}
            />
          )}
          <button type="submit" disabled={submitDisabled}>
            行动
          </button>
        </form>
        </div>

        {candidates.length > 0 && (
          <aside className="dock-rail" aria-label="备选行动">
            <CandidatePanel
              candidates={candidates}
              disabled={busy}
              ready={Boolean(state)}
              target={talking ? { id: talking.id, name: talkingName } : null}
              onPick={(text, t) => {
                const block = speakBlocked(t ?? null);
                if (block) {
                  setSpeakErr(block);
                  return;
                }
                setSpeakErr(null);
                onPick(text, t);
              }}
            />
          </aside>
        )}
      </div>
      {state && questOpen && <QuestPanel state={state} onClose={() => setQuestOpen(false)} />}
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
      {npcOpen && (
        <NpcDialogueBox
          npc={npcOpen}
          lines={lines}
          busy={busy}
          onTalk={(npc) => {
            setNpcOpenId(null);
            void socialAction("talk", { npcId: npc.id });
          }}
          onGift={() => {
            setNpcOpenId(null);
            setInvOpen(true);
          }}
          onClose={() => setNpcOpenId(null)}
        />
      )}    </div>
  );
}
