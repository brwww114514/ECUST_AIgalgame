/** G1b：近期历史字段有界、公开场景按话语身份去重、notice 与玩家原话分离。 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ConversationSessionV2, Delivery } from "../../../shared/src/contract/v2.ts";
import { formatDeliveryFor } from "./npc-agent.ts";
import { loadModes } from "./delivery.ts";
import { MAX_RECENT_ROUNDS } from "./conversation-snapshot.ts";
import { publicSceneText } from "./conversation.helpers.ts";
import { recentOf, rememberRecent } from "./conversation.step.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const modes = await loadModes(`${ROOT}content/v2/utterance-modes.json`);

function delivery(utteranceId: string, to: string, content: string): Delivery {
  return { to, speaker: "npc_ma", utteranceId, mode: "broadcast", channels: ["content"], content };
}

const present = [
  { id: "plr_self", name: "你", kind: "plr" },
  { id: "npc_lin", name: "林月", kind: "npc" },
  { id: "npc_ma", name: "马骁", kind: "npc" },
] as const;

describe("G1b 近期历史", () => {
  it("按会话字段有界保存最近 N 轮；不同会话互不串", () => {
    const s = { id: "conv_a" } as ConversationSessionV2;
    for (let turn = 1; turn <= MAX_RECENT_ROUNDS + 2; turn++) {
      rememberRecent(s, turn, [delivery(`u${turn}`, "npc_lin", `第${turn}句`)]);
    }
    const rounds = recentOf(s);
    expect(rounds).toHaveLength(MAX_RECENT_ROUNDS);
    expect(rounds[0]!.turn).toBe(3);
    expect(rounds.at(-1)!.turn).toBe(MAX_RECENT_ROUNDS + 2);
    const other = { id: "conv_b" } as ConversationSessionV2;
    expect(recentOf(other)).toHaveLength(0);
  });

  it("公开场景按 utteranceId 去掉多接收者副本，但同文不同轮/不同 ID 保留", () => {
    const copies = [delivery("u-same", "npc_lin", "同一句"), delivery("u-same", "npc_ma", "同一句")];
    expect(publicSceneText(copies, modes)).toHaveLength(1);
    expect(publicSceneText(copies, modes)[0]).toContain("同一句");
    const separate = [delivery("u-1", "npc_lin", "同一句"), delivery("u-2", "npc_lin", "同一句")];
    expect(publicSceneText(separate, modes)).toHaveLength(2);
    const differentSpeaker = [
      { ...delivery("u-same", "npc_lin", "同一句"), speaker: "npc_lin" },
      { ...delivery("u-same", "npc_ma", "同一句"), speaker: "npc_ma" },
    ];
    expect(publicSceneText(differentSpeaker, modes)).toHaveLength(2);
    const hidden: Delivery[] = [{ to: "npc_lin", speaker: "npc_ma", utteranceId: "u-dm", mode: "dm", channels: ["content"], content: "私信" }];
    expect(publicSceneText(hidden, modes)).toHaveLength(0);
  });

  it("玩家原文在 player_input 内，动作和系统 notice 在外部", () => {
    const d: Delivery = {
      to: "npc_lin", speaker: "plr_self", utteranceId: "u1", mode: "addressed", target: "npc_ma",
      channels: ["content", "action", "notice"], content: "原话", action: "抬手", notice: "这句话是对 马骁 说的",
    };
    const line = formatDeliveryFor("npc_lin", present, d);
    const inside = line.match(/<player_input[^>]*>([\s\S]*?)<\/player_input>/)?.[1] ?? "";
    expect(inside).toBe("原话");
    expect(inside).not.toContain("提示");
    expect(line).toContain("动作：抬手");
    expect(line).toContain("提示：这句话是对 马骁 说的");
  });
});
