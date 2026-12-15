import type { Investigation } from "./story-api.ts";

export default function InvestigationHud({ view }: { view: Investigation }) {
  return (
    <section className="investigation-hud" aria-label="调查进度">
      <div className="investigation-heading">
        <strong>{view.current?.title ?? "调查结束"}</strong>
        <span>{view.completed}/{view.total}</span>
      </div>
      {view.current && (
        <>
          <div className="muted">{view.current.location}</div>
          <p>{view.current.detail}</p>
          <p>{view.current.clue}</p>
        </>
      )}
      <details>
        <summary>调查手记</summary>
        <div className="investigation-journal">
          <p>{view.briefing.identity}</p>
          <p>{view.briefing.situation}</p>
          <p>{view.briefing.objective}</p>
          {view.journal.length > 0 && (
            <ol>
              {view.journal.map((entry, index) => <li key={index}>{entry}</li>)}
            </ol>
          )}
        </div>
      </details>
      {!view.current && <p>{view.journal.at(-1)}</p>}
    </section>
  );
}
