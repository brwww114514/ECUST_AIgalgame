/**
 * 检查《闭架》试玩必需内容资源能否真实加载：
 * - 仓库内《闭架》剧本/任务/档案/案件/知识数据（静态 import 校验，与 bootstrap 一致）
 * - 内容目录里的闭架开局场景
 * - V2 对话所需的模式、会话策略、gossip 策略（bootstrap 启动时无条件加载）
 *
 * 失败信息只给组件与修法，不输出原始异常/绝对路径/内容原文。
 */
import path from "node:path";
import { loadScenarios } from "../apps/server/src/scenarios.ts";
import { loadConversationPolicy, loadModes } from "../packages/engine/src/v2/delivery.ts";
import { loadGossipPolicy } from "../packages/engine/src/v2/gossip.ts";
import type { Finding } from "./check-playtest-types.ts";

export interface ResourceCheckResult {
  closedStacksOk: boolean;
  scenarioOk: boolean;
  v2Ok: boolean;
  ok: boolean;
  errors: Finding[];
}

async function withoutConsoleWarn<T>(task: () => Promise<T> | T): Promise<T> {
  const original = console.warn;
  console.warn = () => {};
  try {
    return await task();
  } finally {
    console.warn = original;
  }
}

export async function checkClosedStacksResources(contentDir: string): Promise<ResourceCheckResult> {
  const errors: Finding[] = [];
  let closedStacksOk = false;
  let scenarioId: string | undefined;
  try {
    const data = await import("../content/story/closed-stacks/closed-stacks-data.ts");
    await import("../content/story/closed-stacks/closed-stacks-knowledge.ts");
    scenarioId = data.closedStacks?.scenarioId;
    if (typeof scenarioId !== "string" || scenarioId === "") throw new Error("missing scenarioId");
    closedStacksOk = true;
  } catch {
    errors.push({
      level: "error",
      component: "resources",
      text: "《闭架》剧本/任务/档案/案件/知识数据校验失败 → 修正《闭架》内容数据，使其通过现有数据校验与引用一致性检查",
    });
  }

  let scenarioOk = false;
  if (scenarioId) {
    try {
      const catalog = await withoutConsoleWarn(() => loadScenarios(path.join(contentDir, "scenarios")));
      scenarioOk = catalog.openings.some((opening) => opening.id === scenarioId);
    } catch {
      scenarioOk = false;
    }
    if (!scenarioOk) {
      errors.push({
        level: "error",
        component: "resources",
        text: "《闭架》开局场景未加载 → 检查 GALGAME_CONTENT_DIR 指向的内容目录是否包含完整的《闭架》场景数据",
      });
    }
  }

  let v2Ok = false;
  try {
    await loadModes(path.join(contentDir, "v2", "utterance-modes.json"));
    await loadConversationPolicy(path.join(contentDir, "v2", "conversation-policy.json"));
    await loadGossipPolicy(path.join(contentDir, "v2", "gossip-policy.json"));
    v2Ok = true;
  } catch {
    errors.push({
      level: "error",
      component: "resources",
      text: "V2 对话配置加载失败（对话模式/会话策略/gossip 策略）→ 检查 GALGAME_CONTENT_DIR 指向的内容目录是否完整",
    });
  }

  return {
    closedStacksOk,
    scenarioOk,
    v2Ok,
    ok: closedStacksOk && scenarioOk && v2Ok,
    errors,
  };
}
