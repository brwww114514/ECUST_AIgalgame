import { useEffect, useRef, useState } from "react";
import {
  endStory, fetchStoryView, inspectStory, newStoryTurnId, verifyStory,
  type EndingChoice, type Investigation, type StorySubmit,
} from "./story-api.ts";
import { validateInvestigation } from "./story-view-validate.ts";
import {
  OperationOwnership, ViewSequence, clearDraftAfter, nextVerifyRequest, submitVerify, verifyFeedbackText,
  type VerifyAttempt, type VerifyDraft, type VerifyOutcome, type VerifyRequest, type VerifyResult,
} from "./story-verify.ts";

export interface VerifyUiState {
  phase: "submitting" | "unconfirmed" | "confirmed" | "failed";
  step: string;
  message: string;
  result?: VerifyResult;
  replay: boolean;
  retryable: boolean;
}

export interface VerifyRun {
  ok: boolean;
  clearDraft: boolean;
  request?: VerifyRequest;
  result?: VerifyResult;
  accepted?: boolean;
  completedStep?: string;
}

export function useInvestigation(roomId: string, actorId: string, enabled: boolean) {
  const connection = useRef<AbortController | null>(null);
  const ops = useRef(new OperationOwnership());
  const generation = useRef(0);
  const viewSeq = useRef(new ViewSequence());
  const attempt = useRef<VerifyAttempt | null>(null);
  const stepRef = useRef<string | undefined>(undefined);
  const [view, setView] = useState<Investigation>();
  const [facts, setFacts] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [lastVerify, setLastVerify] = useState<VerifyUiState | null>(null);

  stepRef.current = view?.step;

  function refresh(signal: AbortSignal, onError?: (error: unknown) => void) {
    const gen = generation.current;
    const token = viewSeq.current.next();
    return fetchStoryView(roomId, signal).then((result) => {
      if (signal.aborted || gen !== generation.current) return;
      // GET 只在自己仍是“最新开始”的读取时落地；晚提交的成功会再 bump 一次，
      // 提前发出的刷新不能把刚确认的进度覆盖回旧视图。
      if (viewSeq.current.isCurrent(token)) setView(result.investigation);
    }).catch((error: unknown) => {
      // 过期 GET 的错误也不能覆盖后来操作的状态。
      if (!signal.aborted && gen === generation.current && viewSeq.current.isCurrent(token)) {
        onError?.(error);
      }
      throw error;
    });
  }

  function applyWrite(investigation: Investigation, nextFacts: string[], signal: AbortSignal, gen: number): boolean {
    if (signal.aborted || gen !== generation.current) return false;
    // 写成功比任何在途读取都新；bump 让更早发出的 GET 失效，同时允许之后发出的 GET 覆盖。
    viewSeq.current.invalidate();
    setView(investigation);
    setFacts(nextFacts);
    setError("");
    return true;
  }

  useEffect(() => {
    generation.current += 1;
    viewSeq.current.invalidate();
    attempt.current = null;
    setLastVerify(null);
    setView(undefined);
    setFacts([]);
    setError("");
    setPending(false);
    ops.current.reset();
    if (!roomId || !actorId || !enabled) return;
    const controller = new AbortController();
    connection.current = controller;
    void refresh(controller.signal, () => setError("调查进度暂时无法读取。")).catch(() => {});
    return () => {
      generation.current += 1;
      viewSeq.current.invalidate();
      controller.abort();
      connection.current = null;
    };
  }, [roomId, actorId, enabled]);

  // 外部换步后不能把上一段的未确认尝试带进新步骤；结果文案按 step 比对后不再展示。
  useEffect(() => {
    if (attempt.current && attempt.current.request.step !== view?.step) attempt.current = null;
    if (lastVerify && lastVerify.step !== view?.step) setLastVerify(null);
  }, [view?.step]);

  async function run(action: (signal: AbortSignal, step: string) => Promise<{
    investigation: Investigation; facts: string[]; accepted?: boolean;
    ending?: { id: string; label: string; reply: string };
  }>): Promise<boolean> {
    const signal = connection.current?.signal;
    if (!signal || !view?.current) return false;
    const op = ops.current.begin();
    if (op === null) return false;
    const gen = generation.current;
    viewSeq.current.invalidate();
    setPending(true);
    setError("");
    try {
      const result = await action(signal, view.step);
      if (!validateInvestigation(result.investigation)) throw new Error("调查返回结构不完整。");
      const nextFacts = Array.isArray(result.facts) && result.facts.every((fact) => typeof fact === "string") ? result.facts : [];
      if (!applyWrite(result.investigation, nextFacts, signal, gen)) return false;
      return true;
    } catch (e) {
      if (!signal.aborted && gen === generation.current && ops.current.owns(op)) {
        setError(e instanceof Error ? e.message : "调查暂时无法提交。");
        await refresh(signal).catch(() => {});
      }
      return false;
    } finally {
      // 同代本人无条件释放；旧操作（已被新代/新锁取代）绝不碰新锁。
      if (gen === generation.current && ops.current.owns(op)) {
        ops.current.end(op);
        setPending(false);
      }
    }
  }

  async function submit(request: VerifyRequest): Promise<VerifyRun> {
    const signal = connection.current?.signal;
    if (!signal) return { ok: false, clearDraft: false };
    const op = ops.current.begin();
    if (op === null) return { ok: false, clearDraft: false };
    const gen = generation.current;
    const submittedStep = request.step;
    // 写开始就失效更早的 GET；成功 applyWrite 会再失效一次，之后的新读才能覆盖。
    viewSeq.current.invalidate();
    setPending(true);
    setError("");
    setLastVerify({ phase: "submitting", step: request.step, message: "正在核对…", replay: false, retryable: false });
    try {
      const outcome: VerifyOutcome = await submitVerify(
        request,
        (req, sig) => verifyStory(req.roomId, req.step, req.text, req.target, sig, req.clientTurnId),
        signal,
      );
      if (signal.aborted || gen !== generation.current || !ops.current.owns(op)) {
        return { ok: false, clearDraft: false, request };
      }
      if (stepRef.current !== submittedStep) {
        // 进度已由权威 GET 推进；本次响应不落地，但 finally 必须释放本人锁。
        return { ok: false, clearDraft: false, request };
      }
      if (outcome.phase === "confirmed") {
        attempt.current = { request, draftKey: attempt.current?.draftKey ?? "", phase: "confirmed" };
        applyWrite(outcome.investigation, outcome.facts, signal, gen);
        setLastVerify({
          phase: "confirmed",
          step: outcome.investigation.step,
          message: verifyFeedbackText(outcome),
          result: outcome.result,
          replay: outcome.replay,
          retryable: false,
        });
        return {
          ok: true,
          clearDraft: clearDraftAfter(outcome),
          request,
          ...(outcome.result === undefined ? {} : { result: outcome.result }),
          ...(outcome.accepted === undefined ? {} : { accepted: outcome.accepted }),
          completedStep: outcome.investigation.step,
        };
      }
      if (outcome.phase === "inactive") {
        return { ok: false, clearDraft: false, request };
      }
      if (outcome.error.kind === "technical" || outcome.error.kind === "bad-success") {
        // 技术失败/坏成功包：保留原稿与原 request，同 ID 手动重试；同时拉权威进度。
        const retryable = outcome.error.kind === "technical" || outcome.error.kind === "bad-success";
        setLastVerify({ phase: "unconfirmed", step: request.step, message: verifyFeedbackText(outcome), replay: false, retryable });
        attempt.current = { request, draftKey: attempt.current?.draftKey ?? "", phase: "unconfirmed" };
        void refresh(signal).catch(() => {});
      } else {
        // 400/前置冲突等确定失败：保留草稿，但下一次提交用新 ID，避免同一 ID 死循环。
        attempt.current = null;
        setLastVerify({ phase: "failed", step: request.step, message: verifyFeedbackText(outcome), replay: false, retryable: false });
        await refresh(signal).catch(() => {});
      }
      return { ok: false, clearDraft: false, request };
    } finally {
      if (gen === generation.current && ops.current.owns(op)) {
        ops.current.end(op);
        setPending(false);
      }
    }
  }

  async function verify(text: string, target?: string): Promise<VerifyRun> {
    const signal = connection.current?.signal;
    const step = view?.step;
    if (!signal || !step || !view?.current || ops.current.isHeld()) return { ok: false, clearDraft: false };
    const draft: VerifyDraft = { roomId, actorId, step, target: target ?? view.current.target, text };
    const next = nextVerifyRequest(attempt.current, draft, newStoryTurnId);
    // nextVerifyRequest 只在 unconfirmed 且同草稿时复用；double-click 由 OperationOwnership 同步挡住。
    attempt.current = next.attempt;
    return submit(next.request);
  }

  function discardVerify(): void {
    if (ops.current.isHeld()) return;
    attempt.current = null;
    setLastVerify(null);
  }

  async function retryVerify(): Promise<VerifyRun> {
    const current = attempt.current;
    if (!current || current.phase !== "unconfirmed" || current.request.step !== view?.step) {
      return { ok: false, clearDraft: false };
    }
    return submit(current.request);
  }

  function inspect(propId: string): Promise<boolean> {
    return run((signal, step) => inspectStory(roomId, step, propId, signal));
  }

  function ending(choice: EndingChoice["id"]): Promise<boolean> {
    return run((signal) => endStory(roomId, choice, signal));
  }

  function reload() {
    const signal = connection.current?.signal;
    if (!signal || ops.current.isHeld()) return;
    setError("");
    void refresh(signal, () => setError("调查进度暂时无法读取。")).catch(() => {});
  }

  /**
   * 聊天提交成功后只重取权威手记视图：不发核对/检查请求、不清草稿，
   * 也不等写锁释放。晚返回的旧 GET 会由 ViewSequence 丢弃，不会覆盖核对/检查结果。
   */
  function refreshFromServer(): void {
    const signal = connection.current?.signal;
    if (!signal) return;
    setError("");
    void refresh(signal, () => setError("调查进度暂时无法读取。")).catch(() => {});
  }

  return { view, facts, error, pending, lastVerify, inspect, verify, retryVerify, discardVerify, ending, reload, refreshFromServer };
}
