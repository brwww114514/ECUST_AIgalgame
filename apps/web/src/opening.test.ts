import { describe, expect, it } from "vitest";
import { markOpeningSeen, OPENING_ID, OPENING_SHOTS, resetOpening, shouldPlayOpening } from "./opening.ts";

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

describe("开场 OP", () => {
  it("分镜是非空的，最后一镜是标题", () => {
    expect(OPENING_SHOTS.length).toBeGreaterThanOrEqual(6);
    expect(OPENING_SHOTS[OPENING_SHOTS.length - 1]?.text).toContain("空白页");
  });

  it("没播过 → 要播；播过 → 不再播；reset 后 → 又播", () => {
    const s = fakeStorage();
    expect(shouldPlayOpening(s)).toBe(true);
    markOpeningSeen(s);
    expect(shouldPlayOpening(s)).toBe(false);
    resetOpening(s);
    expect(shouldPlayOpening(s)).toBe(true);
  });

  it("存储坏了也不影响进游戏（退化为每次都播）", () => {
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(shouldPlayOpening(broken)).toBe(true);
    expect(() => markOpeningSeen(broken)).not.toThrow();
  });
});
