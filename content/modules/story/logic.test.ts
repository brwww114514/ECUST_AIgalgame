import { describe, expect, it } from "vitest";
import {
  appendId,
  computeF,
  evalPredicate,
  hasId,
  parseList,
  pickEnding,
  type CounterDef,
  type Ending,
  type MarkDef,
  type MetaFile,
  type StoryView,
} from "./logic.ts";

const META: MetaFile = { fCap: 2.7, maxFPerAct1: 0.35, escalation: 0.15, absentTax: 1.2, maxMarksPerAct: 3 };

const MARKS: MarkDef[] = [
  { id: "m1", w: 0.15, label: "登记本", actExempt: 1 },
  { id: "m2", w: 0.35, label: "告诉了周明远" },
  { id: "m3", w: 0.35, label: "缺席侧门" },
  { id: "m4", w: 0.25, label: "替还网贷" },
];

const COUNTERS: CounterDef[] = [
  { id: "c1", negates: "m2", w: 0.35, requires: [] },
  { id: "c3", negates: "m3", w: 0.35, requires: [] },
];

function view(patch: Partial<StoryView> = {}): StoryView {
  const base: StoryView = {
    arc: "arc_blank_page",
    step: "b1",
    marks: "",
    fate: 0,
    momentum: 0,
    counters: "",
    locId: "loc_library",
    phase: "noon",
    day: 1,
    attr: () => undefined,
  };
  return { ...base, ...patch };
}

describe("主线逻辑：命痕表", () => {
  it("只追加、去重、保持发生顺序", () => {
    expect(appendId("", "m1")).toBe("m1");
    expect(appendId("m1", "m1")).toBe("m1");
    expect(appendId("m1", "m3")).toBe("m1,m3");
    expect(hasId("m1,m3", "m3")).toBe(true);
    expect(parseList(" a , ,b ")).toEqual(["a", "b"]);
  });
});

describe("主线逻辑：谓词求值（fail-closed）", () => {
  it("地点与时段", () => {
    expect(evalPredicate({ at: "loc_library" }, view())).toBe(true);
    expect(evalPredicate({ at: "loc_canteen" }, view())).toBe(false);
    expect(evalPredicate({ phase: "night" }, view())).toBe(false);
    expect(evalPredicate({ all: [{ at: "loc_library" }, { phase: "noon" }] }, view())).toBe(true);
    expect(evalPredicate({ any: [{ at: "loc_canteen" }, { phase: "noon" }] }, view())).toBe(true);
    expect(evalPredicate({ not: { at: "loc_canteen" } }, view())).toBe(true);
  });

  it("属性门槛：查不到就是 false，不做任何猜测", () => {
    const withTrust = view({ attr: (who, key) => (who === "npc_lin" && key === "trust" ? 60 : undefined) });
    expect(evalPredicate({ attr: { who: "npc_lin", key: "trust", gte: 60 } }, withTrust)).toBe(true);
    expect(evalPredicate({ attr: { who: "npc_lin", key: "trust", gte: 61 } }, withTrust)).toBe(false);
    expect(evalPredicate({ attr: { who: "npc_bai", key: "trust", gte: 1 } }, withTrust)).toBe(false);
  });

  it("命痕计数门槛", () => {
    expect(evalPredicate({ marks: { gte: 2 } }, view({ marks: "m1,m2" }))).toBe(true);
    expect(evalPredicate({ marks: { gte: 3 } }, view({ marks: "m1,m2" }))).toBe(false);
  });

  it("不认识的写法按 false 处理（宁可卡住也不乱走）", () => {
    expect(evalPredicate({} as never, view())).toBe(false);
    expect(evalPredicate(undefined, view())).toBe(false);
  });
});

describe("主线逻辑：命运值 F", () => {
  it("空命痕为 0", () => {
    expect(computeF([], MARKS, COUNTERS, META, { act: 1 })).toBe(0);
  });

  it("早锁那枚痕在第一幕不计入 F（actExempt）", () => {
    expect(computeF(["m1"], MARKS, COUNTERS, META, { act: 1 })).toBe(0);
    expect(computeF(["m1"], MARKS, COUNTERS, META, { act: 2 })).toBeGreaterThan(0);
  });

  it("痕越多越大，且被归一化到 [0,1]", () => {
    const one = computeF(["m2"], MARKS, COUNTERS, META, { act: 2 });
    const two = computeF(["m2", "m3"], MARKS, COUNTERS, META, { act: 2 });
    const all = computeF(["m1", "m2", "m3", "m4"], MARKS, COUNTERS, META, { act: 3 });
    expect(two).toBeGreaterThan(one);
    expect(all).toBeGreaterThan(two);
    expect(all).toBeLessThanOrEqual(1);
  });

  it("缺席税放大（absentTax）", () => {
    const normal = computeF(["m3"], MARKS, COUNTERS, META, { act: 3 });
    const absent = computeF(["m3"], MARKS, COUNTERS, META, { act: 3, absent: ["m3"] });
    expect(absent).toBeGreaterThan(normal);
  });

  it("逆命按 w 抵扣，且同一道痕只抵一次", () => {
    const before = computeF(["m2", "m3"], MARKS, COUNTERS, META, { act: 3 });
    const after = computeF(["m2", "m3"], MARKS, COUNTERS, META, { act: 3, negated: ["c1"] });
    expect(after).toBeLessThan(before);
    const twice = computeF(["m2", "m3"], MARKS, COUNTERS, META, { act: 3, negated: ["c1", "c1"] });
    expect(twice).toBe(after);
  });
});

describe("主线逻辑：结局判定", () => {
  const endings: Ending[] = [
    { id: "d", title: "改制", when: { all: [{ marks: { gte: 4 } }] }, text: "" },
    { id: "b", title: "私了", when: { marks: { gte: 2 } }, text: "" },
    { id: "f", title: "保底", when: { all: [] }, text: "" },
  ];

  it("按顺序取第一个命中的", () => {
    expect(pickEnding(endings, view({ marks: "m1,m2,m3,m4" }))?.id).toBe("d");
    expect(pickEnding(endings, view({ marks: "m1,m2" }))?.id).toBe("b");
  });

  it("什么都没做也一定有结局（保底）", () => {
    expect(pickEnding(endings, view({ marks: "" }))?.id).toBe("f");
  });
});
