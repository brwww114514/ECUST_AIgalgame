/**
 * 对话气泡的纯展示决策：把一条 UI 行拆成「谁说的 / 正文 / 靠哪边 / 轻重」。
 *
 * 只做展示格式化，不读网络、不碰权威状态；组件只负责按结果摆放 DOM。
 * 说话人名只能从文本里已有的「名字：」前缀拿（v2 台词由 conversation-view 拼好），
 * 拿不到就不硬编，气泡照样显示正文。
 */
import type { LineKind } from "./ui.ts";

/** 气泡靠哪边：玩家在右、NPC/旁白在左 */
export type BubbleSide = "left" | "right";

/** 视觉轻重：台词最强，旁白次之，动作/系统/事实最弱 */
export type BubbleTone = "speech" | "narrative" | "action" | "system" | "fact";

export interface SpeechBubble {
  side: BubbleSide;
  /** 能解析出的说话人名；旁白/系统/无前缀的 NPC 行为 null */
  speaker: string | null;
  /** 去掉重复「名字：」前缀后的正文 */
  body: string;
  tone: BubbleTone;
}

/** 「名字：」前缀：名字不超过 24 字且不含冒号/换行；全角半角冒号都认 */
const SPEAKER_PREFIX = /^([^：:\n]{1,24})[：:]\s*/;

/** 把「名字：正文」拆开；不是说话人标签时原样返回（避免把「林雨来了」削成「来了」）。 */
export function splitSpeaker(text: string): { speaker: string | null; body: string } {
  const match = SPEAKER_PREFIX.exec(text);
  if (!match) return { speaker: null, body: text };
  const speaker = (match[1] ?? "").trim();
  const body = text.slice(match[0].length).trim();
  // 只有「名字 + 冒号」而没有正文时不算标签，否则气泡会变成一句空话
  if (!speaker || body === "") return { speaker: null, body: text };
  return { speaker, body };
}

/** 一条渲染行的气泡决策；LineKind 是唯一分流依据。 */
export function bubbleFor(line: { kind: LineKind; text: string }): SpeechBubble {
  const text = line.text.trim();
  switch (line.kind) {
    case "player":
      // 玩家自己的发言靠右，标一个「你」就够（真实昵称在这一层拿不到）
      return { side: "right", speaker: "你", body: text, tone: "speech" };
    case "npc": {
      const { speaker, body } = splitSpeaker(text);
      return { side: "left", speaker, body, tone: "speech" };
    }
    case "action":
      return { side: "left", speaker: null, body: text, tone: "action" };
    case "narrative":
      return { side: "left", speaker: null, body: text, tone: "narrative" };
    case "fact":
      return { side: "left", speaker: null, body: text, tone: "fact" };
    case "system":
    default:
      return { side: "left", speaker: null, body: text, tone: "system" };
  }
}
