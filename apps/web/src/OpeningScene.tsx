/**
 * 开场 OP（星露谷式）：全黑 → 逐镜**逐字**打出 → 标题落下。
 * 一次性的过场，不读服务端状态、不写任何东西；「跳过」随时可退。
 *
 * 逐字规则（和对话区同一套手感）：
 * - 点击/空格：正在打 → 立刻打完这一镜；已打完 → 进下一镜；
 * - 自动前进只在「这一镜打完 + 停留 hold 毫秒」之后发生，不会打到一半就跳走。
 */
import { useCallback, useEffect, useState } from "react";
import { OPENING_SHOTS } from "./opening.ts";

interface Props {
  onDone: () => void;
}

/** 每字毫秒；标点稍作停顿，读起来像有人在念 */
const CHAR_MS = 55;
const PAUSE_MID = new Set(["，", "、", "；", "："]);
const PAUSE_BIG = new Set(["。", "！", "？", "…", "》"]);
const PAUSE_MID_MS = 180;
const PAUSE_BIG_MS = 320;

export default function OpeningScene({ onDone }: Props) {
  const [index, setIndex] = useState(0);
  const [shown, setShown] = useState(0);
  const shot = OPENING_SHOTS[index];
  const isLast = index >= OPENING_SHOTS.length - 1;
  const full = shot?.text ?? "";
  const complete = shown >= full.length;

  // 换镜：从 0 开始打
  useEffect(() => {
    setShown(0);
  }, [index]);

  // 逐字推进
  useEffect(() => {
    if (!shot || complete) return;
    const ch = full[shown - 1];
    const delay = ch && PAUSE_BIG.has(ch) ? PAUSE_BIG_MS : ch && PAUSE_MID.has(ch) ? PAUSE_MID_MS : CHAR_MS;
    const timer = window.setTimeout(() => setShown((n) => n + 1), delay);
    return () => window.clearTimeout(timer);
  }, [shown, complete, shot, full]);

  const advance = useCallback(() => {
    if (!shot) return;
    if (!complete) {
      setShown(full.length); // 第一下：先把这一镜打完
      return;
    }
    if (isLast) onDone();
    else setIndex((i) => i + 1);
  }, [shot, complete, full.length, isLast, onDone]);

  // 打完 + 停留后自动进下一镜（最后一镜停住，不催）
  useEffect(() => {
    if (!shot || !complete || isLast) return;
    const timer = window.setTimeout(() => setIndex((i) => i + 1), shot.hold ?? 2200);
    return () => window.clearTimeout(timer);
  }, [shot, complete, isLast]);

  // 空格/回车前进，Esc 跳过
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onDone();
        return;
      }
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        advance();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [advance, onDone]);

  if (!shot) return null;

  return (
    <div className="opening-scene" role="dialog" aria-modal="true" aria-label="开场" onClick={advance}>
      <div className={`opening-shot${isLast && complete ? " title" : ""}`} key={index}>
        <p className="opening-text">
          {full.slice(0, shown)}
          {!complete && <span className="opening-caret" aria-hidden="true" />}
        </p>
        {complete && shot.note && <p className="opening-note">{shot.note}</p>}
      </div>
      <button
        type="button"
        className="opening-skip"
        onClick={(e) => {
          e.stopPropagation();
          onDone();
        }}
      >
        跳过（Esc）
      </button>

    </div>
  );
}
