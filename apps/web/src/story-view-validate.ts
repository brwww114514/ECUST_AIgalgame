/**
 * 调查视图的运行时结构校验。
 *
 * 服务端返回的 Investigation 会直接给 ChatPanel 渲染（current.props.filter 等），
 * 因此不能只检查“有 investigation 字段”。这里把渲染必需的结构收在边界，
 * GET、verify、inspect、ending 共用；v1 的 current 仍允许 null。
 */
import type { Investigation } from "./story-api.ts";

const ENDING_IDS = new Set(["police", "principal", "broker", "keep"]);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function props(value: unknown): boolean {
  return Array.isArray(value) && value.every((entry) => {
    const prop = record(entry);
    if (!prop) return false;
    return typeof prop.id === "string"
      && typeof prop.name === "string"
      && typeof prop.action === "string"
      && typeof prop.x === "number"
      && typeof prop.y === "number"
      && typeof prop.locId === "string";
  });
}

function evidence(value: unknown): boolean {
  return Array.isArray(value) && value.every((entry) => {
    const item = record(entry);
    if (!item) return false;
    return typeof item.id === "string"
      && typeof item.name === "string"
      && typeof item.text === "string"
      && typeof item.source === "string"
      && strings(item.showTo);
  });
}

function verify(value: unknown): boolean {
  if (value === null) return true;
  const item = record(value);
  if (!item || typeof item.ready !== "boolean" || !Array.isArray(item.missing)) return false;
  if (!item.missing.every((entry) => {
    const missing = record(entry);
    if (!missing) return false;
    return typeof missing.id === "string" && typeof missing.name === "string";
  })) return false;
  if (item.target !== undefined && typeof item.target !== "string") return false;
  if (item.atLocation !== undefined && typeof item.atLocation !== "boolean") return false;
  if (item.targetPresent !== undefined && typeof item.targetPresent !== "boolean") return false;
  return true;
}

function current(value: unknown): boolean {
  if (value === null) return true;
  const item = record(value);
  if (!item) return false;
  return typeof item.title === "string"
    && typeof item.detail === "string"
    && typeof item.location === "string"
    && typeof item.locId === "string"
    && typeof item.clue === "string"
    && (item.target === undefined || typeof item.target === "string")
    && props(item.props);
}

export function validateInvestigation(value: unknown): value is Investigation {
  const item = record(value);
  if (!item) return false;
  if (typeof item.step !== "string") return false;
  if (typeof item.completed !== "number" || typeof item.total !== "number") return false;
  const briefing = record(item.briefing);
  if (!briefing
    || typeof briefing.identity !== "string"
    || typeof briefing.situation !== "string"
    || typeof briefing.objective !== "string") return false;
  if (!current(item.current)) return false;
  if (!evidence(item.evidence)) return false;
  if (!verify(item.verify)) return false;
  if (!Array.isArray(item.endings) || !item.endings.every((entry) => {
    const ending = record(entry);
    if (!ending) return false;
    return typeof ending.id === "string"
      && ENDING_IDS.has(ending.id)
      && typeof ending.label === "string"
      && typeof ending.confirm === "string";
  })) return false;
  return strings(item.journal);
}

export interface StoryPayload {
  investigation: Investigation;
  facts: string[];
}

/** verify/inspect/ending 的最小成功载荷；额外字段由调用方按入口处理。 */
export function validateStoryPayload(value: unknown): value is StoryPayload {
  const item = record(value);
  if (!item) return false;
  return validateInvestigation(item.investigation) && strings(item.facts);
}
