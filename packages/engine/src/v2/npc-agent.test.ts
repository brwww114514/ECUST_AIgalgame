import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MockLlm } from "../../../llm/src/mock.ts";
import { loadConversationPolicy, loadModes } from "./delivery.ts";
import { NpcAgent, buildNpcPrompt } from "./npc-agent.ts";
import { createInitialState } from "../projection.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const modes = await loadModes(`${ROOT}content/v2/utterance-modes.json`);
const policy = await loadConversationPolicy(`${ROOT}content/v2/conversation-policy.json`);

function state() {
  const s = createInitialState("room_1", { locId: "loc_library" });
  s.room.scene.presentIds = ["plr_self", "npc_lin", "npc_ma"];
  return s;
}

const base = {
  npcId: "npc_lin",
  npcName: "林月",
  state: state(),
  deliveries: [],
  sceneText: "",
  memoryText: "",
  streak: 0,
  playerPresent: true,
  hardCapReached: false,
  listening: false,
} as const;

describe("v2 NPC agent（每个 NPC 独立一次 LLM）", () => {
  it("一次调用出一个 speak 决定，输出被校验并规整", async () => {
    const llm = new MockLlm({
      responses: [
        JSON.stringify({
          kind: "speak",
          utterance: { id: "utt_a", mode: "broadcast", content: "我觉得这事不对劲", action: "皱眉" },
        }),
      ],
    });
    const r = await new NpcAgent({ llm, modes, policy }).decide({ ...base });
    expect(llm.calls).toBe(1);
    expect(r.decision.kind).toBe("speak");
    if (r.decision.kind === "speak") expect(r.decision.utterance.speaker).toBe("npc_lin");
  });

  it("非法说话（悄悄话没动作）降级为 silent，不产生世界变更", async () => {
    const llm = new MockLlm({
      responses: [JSON.stringify({ kind: "speak", utterance: { mode: "whisper", target: "npc_ma", content: "psst" } })],
    });
    const r = await new NpcAgent({ llm, modes, policy }).decide({ ...base });
    expect(r.decision.kind).toBe("silent");
  });

  it("think 输出保留 plan（行动计划）与 salience", async () => {
    const llm = new MockLlm({
      responses: [JSON.stringify({ kind: "think", mental: { thought: "她刚才回避了我的目光，大概在隐瞒什么", plan: "下回合试探她", salience: 4 } })],
    });
    const r = await new NpcAgent({ llm, modes, policy }).decide({ ...base });
    expect(r.decision.kind).toBe("think");
    if (r.decision.kind === "think") {
      expect(r.decision.mental.plan).toBe("下回合试探她");
      expect(r.decision.mental.salience).toBe(4);
    }
  });

  it("玩家插话 / 达上限：强制只 think 不 speak，即使模型想说话", async () => {
    const llm = new MockLlm({
      responses: [
        JSON.stringify({ kind: "speak", utterance: { mode: "broadcast", content: "我插一句" } }),
        JSON.stringify({ kind: "speak", utterance: { mode: "broadcast", content: "我再说一句" } }),
      ],
    });
    const agent = new NpcAgent({ llm, modes, policy });
    const listening = await agent.decide({ ...base, listening: true });
    const capped = await agent.decide({ ...base, hardCapReached: true, streak: 9 });
    expect(listening.decision.kind === "think" || listening.decision.kind === "silent").toBe(true);
    expect(capped.decision.kind === "think" || capped.decision.kind === "silent").toBe(true);
  });

  it("世界观：作者注进静态段、关键词条目按传入顺序成段", () => {
    const prompt = buildNpcPrompt(
      { ...base, world: { authorNote: "白描克制，不替不在场的人说话", entries: ["图书馆 22:00 闭馆", "宿舍 23:30 熄灯"] } },
      modes,
      policy,
    );
    expect(prompt).toContain("【作者注】白描克制");
    expect(prompt).toContain("【世界设定·关键词触发】");
    expect(prompt.indexOf("- 图书馆 22:00 闭馆")).toBeLessThan(prompt.indexOf("- 宿舍 23:30 熄灯"));
    // 作者注在动态段之前；世界设定在静态段末尾（前缀仍可被 KV 缓存）
    expect(prompt.indexOf("【作者注】")).toBeLessThan(prompt.indexOf("【你】"));
    expect(prompt.indexOf("【世界设定·关键词触发】")).toBeLessThan(prompt.indexOf("【你】"));
    // 不传 world 时不出现这两段
    const plain = buildNpcPrompt({ ...base }, modes, policy);
    expect(plain).not.toContain("【作者注】");
    expect(plain).not.toContain("【世界设定·关键词触发】");
  });

  it("剧情：独立动态段、不与世界设定混在一起；deps.story 按 NPC 取视图", async () => {
    const story = {
      premise: [{ text: "副本被撕" }],
      profile: "你的立场",
      known: [{ text: "你知道 A", source: "档案" }],
      suspects: [{ text: "你怀疑 B" }],
      unknown: [{ text: "你不知道 C" }],
      withheld: [{ text: "不能主动说 D" }],
      witnessed: [{ text: "见证 E" }],
    };
    const prompt = buildNpcPrompt(
      { ...base, world: { authorNote: "作者注", entries: ["世界条目"] }, story },
      modes,
      policy,
    );
    for (const title of ["基础", "你的人物背景", "你知道的", "你只怀疑的", "你不知道的", "你知道但不能主动说"]) {
      expect(prompt).toContain(`【剧情·${title}】`);
    }
    expect(prompt).toContain("被问到时也不要确认或转述");
    expect(prompt.indexOf("【剧情·基础】")).toBeGreaterThan(prompt.indexOf("- 世界条目"));
    expect(prompt.indexOf("只输出 JSON")).toBeLessThan(prompt.indexOf("【剧情·基础】"));
    const worldBlock = prompt.slice(prompt.indexOf("【世界设定·关键词触发】"), prompt.indexOf("【剧情·基础】"));
    expect(worldBlock).not.toContain("副本被撕");
    expect(buildNpcPrompt({ ...base }, modes, policy)).not.toContain("【剧情·基础】");
    const withoutWithheld = buildNpcPrompt({ ...base, story: { ...story, withheld: [] } }, modes, policy);
    expect(withoutWithheld).not.toContain("【剧情·你知道但不能主动说】");
    expect(withoutWithheld).not.toContain("被问到时也不要确认或转述");

    const llm = new MockLlm({ responses: [JSON.stringify({ kind: "silent", reason: "先观察" })] });
    let captured = "";
    const agent = new NpcAgent({
      llm,
      modes,
      policy,
      story: (_state, npcId, contextText) => {
        expect(npcId).toBe("npc_lin");
        expect(contextText).toContain("图书馆");
        return story;
      },
      buildPrompt: (args) => {
        captured = buildNpcPrompt(args, modes, policy);
        return captured;
      },
    });
    await agent.decide({ ...base, loc: { locName: "图书馆" } });
    expect(captured).toContain("【剧情·基础】");
  });

  it("memorySuppress 只删旧 seed 整行，独立记忆仍保留", () => {
    const story = {
      premise: [{ text: "副本被撕" }],
      known: [{ text: "你知道 A" }],
      suspects: [], unknown: [], withheld: [], witnessed: [],
      memorySuppress: ["地点在图书馆"],
    };
    const prompt = buildNpcPrompt({
      ...base,
      story,
      memoryText: "- [第1天] 你是林静，今晚是十月二十八日 20:10 左右，地点在图书馆。\n- [第2天] 你收过一本旧书。",
    }, modes, policy);
    expect(prompt).not.toContain("地点在图书馆");
    expect(prompt).toContain("你收过一本旧书");
  });

  it("非 JSON 输出降级 silent；提示词静态协议在动态段之前", async () => {
    const llm = new MockLlm({ responses: ["不是 JSON"] });
    const r = await new NpcAgent({ llm, modes, policy }).decide({ ...base });
    expect(r.decision.kind).toBe("silent");
    const prompt = buildNpcPrompt({ ...base, memoryText: "私人记忆" }, modes, policy);
    expect(prompt.indexOf("只输出 JSON")).toBeLessThan(prompt.indexOf("【这一轮】"));
    expect(prompt).toContain("私人记忆");
    expect(prompt).toContain("玩家在场");
  });
});
