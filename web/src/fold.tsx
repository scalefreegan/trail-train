import type { ReactNode } from "react";
import { setFolds, useFolds } from "./foldStore";

/* ------------------------------------------------------------------ */
/*  Fold — a section that closes down to its title and one-line        */
/*  summary. Every deeper view (trends, training, race) is a stack of  */
/*  folds, one per KIND of data, so the athlete keeps open only what   */
/*  they are reading. Open/closed is remembered per fold.              */
/* ------------------------------------------------------------------ */

export function Fold({ id, title, summary, children }: {
  /** stable and unique across the app, e.g. "trends.load" */
  id: string;
  title: string;
  /** what the section says in one line — shown open or closed */
  summary?: ReactNode;
  children: ReactNode;
}) {
  const [open] = useFolds([id]);
  const dom = id.replace(/[^a-z0-9]+/gi, "-");
  return (
    <section className={"fold" + (open ? " open" : "")} role="group" aria-labelledby={`fold-${dom}`}>
      <div className="fold-head">
        <h2 id={`fold-${dom}`} className="fold-title">
          <button
            type="button" aria-expanded={open} aria-controls={`fold-body-${dom}`}
            onClick={() => setFolds([id], !open)}
          >
            <span aria-hidden className="fold-mark">{open ? "−" : "+"}</span>
            {title}
          </button>
        </h2>
        {summary != null && <span className="fold-summary">{summary}</span>}
      </div>
      {/* hidden, not unmounted: a closed section keeps its state (sliders,
          filters, scroll) for when it is opened again */}
      <div id={`fold-body-${dom}`} className="fold-body" hidden={!open}>{children}</div>
    </section>
  );
}

/** One button that closes every fold on the view, or opens them all again. */
export function FoldAll({ ids }: { ids: string[] }) {
  const anyOpen = useFolds(ids).some(Boolean);
  return (
    <button type="button" className="today-link fold-all" onClick={() => setFolds(ids, !anyOpen)}>
      {anyOpen ? "Collapse all" : "Expand all"}
    </button>
  );
}
