import { useEffect, useRef, useState } from "react";
import {
  endStory, fetchStoryView, inspectStory, newStoryTurnId, verifyStory,
  type EndingChoice, type Investigation, type StorySubmit,
} from "./story-api.ts";
import {
  ViewSequence, clearDraftAfter, endSubmit, nextVerifyRequest, submitVerify, tryBeginSubmit, verifyFeedbackText,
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
}

export function useInvestigation(roomId: string, actorId: string, enabled: boolean) {
  const connection = useRef<AbortController | null>(null);
  const submitting = useRef(false);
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

  function refresh(signal: AbortSignal) {
    const gen = generation.current;
    const token = viewSeq.current.next();
    return fetchStoryView(roomId, signal).then((result) => {
      if (signal.aborted || gen !== generation.current) return;
      // GET 只在自己仍是“最新开始”的读取时落地；晚提交的成功会再 bump 一次，
      // 提前发出的刷新不能把刚确认的进度覆盖回旧视图。
      if (viewSeq.current.isCurrent(token)) setView(result.investigation);
    });
  }

  function applyWrite(investigation: Investigation, nextFacts: string[], signal: AbortSignal, gen: number): boolean {
    if (signal.aborted || gen !== generation.current) return false;
    // 写成功比任何在途读取都新；bump 让更早发出的 GET 失效，同时允许之后发出的 GET 覆盖。
    viewSeq.current.invalidate();
    setView(investigation);
    setFacts(nextFacts);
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
    submitting.current = false;
    if (!roomId || !actorId || !enabled) return;
    const controller = new AbortController();
    connection.current = controller;
    void refresh(controller.signal).catch(() => {
      if (!controller.signal.aborted) setError("调查进度暂时无法读取。");
    });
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
    if (!signal || !view?.current || submitting.current) return false;
    const gen = generation.current;
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      const result = await action(signal, view.step);
      if (!applyWrite(result.investigation, result.facts, signal, gen)) return false;
      return true;
    } catch (e) {
      if (!signal.aborted && gen === generation.current) {
        setError(e instanceof Error ? e.message : "调查暂时无法提交。");
        await refresh(signal).catch(() => {});
      }
      return false;
    } finally {
      if (!signal.aborted && gen === generation.current) {
        submitting.current = false;
        setPending(false);
      }
    }
  }

  async function submit(request: VerifyRequest, reused: boolean): Promise<VerifyRun> {
    const signal = connection.current?.signal;
    if (!signal) return { ok: false, clearDraft: false };
    if (!tryBeginSubmit(submitting)) return { ok: false, clearDraft: false };
    const gen = generation.current;
    const submittedStep = request.step;
    setPending(true);
    setError("");
    setLastVerify({ phase: "submitting", step: request.step, message: "正在核对…", replay: false, retryable: false });
    const outcome: VerifyOutcome = await submitVerify(
      request,
      (req, sig) => verifyStory(req.roomId, req.step, req.text, req.target, sig, req.clientTurnId),
      signal,
    );
    if (signal.aborted || gen !== generation.current || stepRef.current !== submittedStep) {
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
      endSubmit(submitting);
      setPending(false);
      return { ok: true, clearDraft: clearDraftAfter(outcome), request };
    }
    if (outcome.phase === "inactive") {
      endSubmit(submitting);
      setPending(false);
      return { ok: false, clearDraft: false, request };
    }
    if (outcome.error.kind === "technical") {
      // 技术失败/断线：保留原稿与完全相同的 request，显式重试走同一 ID；同时拉一次权威进度，
      // 服务端可能已经提交但响应丢了。
      setLastVerify({ phase: "unconfirmed", step: request.step, message: verifyFeedbackText(outcome), replay: false, retryable: true });
      attempt.current = { request, draftKey: attempt.current?.draftKey ?? "", phase: "unconfirmed" };
      void refresh(signal).catch(() => {});
    } else if (outcome.error.kind === "bad-success") {
      // 坏成功包不推进、不清稿；保留旧请求供显式重试，不自动重发。
      setLastVerify({ phase: "failed", step: request.step, message: verifyFeedbackText(outcome), replay: false, retryable: false });
      attempt.current = { request, draftKey: attempt.current?.draftKey ?? "", phase: "unconfirmed" };
      void refresh(signal).catch(() => {});
    } else {
      // 400/前置冲突等确定失败：保留草稿，但下一次提交用新 ID，避免同一 ID 死循环。
      attempt.current = null;
      setLastVerify({ phase: "failed", step: request.step, message: verifyFeedbackText(outcome), replay: false, retryable: false });
      await refresh(signal).catch(() => {});
    }
    endSubmit(submitting);
    setPending(false);
    return { ok: false, clearDraft: false, request };
  }

  async function verify(text: string, target?: string): Promise<VerifyRun> {
    const signal = connection.current?.signal;
    const step = view?.step;
    if (!signal || !step || !view?.current || submitting.current) return { ok: false, clearDraft: false };
    const draft: VerifyDraft = { roomId, actorId, step, target: target ?? view.current.target, text };
    const next = nextVerifyRequest(attempt.current, draft, newStoryTurnId);
    // nextVerifyRequest 只在 unconfirmed 且同草稿时复用；double-click 由 submitting 同步挡住。
    attempt.current = next.attempt;
    return submit(next.request, next.reused);
  }

  function discardVerify(): void {
    if (submitting.current) return;
    attempt.current = null;
    setLastVerify(null);
  }

  async function retryVerify(): Promise<VerifyRun> {
    const current = attempt.current;
    if (!current || current.phase !== "unconfirmed" || current.request.step !== view?.step) {
      return { ok: false, clearDraft: false };
    }
    return submit(current.request, true);
  }

  function inspect(propId: string): Promise<boolean> {
    return run((signal, step) => inspectStory(roomId, step, propId, signal));
  }

  function ending(choice: EndingChoice["id"]): Promise<boolean> {
    return run((signal) => endStory(roomId, choice, signal));
  }

  function reload() {
    const signal = connection.current?.signal;
    if (!signal || submitting.current) return;
    setError("");
    void refresh(signal).catch(() => {
      if (!signal.aborted) setError("调查进度暂时无法读取。");
    });
  }

  return { view, facts, error, pending, lastVerify, inspect, verify, retryVerify, discardVerify, ending, reload };
}
