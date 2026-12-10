/**
 * 剧情面板的展示映射（纯函数，便于 node 测试；不引 jsdom）。
 *
 * 只把服务端返回的 reason/blockers 翻译成人话；剧情文本本身永远来自 arc.json。
 */
import type { StoryBeat, StoryGateResult } from "./story-api.ts";

/** b4_rumor → b4；用于调试提示「进入 b4 成功/失败」 */
export function beatCode(id: string | null | undefined): string {
  const value = (id ?? "").trim();
  if (value === "") return "剧情";
  const cut = value.indexOf("_");
  return cut > 0 ? value.slice(0, cut) : value;
}

/** 判定后的简洁调试提示，格式固定：进入 bX 成功 / 进入 bX 失败 */
export function applyHint(gateId: string | null | undefined, applied: boolean): string {
  return `进入 ${beatCode(gateId)} ${applied ? "成功" : "失败"}`;
}

/**
 * apply 是否算成功：真正写入，或门已经开过（already）。
 * already 是幂等的成功结果，不能当失败展示。
 */
export function isApplySuccess(res: Pick<StoryGateResult, "applied" | "reason">): boolean {
  return res.applied === true || res.reason === "already";
}

/** apply 结果的补充小字：成功写入不补；already 说明幂等；其余给失败原因 */
export function applyDetail(res: Pick<StoryGateResult, "applied" | "reason">): string | undefined {
  if (res.applied === true) return undefined;
  if (res.reason === "already") return "已写入，无需重复";
  return gateReasonText(res.reason);
}

export function gateCheckLabel(res: StoryGateResult): string {
  if (!res.ok) return "检查失败（判定服务异常）";
  if (!res.eligible) return "当前不满足推进条件";
  return res.decision === "advance" ? "满足推进条件（可推进）" : "判定暂不推进（hold）";
}

const REASONS: Record<string, string> = {
  story_step: "当前剧情节点还不是推进门节点",
  location: "不在推进门要求的场景",
  eligible_npc: "推进门要求的目标 NPC 不在场或还没认识",
  context: "剧情上下文组装失败",
  already: "这扇门已经开过了",
  stale: "状态已变化（节点/地点/目标），请刷新后重试",
  cooldown: "推进门冷却中，稍后再试",
  arbiter_unavailable: "服务端没有可用的裁决器",
  arbiter_failed: "写入状态失败",
  arbiter_rejected: "写入被裁决器拒绝",
  no_key: "服务端未配置判定模型密钥（OPENROUTER_API_KEY）",
  schema: "判定模型返回格式异常",
  timeout: "判定模型超时",
  transport: "判定服务不可达",
  hold: "判定结果：暂不推进",
};

export function gateReasonText(reason: string | undefined): string {
  if (!reason) return "—";
  return REASONS[reason] ?? `未知原因（${reason}）`;
}

const BLOCKERS: Record<string, string> = {
  model_hold: "模型选择 hold",
  confidence_below_minimum: "置信度低于阈值",
  bad_faith: "检测到负信行为",
  no_positive_signal: "没有可信的正面信号",
};

export function blockerText(blocker: string): string {
  return BLOCKERS[blocker] ?? blocker;
}

/**
 * 剧情说明：优先 arc.json 的 brief；缺字段时按现有字段（id/幕/地点）回退展示。
 * 未开局 / 已结算 / 节点找不到时给可操作提示，不编造剧情文本。
 */
export function beatDetail(beat: StoryBeat | null, step: string): string {
  if (beat?.brief) return beat.brief;
  if (beat) {
    const place = beat.where ? ` · ${beat.where}` : "";
    return `${beat.id}（第 ${beat.act} 幕${place}；剧本未提供 brief，先按节点字段展示）`;
  }
  if (step === "") return "主线尚未开局：下一次时段推进（map tick）会写入首个节点。";
  if (step === "end" || step.startsWith("end_")) return `主线已结算（${step}）。`;
  return `剧本里找不到节点 ${step}，请检查 content/story/arc.json。`;
}

/** 两个开关都关/只关 apply 时给可读提示；都开返回 null */
export function gateDisabledText(flags: { gate: boolean; apply: boolean }): string | null {
  if (!flags.gate) return "推进门未开启：启动服务端时设置 GALGAME_STORY_GATE=1。";
  if (!flags.apply) return "推进写入未开启：再加 GALGAME_STORY_GATE_APPLY=1。";
  return null;
}

export function shortHash(hash: string | undefined): string {
  return hash ? hash.slice(0, 12) : "—";
}
