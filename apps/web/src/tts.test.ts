import { describe, expect, it } from "vitest";
import { NEUTRAL, parseSpeaker, profileFor, stripSpeaker } from "./tts.ts";

describe("NPC 朗读：说话人解析", () => {
  it("从「名字：台词」里取出说话人", () => {
    expect(parseSpeaker("林静：过刊室在里头，登记了才能进。")).toBe("林静");
    expect(parseSpeaker("周明远: 同学，换届的事还在走流程。")).toBe("周明远");
  });

  it("没有「名字：」前缀时返回 null（旁白/叙述不算 NPC 台词）", () => {
    expect(parseSpeaker("走廊里贴满换届海报。")).toBeNull();
    expect(parseSpeaker("")).toBeNull();
  });

  it("剥掉前缀后只剩台词本体，朗读不会把名字念出来", () => {
    expect(stripSpeaker("林静：过刊室在里头")).toBe("过刊室在里头");
    expect(stripSpeaker("没有前缀的一句")).toBe("没有前缀的一句");
  });
});

describe("NPC 朗读：声线映射", () => {
  it("未知说话人给中性参数", () => {
    expect(profileFor(null)).toEqual(NEUTRAL);
    expect(profileFor("路人甲")).toEqual(NEUTRAL);
  });

  it("按人设区分：说话慢的比说话快的 rate 小，音调高的比音调低的 pitch 大", () => {
    const slow = profileFor("严守一"); // 规矩、压人
    const fast = profileFor("白晓通"); // 嘴快
    expect(slow.rate).toBeLessThan(fast.rate);
    expect(slow.pitch).toBeLessThan(fast.pitch);
  });

  it("七位主要 NPC 各有独立声线，且音色槽位不重复", () => {
    const names = ["周明远", "林静", "马骁", "严守一", "金满堂", "白晓通", "卢铁"];
    const profiles = names.map((n) => profileFor(n));
    for (const p of profiles) expect(p).not.toEqual(NEUTRAL);
    const slots = new Set(profiles.map((p) => p.slot));
    expect(slots.size).toBe(names.length);
  });
});
