/** 单条对话气泡：布局决策全在 bubbles.ts 的纯函数里，这里只落 DOM。 */
import { bubbleFor } from "./bubbles.ts";
import type { LineKind } from "./ui.ts";

interface Props {
  kind: LineKind;
  text: string;
  /** 正在逐字打的这一行：末尾挂光标 */
  caret?: boolean;
  /** v2 乐观行：等引擎投回真行后替换 */
  pending?: boolean;
}

export default function BubbleLine({ kind, text, caret = false, pending = false }: Props) {
  const bubble = bubbleFor({ kind, text });
  return (
    <div
      className={`bubble-row ${bubble.side} tone-${bubble.tone} kind-${kind}${pending ? " pending" : ""}`}
    >
      <div className="bubble">
        {bubble.speaker && <span className="bubble-speaker">{bubble.speaker}</span>}
        <p className="bubble-text">
          {bubble.body}
          {caret && <span className="caret" />}
        </p>
      </div>
    </div>
  );
}
