import { describe, expect, it } from "vitest";
import { bubbleFor, splitSpeaker } from "./bubbles.ts";

describe("splitSpeaker：只拆「名字：」前缀，不削语义", () => {
  it("全角/半角冒号都拆出说话人", () => {
    expect(splitSpeaker("林静：你好")).toEqual({ speaker: "林静", body: "你好" });
    expect(splitSpeaker("林静: 你好")).toEqual({ speaker: "林静", body: "你好" });
  });

  it("名字后没有分隔符时原样返回", () => {
    expect(splitSpeaker("林雨来了，你们先坐")).toEqual({ speaker: null, body: "林雨来了，你们先坐" });
  });

  it("只有名字和冒号、没有正文时不算说话人标签", () => {
    expect(splitSpeaker("林静：")).toEqual({ speaker: null, body: "林静：" });
  });

  it("只拆第一个冒号，正文里的冒号保留", () => {
    expect(splitSpeaker("林静：提示：别迟到")).toEqual({ speaker: "林静", body: "提示：别迟到" });
  });
});

describe("bubbleFor：按 LineKind 决定方向与轻重", () => {
  it("玩家发言靠右、台词样式", () => {
    const b = bubbleFor({ kind: "player", text: "我去图书馆" });
    expect(b).toMatchObject({ side: "right", tone: "speech", body: "我去图书馆" });
  });

  it("NPC 台词靠左并带说话人名，正文不含重复前缀", () => {
    const b = bubbleFor({ kind: "npc", text: "林静：你是哪个班的？" });
    expect(b.side).toBe("left");
    expect(b.speaker).toBe("林静");
    expect(b.body).toBe("你是哪个班的？");
  });

  it("没有「名字：」前缀的 NPC 行仍靠左，只是不显示人名", () => {
    const b = bubbleFor({ kind: "npc", text: "林雨来了" });
    expect(b.side).toBe("left");
    expect(b.speaker).toBeNull();
    expect(b.body).toBe("林雨来了");
  });

  it("旁白/动作/系统/事实各有自己的轻重，且一律靠左", () => {
    const kinds = ["narrative", "action", "system", "fact"] as const;
    for (const kind of kinds) {
      const b = bubbleFor({ kind, text: "一句话" });
      expect(b.side).toBe("left");
      expect(b.speaker).toBeNull();
      expect(b.body).toBe("一句话");
    }
    expect(bubbleFor({ kind: "narrative", text: "x" }).tone).toBe("narrative");
    expect(bubbleFor({ kind: "action", text: "x" }).tone).toBe("action");
    expect(bubbleFor({ kind: "system", text: "x" }).tone).toBe("system");
    expect(bubbleFor({ kind: "fact", text: "x" }).tone).toBe("fact");
  });
});
