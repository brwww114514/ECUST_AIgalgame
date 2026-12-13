import { useEffect, useRef, useState } from "react";
import {
  endStory, fetchStoryView, inspectStory, verifyStory,
  type EndingChoice, type Investigation,
} from "./story-api.ts";

export function useInvestigation(roomId: string, enabled: boolean) {
  const connection = useRef<AbortController | null>(null);
  const submitting = useRef(false);
  const [view, setView] = useState<Investigation>();
  const [facts, setFacts] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  function refresh(signal: AbortSignal) {
    return fetchStoryView(roomId, signal).then((result) => {
      if (!signal.aborted) setView(result.investigation);
    });
  }

  useEffect(() => {
    setView(undefined);
    setFacts([]);
    setError("");
    setPending(false);
    submitting.current = false;
    if (!roomId || !enabled) return;
    const controller = new AbortController();
    connection.current = controller;
    void refresh(controller.signal).catch(() => {
      if (!controller.signal.aborted) setError("调查进度暂时无法读取。");
    });
    return () => {
      controller.abort();
      connection.current = null;
    };
  }, [roomId, enabled]);

  async function run(action: (signal: AbortSignal, step: string) => Promise<{
    investigation: Investigation; facts: string[]; accepted?: boolean;
    ending?: { id: string; label: string; reply: string };
  }>): Promise<boolean> {
    const signal = connection.current?.signal;
    if (!signal || !view?.current || submitting.current) return false;
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      const result = await action(signal, view.step);
      if (signal.aborted) return false;
      setView(result.investigation);
      setFacts(result.facts);
      return true;
    } catch (e) {
      if (!signal.aborted) {
        setError(e instanceof Error ? e.message : "调查暂时无法提交。");
        await refresh(signal).catch(() => {});
      }
      return false;
    } finally {
      if (!signal.aborted) {
        submitting.current = false;
        setPending(false);
      }
    }
  }

  function inspect(propId: string): Promise<boolean> {
    return run((signal, step) => inspectStory(roomId, step, propId, signal));
  }

  function verify(text: string, target?: string): Promise<boolean> {
    return run((signal, step) => verifyStory(roomId, step, text, target, signal));
  }

  function ending(choice: EndingChoice["id"]): Promise<boolean> {
    return run((signal) => endStory(roomId, choice, signal));
  }

  function reload() {
    const signal = connection.current?.signal;
    if (!signal) return;
    setError("");
    void refresh(signal).catch(() => {
      if (!signal.aborted) setError("调查进度暂时无法读取。");
    });
  }

  return { view, facts, error, pending, inspect, verify, ending, reload };
}
