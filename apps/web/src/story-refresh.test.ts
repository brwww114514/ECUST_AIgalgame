import { describe, expect, it } from "vitest";
import { StoryCommitRefreshGate, storyCommitRefreshKey } from "./story-refresh.ts";
import { OperationOwnership, ViewSequence } from "./story-verify.ts";

describe("conversation.committed 后的手记刷新信号", () => {
  const signal = { roomId: "r1", actorId: "a1", nonce: 1 };

  it("只接受同房间同角色的提交信号；旧房间/旧角色/空信号返回 null", () => {
    expect(storyCommitRefreshKey(signal, "r1", "a1")).toBe("r1\u0000a1\u00001");
    expect(storyCommitRefreshKey(signal, "r2", "a1")).toBeNull();
    expect(storyCommitRefreshKey(signal, "r1", "a2")).toBeNull();
    expect(storyCommitRefreshKey(null, "r1", "a1")).toBeNull();
  });

  it("同一次提交只触发一次；重放有新 nonce 仍会刷新；停用调查房不刷新", () => {
    const gate = new StoryCommitRefreshGate();
    expect(gate.accept(signal, "r1", "a1", true)).toBe(true);
    expect(gate.accept(signal, "r1", "a1", true)).toBe(false);
    expect(gate.accept({ ...signal, nonce: 2 }, "r1", "a1", true)).toBe(true);
    expect(gate.accept({ ...signal, nonce: 3 }, "r1", "a1", false)).toBe(false);
    expect(gate.accept({ ...signal, nonce: 3 }, "r1", "a1", true)).toBe(true);
    expect(gate.accept({ ...signal, nonce: 4 }, "r2", "a1", true)).toBe(false);
    expect(gate.accept({ ...signal, nonce: 4 }, "r1", "a2", true)).toBe(false);
  });

  it("切房/切角色后可重新建立刷新闸门", () => {
    const gate = new StoryCommitRefreshGate();
    expect(gate.accept(signal, "r1", "a1", true)).toBe(true);
    gate.reset();
    expect(gate.accept(signal, "r1", "a1", true)).toBe(true);
  });
});

describe("刷新与核对/检查写入的顺序保护（界面共用 ViewSequence/OperationOwnership）", () => {
  it("先发的 GET 在核对/检查写入后失效，不能被旧响应覆盖新状态", () => {
    const seq = new ViewSequence();
    const refreshToken = seq.next();
    // 核对或检查开始即失效更早的 GET；写成功 applyWrite 还会再失效一次。
    const op = new OperationOwnership();
    expect(op.begin()).not.toBeNull();
    seq.invalidate();
    expect(seq.isCurrent(refreshToken)).toBe(false);
  });

  it("写入成功后新发的 GET 才能落地；并发第二次操作被所有权挡住", () => {
    const seq = new ViewSequence();
    const op = new OperationOwnership();
    const token = op.begin();
    expect(token).not.toBeNull();
    expect(op.begin()).toBeNull();
    seq.invalidate();
    op.end(token!);
    const afterWrite = seq.next();
    expect(seq.isCurrent(afterWrite)).toBe(true);
  });
});
