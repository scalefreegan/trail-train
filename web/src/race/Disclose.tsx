import { useId, useState, type ReactNode } from "react";
import { TONE } from "./planBits";
import type { Tone } from "./planFacts";

/* ------------------------------------------------------------------ */
/*  One line that says the answer, with the working behind a click.    */
/*  The race tab leads with verdicts ("the model is tracking you");    */
/*  the charts, tables and explanations that back each one are never   */
/*  removed, only closed until asked for.                              */
/* ------------------------------------------------------------------ */


/** What the dot's colour says, for anyone who cannot see it. */
const SAID: Record<Tone, string> = { ok: "", info: "", watch: "Worth a look:", warn: "Warning:" };

export function Disclose({ tone, verdict, more = "why", children, defaultOpen = false }: {
  /** the dot: is this line good news, something to weigh, or a problem */
  tone: Tone;
  /** the answer, in one sentence */
  verdict: ReactNode;
  /** what the closed button offers — "why", "details" */
  more?: string;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <div className="disclose">
      <button type="button" className="disclose-head" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => setOpen((v) => !v)}>
        <span aria-hidden className="disclose-dot" style={{ background: TONE[tone] }} />
        <span className="disclose-verdict">
          {SAID[tone] && <span className="visually-hidden">{SAID[tone]} </span>}
          {verdict}
        </span>
        <span className="eyebrow disclose-more">{open ? "hide" : more}</span>
      </button>
      {open && <div id={id} className="disclose-body">{children}</div>}
    </div>
  );
}
