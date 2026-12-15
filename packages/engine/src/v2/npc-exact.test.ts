/**
 * G4-C3-R1：正式证词唯一逐字模式只由真实 permitGate + 内部 typed exact 开启；
 * 普通/旁听/非公开/多义/坏 exact 一律保持自然规则与完整回退。
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Delivery, Entity } from "../../../shared/src/index.ts";
import { createInitialState } from "../projection.ts";
import { loadConversationPolicy, loadModes } from "./delivery.ts";
import { buildNpcMessages } from "./npc-messages.ts";
import { storyPromptLines, type NpcPromptArgs, type NpcStoryView } from "./npc-view.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const modes = await loadModes(`${ROOT}content/v2/utterance-modes.json`);
const policy = await loadConversationPolicy(`${ROOT}content/v2/conversation-policy.json`);

const PLR = "plr_self";
const LIN = "npc_lin";
const MA = "npc_ma";
const EXACT = "我借你的卡进了侧门，只是去拿一本复本；正本还在架上。我 17:50 已经回宿舍，室友能证明。";

const actor = (id: string, kind: "plr" | "npc", name: string): Entity =>
  ({ id, kind, name, attrs: {}, tags: [], origin: "seed", canon: true, status: "active", createdAt: 0, updatedAt: 0 });

function state() {
  const s = createInitialState("room_1", { locId: "loc_library" });
  s.room.scene.presentIds = [PLR, LIN, MA];
  s.entities[PLR] = actor(PLR, "plr", "你");
  s.entities[LIN] = actor(LIN, "npc", "林月");
  s.entities[MA] = actor(MA, "npc", "马骁");
  return s;
}

const present = [
  { id: PLR, name: "你", kind: "plr" as const },
  { id: LIN, name: "林月", kind: "npc" as const },
  { id: MA, name: "马骁", kind: "npc" as const },
];

const baseArgs = {
  npcId: LIN, npcName: "林月", state: state(), deliveries: [] as Delivery[], sceneText: "", memoryText: "",
  streak: 0, playerPresent: true, hardCapReached: false, listening: false, present, turnKey: 7,
};

const direct = (content = "你进侧门做什么？", mode = "addressed"): Delivery =>
  ({ to: LIN, speaker: PLR, utteranceId: "u1", mode, target: LIN, channels: ["content"], content });

const line = (text: string, source: string) => ({ text, source });
const required = [line(EXACT, "本人陈述")];
const allowed = [line("可说事实", "本人")];

function storyWithCandidate(candidate: NpcStoryView): NpcStoryView {
  return {
    premise: [line("基础事实", "公开信息")],
    known: [line("本人知道", "本人")],
    suspects: [],
    unknown: [],
    withheld: [line("要回避", "本人")],
    witnessed: [],
    permitCandidate: candidate,
  };
}

function candidateWith(permit: NpcStoryView["permit"]): NpcStoryView {
  return {
    premise: [line("基础事实", "公开信息")],
    known: [line("本人知道", "本人")],
    suspects: [],
    unknown: [],
    withheld: [],
    witnessed: [],
    permit,
  };
}

const strictCandidate = candidateWith({
  required, allowed, exact: { content: EXACT },
});

function systems(args: Partial<NpcPromptArgs>): { fixed: string; trusted: string; all: string } {
  const messages = buildNpcMessages({ ...baseArgs, ...args }, modes, policy);
  const fixed = messages[0]!.content;
  const trusted = messages[1]!.content;
  return { fixed, trusted, all: `${fixed}\n${trusted}` };
}

describe("G4-C3-R1 严格逐字模式（引擎通用门禁）", () => {
  it("storyPromptLines 的严格许可段保留原文、省略可说列表与自然改述", () => {
    const strict = storyPromptLines(strictCandidate, { exact: EXACT }).join("\n");
    expect(strict).toContain("【剧情·本轮许可（脚本真源）】");
    expect(strict).toContain("正式证词逐字模式");
    expect(strict).toContain(EXACT);
    expect(strict).not.toContain("可以自然改述");
    expect(strict).not.toContain("可说（有据可查）");
    expect(strict).not.toContain("可说事实");

    const natural = storyPromptLines(strictCandidate).join("\n");
    expect(natural).toContain("其余仍可自然改述");
    expect(natural).toContain("可说（有据可查）");
    expect(natural).not.toContain("正式证词逐字模式");
  });

  it("真实直问通过门禁且 exact 命中：替换冲突的通用创作/输出指令，示例是合法最简 JSON", () => {
    const { fixed, trusted, all } = systems({
      deliveries: [direct()],
      story: storyWithCandidate(strictCandidate),
    });
    const example = JSON.stringify({ kind: "speak", utterance: { content: EXACT } });
    expect(fixed).toContain(`协议版本：${"2026-12-14.1"}`);
    expect(fixed).toContain("正式证词逐字模式");
    expect(fixed).toContain(example);
    expect(fixed).not.toContain("动作写在 utterance.action");
    expect(fixed).not.toContain("可以自然改述");
    expect(fixed).not.toContain("按本轮情况选一个对象");
    expect(fixed).not.toContain("字数：content≤");
    expect(trusted).toContain("正式证词逐字模式");
    expect(trusted).toContain(EXACT);
    expect(trusted).not.toContain("可说事实");
    expect(trusted).not.toContain("可以自然改述");
    expect(trusted).toContain("默认 addressed");
    // 示例能被协议解析为唯一最简 speak，且不携带多余动作/模式字段。
    const parsed = JSON.parse(example) as { kind: string; utterance: Record<string, unknown> };
    expect(parsed).toEqual({ kind: "speak", utterance: { content: EXACT } });
  });

  it("旁听/非公开/非直问/不可发言：整体回退，不出现专属严格模板或示例", () => {
    const bystander: Delivery = {
      to: LIN, speaker: MA, utteranceId: "u2", mode: "addressed", target: MA,
      channels: ["content", "notice"], content: "你们在聊什么？", notice: "这句话是对 你 说的",
    };
    const cases: Array<Partial<NpcPromptArgs>> = [
      { deliveries: [bystander], story: storyWithCandidate(strictCandidate) },
      { deliveries: [direct("只给你", "whisper")], story: storyWithCandidate(strictCandidate) },
      { deliveries: [direct("只给你", "dm")], story: storyWithCandidate(strictCandidate) },
      { deliveries: [direct()], listening: true, story: storyWithCandidate(strictCandidate) },
      { deliveries: [direct()], hardCapReached: true, story: storyWithCandidate(strictCandidate) },
      { deliveries: [direct()], playerPresent: false, story: storyWithCandidate(strictCandidate) },
    ];
    for (const args of cases) {
      const { all } = systems(args);
      expect(all).not.toContain("正式证词逐字模式");
      expect(all).not.toContain(JSON.stringify({ kind: "speak", utterance: { content: EXACT } }));
      expect(all).not.toContain("【剧情·本轮许可（脚本真源）】");
    }
  });

  it("多义直问（两个说话人同时点本人）回退", () => {
    const second = { ...direct(), speaker: MA, utteranceId: "u3" };
    const { all } = systems({
      deliveries: [direct(), second],
      story: storyWithCandidate(strictCandidate),
    });
    expect(all).not.toContain("正式证词逐字模式");
    expect(all).not.toContain("【剧情·本轮许可（脚本真源）】");
  });

  it("候选 exact 缺失、空、与唯一必说不一致或必说非唯一：仍可选择候选但严格模式关闭", () => {
    const badPermits: Array<NpcStoryView["permit"]> = [
      { required, allowed },
      { required, allowed, exact: { content: "  " } },
      { required, allowed, exact: { content: "改写后的证词" } },
      {
        required: [...required, line("第二条必说", "本人陈述")],
        allowed,
        exact: { content: EXACT },
      },
    ];
    for (const permit of badPermits) {
      const { trusted } = systems({
        deliveries: [direct()],
        story: storyWithCandidate(candidateWith(permit)),
      });
      // 候选仍被门禁接受，但严格指令 fail closed 回自然规则与许可原文。
      expect(trusted).toContain("其余仍可自然改述");
      expect(trusted).not.toContain("正式证词逐字模式");
      expect(trusted).not.toContain(JSON.stringify({ kind: "speak", utterance: { content: EXACT } }));
    }
  });
});
