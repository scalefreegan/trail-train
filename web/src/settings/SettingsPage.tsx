// The settings page — the write surface for the agent's context, and the
// status of every connection. Opened from the "⚙ settings" chip in the
// command bar (#/settings, see ./route.ts). Five tabs, one save:
//   - athlete: physiology (config/profile.json), rest day, fuel, heat
//     (state.json preferences), "about me"
//   - goals: generic-mode goals (config/goals.json), training philosophy,
//     training preferences
//   - coach notes: dated temporary notes (state.json preferences)
//   - calendar: which calendars are read, childcare markers, keywords
//     (config/profile.json), calendar conventions
//   - connections: read-only status and setup steps (./ConnectionsPanel.tsx)
// Every form tab saves through the one PUT /api/settings, so the merge rules
// below (known ids, section baselines, sparse physiology) cover them all.
// Dev-only like chat/resync: the endpoints live in vite dev middleware.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePersistentState, useRefresh, type CoachContext, type TemporaryContextItem } from "../data";
import { GOAL_PHASES, PHYSIOLOGY_FIELDS, PHYSIOLOGY_KEYS, type PhysiologyKey } from "../contracts";
import { ConnectionsPanel } from "./ConnectionsPanel";
import { AccountSection } from "../account/AccountSection";
import { pageIsGoing } from "../account/leaving";
import { injectedGated, terminalHints, useTerminalHints } from "../account/useGate";
import { SETTINGS_TABS, SETTINGS_TAB_LABEL, type SettingsRoute, type SettingsTab } from "./route";

type Goals = {
  event_class: string;
  horizon: string;
  phase: string;
  weekly_volume_band: { dist_mi: [number, number]; vert_ft: [number, number] };
  notes: string;
};

// "" while a band field is being retyped — the save refuses rather than
// committing a 0 the athlete didn't mean
type GoalsForm = Omit<Goals, "weekly_volume_band"> & {
  weekly_volume_band: { dist_mi: (number | "")[]; vert_ft: (number | "")[] };
};

/** The per-field copy and input granularity: the only part of the physiology
    contract that is UI, and so the only part that lives here. The field's
    label and the bounds the server enforces come from PHYSIOLOGY_FIELDS —
    typing them out again is what let the dialog offer a value the server
    would reject. */
const PHYSIOLOGY_UI: Record<PhysiologyKey, { hint: string; step: number }> = {
  body_kg: {
    hint: "every mg/kg caffeine figure in the race plan scales with this — it lives here, not in a race folder, so a race can be shared without it",
    step: 0.1,
  },
  long_run_ref_mi: {
    hint: "the distance the pacing fit is read at: your own long-run regime, not the race distance. The projection evaluates fitness pace here and lets the fatigue curve carry everything past it",
    step: 1,
  },
  // The one physiology field with no honest default (PHYSIOLOGY_FIELDS'
  // `optional`): left unset it reads as sea level, which is the WORST case
  // for the altitude penalty, and the planner and model check both say so in
  // as many words rather than passing the guess off as a setting. Negative
  // values are real — Death Valley, the Dead Sea — so the floor is below
  // zero, not at it.
  home_elevation_ft: {
    hint: "where you are acclimated to: the altitude penalty is measured from HERE, not from sea level, so a mountain-town athlete stops being charged for the first 5,000 ft they already live at. Blank means the model assumes sea level and flags it",
    step: 10,
  },
};

/** PRD §5.4 — the athlete's own numbers, in dialog order. */
const PHYSIOLOGY_META = PHYSIOLOGY_KEYS.map((key) => ({
  key,
  label: PHYSIOLOGY_FIELDS[key].label,
  min: PHYSIOLOGY_FIELDS[key].lo,
  max: PHYSIOLOGY_FIELDS[key].hi,
  ...PHYSIOLOGY_UI[key],
}));
// "" while a field is being retyped — the save refuses rather than committing
// a 0 the athlete didn't mean (same rule as the volume band)
type PhysiologyForm = Record<PhysiologyKey, number | "">;

type SettingsPayload = {
  preferences: {
    training_philosophy?: string;
    weekly_rest_day?: string;
    nutrition_target_kcal_per_hour?: number;
    heat_threshold_c?: number;
    context?: Partial<CoachContext>;
  };
  calendar: {
    childcare_markers: string[];
    calendar_keywords: Record<string, string[]>;
    /** the calendars the sync reads; "primary" stands for the account's own */
    calendar_ids?: string[];
    /** every calendar the account can see, as the last sync listed them;
        null until a sync has listed them */
    available?: AccountCalendar[] | null;
  };
  calendar_error?: string | null;
  goals?: Partial<Goals> | null;
  goals_error?: string | null;
  /** `home_elevation_ft` legitimately comes back null — it is the one
      physiology field with no stand-in, and null means "not set yet". */
  physiology?: Partial<Record<PhysiologyKey, number | null>> | null;
  /** what the loader substituted, and why — shown so a plan built on the
      impersonal defaults says so instead of looking personal */
  physiology_warnings?: string[] | null;
  today: string;
  /** true when the backend runs behind the accounts gate (TRAIL_GATED=1,
      docs/PRD-accounts.md) — the connections UI then offers in-browser
      connect flows instead of terminal commands, and the account section. */
  gated: boolean;
};

type AccountCalendar = { id: string; name: string; primary: boolean };

/** profile.json may name the account's own calendar by the API's "primary"
    alias instead of its id — both mean it is on. */
const calendarIsOn = (cal: AccountCalendar, ids: string[]) =>
  ids.includes(cal.id) || (cal.primary && ids.includes("primary"));

const sameIds = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** One id per calendar: no repeats, and not both "primary" and the account's
    own id — a hand-edited profile.json can hold either. */
const normalizeCalendarIds = (ids: string[], available: AccountCalendar[] | null) => {
  const ownId = available?.find((c) => c.primary)?.id;
  const unique = [...new Set(ids)];
  return ownId && unique.includes("primary") ? unique.filter((id) => id !== ownId) : unique;
};

const calendarConfigKey = (c: { calendar_ids: string[]; childcare_markers: string[]; calendar_keywords: Record<string, string[]> }) =>
  JSON.stringify([[...c.calendar_ids].sort(), c.childcare_markers, c.calendar_keywords]);

type FormState = {
  training_philosophy: string;
  weekly_rest_day: string;
  // "" while the user is clearing/retyping — omitted from the save payload
  // rather than silently committing 0
  nutrition_target_kcal_per_hour: number | "";
  heat_threshold_c: number | "";
  sections: CoachContext["sections"];
  temporary: TemporaryContextItem[];
  childcare_markers: string[];
  calendar_keywords: Record<string, string[]>;
  calendar_ids: string[];
  goals: GoalsForm;
  physiology: PhysiologyForm;
};

type SectionKey = keyof CoachContext["sections"];

/** The three free-text sections; each now sits on the tab it is about. */
const SECTION_META: Record<SectionKey, { label: string; hint: string; tab: SettingsTab; minHeight: number }> = {
  about_me: { label: "about me", hint: "background the coach should know — role, history, strengths, injuries", tab: "athlete", minHeight: 88 },
  training_preferences: { label: "training preferences", hint: "how you like to train — biases, session shapes, non-negotiables", tab: "goals", minHeight: 88 },
  calendar_conventions: { label: "calendar conventions", hint: "what your calendar events mean — markers, recurring commitments, severity", tab: "calendar", minHeight: 140 },
};

function plusDays(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + days);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const inputStyle: React.CSSProperties = {
  background: "var(--night-deep)", border: "1px solid var(--edge-bright)",
  color: "var(--mist)", fontSize: 12.5, padding: "7px 10px", outline: "none",
};

/* Textarea that grows with its content — no inner scrollbars, no manual
   resize handles. Height tracks scrollHeight on every value change AND on
   width changes (grid reflow / window resize rewraps the text). */
function AutoGrowArea({ value, onChange, minHeight = 72, ...rest }: {
  value: string;
  onChange: (v: string) => void;
  minHeight?: number;
} & Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange">) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const lastWidth = useRef(0);
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(el.scrollHeight + 2, minHeight)}px`;
  }, [minHeight]);
  // layout effect: sized before paint, no one-frame flash on mount
  useLayoutEffect(measure, [value, measure]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      // re-measure only on WIDTH changes — our own height writes also fire
      // the observer and would loop otherwise
      if (el.clientWidth !== lastWidth.current) {
        lastWidth.current = el.clientWidth;
        measure();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);
  return (
    <textarea
      ref={ref}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      {...rest}
      style={{
        ...inputStyle, width: "100%", resize: "none", overflow: "hidden",
        font: "12.5px var(--font-body)", lineHeight: 1.55, minHeight,
        ...(rest.style ?? {}),
      }}
    />
  );
}

function Eyebrow({ children }: { children: React.ReactNode }) {
  return <div className="eyebrow" style={{ fontSize: 9, color: "var(--lamp)", margin: "0 0 8px" }}>{children}</div>;
}

function Hint({ children, style }: { children: React.ReactNode; style?: React.CSSProperties }) {
  return <div style={{ fontSize: 10.5, color: "var(--mist-mute)", marginTop: 4, lineHeight: 1.45, ...style }}>{children}</div>;
}

function Block({ children }: { children: React.ReactNode }) {
  return <div style={{ marginBottom: 26 }}>{children}</div>;
}

/* One [lo, hi] row of the weekly volume band. A field cleared mid-edit stays
   "" rather than snapping to 0 — the save refuses on a blank instead. */
function BandRow({ label, hint, value, step, onChange }: {
  label: string;
  hint: string;
  step?: number;
  value: (number | "")[];
  onChange: (next: (number | "")[]) => void;
}) {
  const set = (i: number, raw: string) => {
    const next = [...value];
    next[i] = raw === "" ? "" : Number(raw);
    onChange(next);
  };
  return (
    <div>
      <Hint style={{ marginTop: 0, marginBottom: 4 }}>{label}</Hint>
      {/* flex:1 1 0 + minWidth:0 (not a fixed width:88): this row sits in a
          grid column that's ~161px wide once the goals section's "1fr 1fr"
          grid only has a phone's ~337px to split — two 88px-floor inputs plus
          the gap and the dash needed ~200px and couldn't shrink, widening the
          whole grid (and everything spanning it, "event class" included)
          past the dialog's right edge. */}
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input type="number" min={0} step={step} className="numerals" aria-label={`${label} low`}
          style={{ ...inputStyle, flex: "1 1 0", minWidth: 0, maxWidth: 88 }} value={value[0]} onChange={(e) => set(0, e.target.value)} />
        <span style={{ color: "var(--mist-mute)", fontSize: 12 }}>–</span>
        <input type="number" min={0} step={step} className="numerals" aria-label={`${label} high`}
          style={{ ...inputStyle, flex: "1 1 0", minWidth: 0, maxWidth: 88 }} value={value[1]} onChange={(e) => set(1, e.target.value)} />
      </div>
      <Hint>{hint}</Hint>
    </div>
  );
}

async function fetchSettings(): Promise<SettingsPayload> {
  const r = await fetch("/api/settings");
  if (!r.ok) {
    const body = await r.json().catch(() => null);
    throw new Error(body?.error ?? (r.status === 404
      ? terminalHints() ? "settings endpoint unavailable — restart the dev server" : "settings are unavailable — try again in a moment"
      : `settings unavailable (${r.status})`));
  }
  return (await r.json()) as SettingsPayload;
}

/** The tab holding the field a server refusal names ("calendar.childcare_markers: …"),
    so a save refused over a field on another tab shows that tab. */
function tabForError(message: string): SettingsTab | null {
  const field = message.match(/^[a-z_.[\]0-9]+/)?.[0] ?? "";
  if (field.startsWith("context.temporary")) return "notes";
  if (field.startsWith("context.sections")) {
    const key = Object.keys(SECTION_META).find((k) => field.includes(k)) as SectionKey | undefined;
    return key ? SECTION_META[key].tab : null;
  }
  if (field.startsWith("calendar.")) return "calendar";
  if (field.startsWith("physiology.")) return "athlete";
  if (field.startsWith("goals.") || field === "preferences.training_philosophy") return "goals";
  if (field.startsWith("preferences.")) return "athlete";
  return null;
}

const NARROW = "(max-width: 760px)";

const TAB_BLURB: Record<SettingsTab, string> = {
  athlete: "Your body and your week. The race plan and the coach read these.",
  goals: "What the coach trains you toward when no race is active, and how you like to get there.",
  notes: "Dated context the coach treats as a hard constraint until it expires.",
  calendar: "Which calendars the coach reads, and how it sorts their events.",
  connections: "",
};

const sectionText = (sections: Partial<CoachContext["sections"]> | undefined): CoachContext["sections"] => ({
  about_me: sections?.about_me ?? "",
  calendar_conventions: sections?.calendar_conventions ?? "",
  training_preferences: sections?.training_preferences ?? "",
});

export function SettingsPage({ route, selectTab, leave, guardRef }: {
  route: SettingsRoute;
  selectTab: (tab: SettingsTab) => void;
  /** back to the app; false when the athlete chose to keep their edits */
  leave: () => boolean;
  /** set here while there are unsaved edits — the route asks it before leaving */
  guardRef: React.MutableRefObject<(() => boolean) | null>;
}) {
  const { reload } = usePersistentState();
  // the snapshot pulse — a save's calendar sync rewrites google-cal.json,
  // and the Connections tab should show it without a full resync
  const { reload: reloadSnapshots } = useRefresh();
  const tab = route.tab;
  const [form, setForm] = useState<FormState | null>(null);
  // behind the accounts gate: the page's own flag, so sign out is there even
  // when the settings cannot be read; else the payload's word
  const [gated, setGated] = useState(() => injectedGated() === true);
  const hints = useTerminalHints() === true;
  // set by sign out once the athlete has agreed to lose their edits, so the
  // browser does not ask a second time on the way to the sign-in page
  const signingOutRef = useRef(false);
  const [today, setToday] = useState(() => new Date().toLocaleDateString("en-CA"));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [calendarError, setCalendarError] = useState<string | null>(null);
  const [accountCalendars, setAccountCalendars] = useState<AccountCalendar[] | null>(null);
  // the list as the page loaded it — calendar_ids is sent only when the
  // switches end up somewhere else
  const loadedCalendarIdsRef = useRef<string[]>([]);
  // everything the calendar sync reads from this page, as last saved — a
  // save that moves it owes a calendar sync, and keeps owing one until a
  // sync succeeds
  const loadedCalendarConfigRef = useRef("");
  const calendarSyncOwedRef = useRef(false);
  const [syncingCalendar, setSyncingCalendar] = useState(false);
  const [goalsError, setGoalsError] = useState<string | null>(null);
  const [physiologyNote, setPhysiologyNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // which tabs hold unsaved edits — one save covers them all, the dots say where
  const [dirtyTabs, setDirtyTabs] = useState<ReadonlySet<SettingsTab>>(new Set());
  const [newNote, setNewNote] = useState({ text: "", expires: "" });
  const [newMarker, setNewMarker] = useState("");
  const [markerHint, setMarkerHint] = useState<string | null>(null);
  const [newKeyword, setNewKeyword] = useState<Record<string, string>>({});
  // ids present at load time — the server preserves any item it has that
  // isn't in this set (e.g. appended by the coach while the page was open)
  const knownIdsRef = useRef<string[]>([]);
  // section text at load time — lets the server re-apply agent appends that
  // landed while the page was open instead of clobbering them
  const sectionsBaselineRef = useRef<CoachContext["sections"] | null>(null);
  // Which physiology fields the athlete actually typed into this time (PR
  // #23 review round 1, generic finding 3): the page shows the server's
  // documented FALLBACK numbers as if they were real values (that's the
  // point — "physiologyNote" explains the substitution), so saving the
  // whole physiology object on every save — even one that only touched
  // "fuel kcal/h" — silently committed a guessed 75 kg / 20 mi as though the
  // athlete had entered it, permanently losing the "this is a stand-in"
  // warning. Only a field actually edited this session goes in the PUT body;
  // the server already merges by key (web/vite.config.ts's settings PUT), so
  // an untouched field is simply not present rather than being resent.
  const physiologyDirtyRef = useRef<Set<PhysiologyKey>>(new Set());

  // a typed-but-not-added note draft counts as an edit too
  const unsavedTabs = new Set(dirtyTabs);
  if (newNote.text.trim()) unsavedTabs.add("notes");
  const hasUnsaved = unsavedTabs.size > 0;

  // Leaving with unsaved edits asks first — by the back link, the browser's
  // back button, a command-bar tab, or closing/reloading the window.
  useEffect(() => {
    guardRef.current = () => {
      if (saving) return window.confirm("A save is still running. Leave anyway?");
      return !hasUnsaved || window.confirm("Discard unsaved changes?");
    };
  });
  useEffect(() => () => { guardRef.current = null; }, [guardRef]);
  useEffect(() => {
    if (!hasUnsaved && !saving) return;
    // (a page that has to go, leaving.ts, goes without this prompt)
    const onUnload = (e: BeforeUnloadEvent) => { if (!signingOutRef.current && !pageIsGoing()) e.preventDefault(); };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [hasUnsaved, saving]);

  /** Take the settings in, replacing the form and every baseline. On open,
      after a successful save (the server may have merged a coach append),
      and on discard. */
  const apply = useCallback((d: SettingsPayload) => {
      const p = d.preferences ?? {};
      setToday(d.today);
      setGated(injectedGated() ?? d.gated === true);
      const loadedCalendarIds = normalizeCalendarIds(
        d.calendar?.calendar_ids ?? ["primary"], d.calendar?.available ?? null);
      setCalendarError(d.calendar_error ?? null);
      setAccountCalendars(d.calendar?.available ?? null);
      loadedCalendarIdsRef.current = loadedCalendarIds;
      loadedCalendarConfigRef.current = calendarConfigKey({
        calendar_ids: loadedCalendarIds,
        childcare_markers: d.calendar?.childcare_markers ?? [],
        calendar_keywords: d.calendar?.calendar_keywords ?? {},
      });
      // (an owed calendar sync is NOT reset here: a discard or a read-back
      // leaves the saved calendar config un-synced all the same)
      setGoalsError(d.goals_error ?? null);
      physiologyDirtyRef.current = new Set();
      // the server already fell back to defaults; the page shows them as
      // real values and explains, once, that they are stand-ins
      setPhysiologyNote(d.physiology_warnings?.length ? d.physiology_warnings.join(" · ") : null);
      setNewNote({ text: "", expires: plusDays(d.today, 30) });
      setNewMarker("");
      setMarkerHint(null);
      setNewKeyword({});
      knownIdsRef.current = (p.context?.temporary ?? []).map((t) => t.id);
      sectionsBaselineRef.current = sectionText(p.context?.sections);
      setForm({
        training_philosophy: p.training_philosophy ?? "",
        weekly_rest_day: p.weekly_rest_day ?? "",
        nutrition_target_kcal_per_hour: p.nutrition_target_kcal_per_hour ?? 300,
        heat_threshold_c: p.heat_threshold_c ?? 24,
        sections: sectionText(p.context?.sections),
        temporary: p.context?.temporary ?? [],
        childcare_markers: d.calendar?.childcare_markers ?? [],
        calendar_keywords: d.calendar?.calendar_keywords ?? {},
        calendar_ids: loadedCalendarIds,
        physiology: {
          body_kg: d.physiology?.body_kg ?? "",
          long_run_ref_mi: d.physiology?.long_run_ref_mi ?? "",
          // null (never set) shows as an empty field, not as 0 ft — 0 is
          // a real elevation somebody could mean
          home_elevation_ft: d.physiology?.home_elevation_ft ?? "",
        },
        goals: {
          event_class: d.goals?.event_class ?? "",
          horizon: d.goals?.horizon ?? "",
          phase: d.goals?.phase ?? "maintain",
          notes: d.goals?.notes ?? "",
          weekly_volume_band: {
            dist_mi: d.goals?.weekly_volume_band?.dist_mi ?? [0, 0],
            vert_ft: d.goals?.weekly_volume_band?.vert_ft ?? [0, 0],
          },
        },
      });
      setDirtyTabs(calendarSyncOwedRef.current ? new Set(["calendar"]) : new Set());
      setLoadError(null);
  }, []);

  const load = useCallback(async () => {
    try {
      apply(await fetchSettings());
      return true;
    } catch (e) {
      setLoadError((e as Error).message);
      return false;
    }
  }, [apply]);

  useEffect(() => {
    fetchSettings().then(apply, (e) => setLoadError((e as Error).message));
  }, [apply]);

  const patch = useCallback((where: SettingsTab, p: Partial<FormState>) => {
    signingOutRef.current = false;
    setDirtyTabs((s) => (s.has(where) ? s : new Set(s).add(where)));
    setSavedNote(null);
    setSaveError(null);
    setForm((f) => (f ? { ...f, ...p } : f));
  }, []);

  // The account's calendars, then any id profile.json reads that the account
  // list does not carry (a hand-added share, or no list yet) — those still
  // get a row, or switching them off would take a text editor.
  const calendarRows: (AccountCalendar & { unlisted?: boolean })[] = form ? [
    ...(accountCalendars ?? []),
    ...form.calendar_ids
      .filter((id) => !(accountCalendars ?? []).some((c) => c.id === id || (c.primary && id === "primary")))
      .map((id) => id === "primary"
        ? { id, name: "your own calendar", primary: true }
        : { id, name: id, primary: false, unlisted: !!accountCalendars }),
  ] : [];
  const onCount = form ? calendarRows.filter((c) => calendarIsOn(c, form.calendar_ids)).length : 0;
  const toggleCalendar = (cal: AccountCalendar) => {
    if (!form) return;
    const mine = (id: string) => id === cal.id || (cal.primary && id === "primary");
    const next = calendarIsOn(cal, form.calendar_ids)
      ? form.calendar_ids.filter((id) => !mine(id))
      // the account's own calendar keeps the "primary" alias the sync defaults to
      : [...form.calendar_ids, cal.primary ? "primary" : cal.id];
    if (next.length === 0) return;
    patch("calendar", { calendar_ids: next });
  };

  /** Which band fields are blank or reversed — the save refuses on any. */
  const goalsBandProblem = (g: GoalsForm): string | null => {
    for (const [key, label] of [["dist_mi", "weekly miles"], ["vert_ft", "weekly vert"]] as const) {
      const [lo, hi] = g.weekly_volume_band[key];
      if (lo === "" || hi === "") return `${label}: the volume band needs both a low and a high number`;
      if (lo > hi) return `${label}: the low end (${lo}) is above the high end (${hi})`;
    }
    return null;
  };

  /** Which physiology field is blank or out of the server's range. Only a
      field the athlete actually edited this session is checked (and later
      sent) — an untouched one is already a valid, server-supplied number
      (real or a documented fallback) that this save isn't claiming as the
      athlete's own. */
  const physiologyProblem = (ph: PhysiologyForm): string | null => {
    for (const { key, label, min, max } of PHYSIOLOGY_META) {
      if (!physiologyDirtyRef.current.has(key)) continue;
      const v = ph[key];
      if (v === "") return `${label}: needs a number`;
      if (!Number.isFinite(v) || v < min || v > max) return `${label}: must be between ${min} and ${max}`;
    }
    return null;
  };

  const save = async () => {
    if (!form || saving || !hasUnsaved) return;
    // a refused save shows the tab the problem is on
    // goals go out only when edited here: an untouched (or never-set-up)
    // goals block must not refuse a save made on another tab
    const sendGoals = dirtyTabs.has("goals");
    const bandProblem = sendGoals ? goalsBandProblem(form.goals) : null;
    if (bandProblem) { setSaveError(bandProblem); selectTab("goals"); return; }
    const physProblem = physiologyProblem(form.physiology);
    if (physProblem) { setSaveError(physProblem); selectTab("athlete"); return; }
    // A note typed but not yet added goes in with the save — the read-back
    // after it would otherwise wipe the draft the athlete just wrote.
    const draft = newNote.text.trim();
    if (draft && !newNote.expires) { setSaveError("the new note needs an end date"); selectTab("notes"); return; }
    const draftItem: TemporaryContextItem | null = draft ? {
      id: `ctx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text: draft, added: today, expires: newNote.expires, source: "user",
    } : null;
    const temporary = draftItem ? [...form.temporary, draftItem] : form.temporary;
    setSaving(true);
    setSaveError(null);
    setSavedNote(null);
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          preferences: {
            training_philosophy: form.training_philosophy,
            weekly_rest_day: form.weekly_rest_day,
            // cleared number fields are omitted, not saved as 0
            ...(form.nutrition_target_kcal_per_hour !== "" ? { nutrition_target_kcal_per_hour: form.nutrition_target_kcal_per_hour } : {}),
            ...(form.heat_threshold_c !== "" ? { heat_threshold_c: form.heat_threshold_c } : {}),
            context: {
              sections: form.sections,
              sections_baseline: sectionsBaselineRef.current ?? undefined,
              temporary,
              known_ids: knownIdsRef.current,
            },
          },
          ...(sendGoals ? {
            goals: {
              ...form.goals,
              weekly_volume_band: {
                dist_mi: form.goals.weekly_volume_band.dist_mi as number[],
                vert_ft: form.goals.weekly_volume_band.vert_ft as number[],
              },
            },
          } : {}),
          // a corrupt profile.json makes every profile-owned edit refusable
          // server-side; don't send them at all in that case
          ...(calendarError ? {} : {
            calendar: {
              childcare_markers: form.childcare_markers,
              calendar_keywords: form.calendar_keywords,
              // only when a switch was actually flipped — otherwise
              // profile.json's list is left exactly as it was
              ...(sameIds(form.calendar_ids, loadedCalendarIdsRef.current) ? {} : { calendar_ids: form.calendar_ids }),
            },
            // Sparse: only a field the athlete actually edited this session
            // (physiologyDirtyRef) — the server merges by key (PUT
            // /api/settings), so an untouched field is simply left out
            // rather than resending the displayed fallback as if it were a
            // real entry. Omitted altogether when nothing was touched.
            ...(physiologyDirtyRef.current.size > 0 ? {
              physiology: Object.fromEntries(
                PHYSIOLOGY_META
                  .filter(({ key }) => physiologyDirtyRef.current.has(key))
                  .map(({ key }) => [key, form.physiology[key] as number]),
              ),
            } : {}),
          }),
        }),
      });
      const body = await res.json().catch(() => null);
      // even a failed save may have committed preferences (partial write) —
      // adopt the server's item ids and section text so a retry can't
      // resurrect a deletion or re-clobber a merged append
      const returnedIds = body?.preferences?.context?.temporary?.map((t: TemporaryContextItem) => t.id);
      if (Array.isArray(returnedIds)) {
        knownIdsRef.current = returnedIds;
        // The server stored the draft (even if what follows fails): it is a
        // note in the list now, not a draft — left in the box, clearing it
        // and saving again would delete the stored note by its known id.
        if (draftItem && returnedIds.includes(draftItem.id)) {
          setForm((f) => (f ? { ...f, temporary: [...f.temporary, draftItem] } : f));
          setNewNote({ text: "", expires: plusDays(today, 30) });
        }
      }
      const returnedSections = body?.preferences?.context?.sections;
      if (returnedSections && typeof returnedSections === "object") {
        const adopted = sectionText(returnedSections);
        sectionsBaselineRef.current = adopted;
        if (!res.ok) {
          // the page keeps its edits — show the server's merged text (it
          // contains this form's edits plus any re-applied agent append) so
          // a retry can't clobber the merge
          setForm((f) => (f ? { ...f, sections: adopted } : f));
        }
      }
      if (!res.ok) {
        const message = body?.error ?? `save failed (${res.status})`;
        const where = tabForError(message);
        if (where) selectTab(where);
        throw new Error(message);
      }
      // Saved. If the save changed which calendars are read or how events are
      // classified, pull the calendar now so it shows without a full resync.
      const calendarNow = calendarConfigKey(form);
      if (!calendarError && calendarNow !== loadedCalendarConfigRef.current) calendarSyncOwedRef.current = true;
      loadedCalendarConfigRef.current = calendarNow;
      loadedCalendarIdsRef.current = form.calendar_ids;
      setDirtyTabs(new Set());
      let syncWarning: string | null = null;
      if (calendarSyncOwedRef.current) {
        setSyncingCalendar(true);
        const sync = await fetch("/api/calendar-sync", { method: "POST" })
          .then(async (r): Promise<{ ok: boolean; error?: string; warnings?: string[] }> => {
            if (r.status === 404) return { ok: false, error: terminalHints()
              ? "the app needs a restart to pick up the calendar sync"
              : "the calendar sync is not available yet — ask the owner of this Trail Train" };
            if (!r.ok) return { ok: false, error: `the sync answered ${r.status}` };
            return r.json();
          })
          .catch((e) => ({ ok: false, error: (e as Error).message, warnings: undefined }));
        if (!sync.ok) {
          // still owed: leaving now asks first, and saving again retries
          setDirtyTabs(new Set(["calendar"]));
          throw new Error(`saved, but the calendar did not sync: ${sync.error ?? "unknown error"} — save again to retry; otherwise it applies at the next resync`);
        }
        calendarSyncOwedRef.current = false;
        reloadSnapshots();
        // synced, but not all of it — say which calendars
        if (sync.warnings?.length) syncWarning = `saved and synced, but these calendars could not be read: ${sync.warnings.join("; ")}`;
      }
      reload();
      // read back what was stored: the server may have merged a coach
      // append, and every baseline should start from the saved state
      const reloaded = await load();
      if (syncWarning) setSaveError(syncWarning);
      else if (!reloaded) setSaveError("saved, but the settings could not be read back — reload the page");
      else setSavedNote("saved");
    } catch (e) {
      // a partial write may have committed preferences — refresh the
      // dashboard's view either way, and keep the page's edits with the error
      reload();
      setSaveError((e as Error).message);
    } finally {
      setSaving(false);
      setSyncingCalendar(false);
    }
  };

  const discard = () => {
    if (saving || !window.confirm("Discard unsaved changes?")) return;
    setSaveError(null);
    setSavedNote(null);
    // the bar (and the button just pressed) goes away with the edits
    headingRef.current?.focus({ preventScroll: true });
    void load();
  };

  const addNote = () => {
    if (!form || !newNote.text.trim() || !newNote.expires) return;
    patch("notes", {
      temporary: [...form.temporary, {
        id: `ctx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        text: newNote.text.trim(),
        added: today,
        expires: newNote.expires,
        source: "user",
      }],
    });
    setNewNote({ text: "", expires: plusDays(today, 30) });
  };

  // Land at the top with focus on the heading, as a new page does.
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  // (Not when a link aimed at one connection: its card scrolls itself into
  // view, and child effects run before this one.)
  // Mount only: a later tab switch clears route.focus, and re-running this
  // then would pull focus off the tab that was just chosen.
  const landOnCardRef = useRef(route.focus != null);
  useEffect(() => {
    if (!landOnCardRef.current) window.scrollTo(0, 0);
    headingRef.current?.focus({ preventScroll: true });
  }, []);

  // the tab list is a column beside the panel, or a row above it on a phone
  // (index.css, max-width: 760px) — its orientation says which
  const narrow = useSyncExternalStore(
    (cb) => { const m = window.matchMedia(NARROW); m.addEventListener("change", cb); return () => m.removeEventListener("change", cb); },
    () => window.matchMedia(NARROW).matches,
  );
  // tablist: arrows move AND select (automatic activation), roving tabindex
  const tabRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({});
  const onTabKey = (e: React.KeyboardEvent, i: number) => {
    const last = SETTINGS_TABS.length - 1;
    const next = e.key === "ArrowDown" || e.key === "ArrowRight" ? (i === last ? 0 : i + 1)
      : e.key === "ArrowUp" || e.key === "ArrowLeft" ? (i === 0 ? last : i - 1)
      : e.key === "Home" ? 0 : e.key === "End" ? last : null;
    if (next == null) return;
    e.preventDefault();
    selectTab(SETTINGS_TABS[next]);
    tabRefs.current[SETTINGS_TABS[next]]?.focus();
  };

  const sectionField = (key: SectionKey) => {
    if (!form) return null;
    const { label, hint, minHeight, tab: where } = SECTION_META[key];
    return (
      <Block>
        <Eyebrow>{label}</Eyebrow>
        <AutoGrowArea
          value={form.sections[key]}
          onChange={(v) => patch(where, { sections: { ...form.sections, [key]: v } })}
          minHeight={minHeight}
          maxLength={4000}
          aria-label={label}
        />
        <Hint>{hint} · sent to the coach verbatim</Hint>
      </Block>
    );
  };

  const profileBroken = calendarError && (
    <p style={{ fontSize: 11.5, color: "var(--ember)", marginBottom: 10 }}>{calendarError}</p>
  );

  const athletePanel = form && (
    <>
      <Block>
        <Eyebrow>physiology · yours, not the race's</Eyebrow>
        <Hint style={{ marginTop: 0, marginBottom: 12 }}>
          {hints
            ? <>the numbers the race plan needs about your body and where it lives (config/profile.json,
              gitignored) · they used to be hard-coded in a race folder and in the pacing model</>
            : "the numbers the race plan needs about your body and where it lives"}
        </Hint>
        {calendarError && (
          <p style={{ fontSize: 11.5, color: "var(--ember)", marginBottom: 10 }}>
            {hints
              ? "config/profile.json could not be parsed — physiology edits are disabled until it is fixed by hand"
              : "your athlete file is damaged — physiology edits are disabled. Ask the owner of this Trail Train to fix it."}
          </p>
        )}
        {physiologyNote && (
          <p style={{ fontSize: 11.5, color: "var(--lamp)", marginBottom: 10 }}>{physiologyNote}</p>
        )}
        {/* minmax(0, 1fr), not bare 1fr: a bare "1fr" track's automatic
            minimum is its item's min-content size, not 0, which pushed
            fields and hints off the right edge on a phone. */}
        <div className="settings-grid">
          {PHYSIOLOGY_META.map(({ key, label, hint, min, max, step }) => (
            <label key={key}>
              <Hint style={{ marginTop: 0, marginBottom: 4 }}>{label}</Hint>
              <input type="number" min={min} max={max} step={step} className="numerals" disabled={!!calendarError}
                style={{ ...inputStyle, width: "100%" }} value={form.physiology[key]}
                onChange={(e) => {
                  physiologyDirtyRef.current.add(key);
                  patch("athlete", {
                    physiology: { ...form.physiology, [key]: e.target.value === "" ? "" : Number(e.target.value) },
                  });
                }} />
              <Hint>{hint}</Hint>
            </label>
          ))}
        </div>
      </Block>

      <Block>
        <Eyebrow>your week</Eyebrow>
        <div className="settings-grid">
          <label>
            <Hint style={{ marginTop: 0, marginBottom: 4 }}>weekly rest day</Hint>
            <input style={{ ...inputStyle, width: "100%" }} value={form.weekly_rest_day}
              onChange={(e) => patch("athlete", { weekly_rest_day: e.target.value })} />
          </label>
          {/* flex:1 1 0 + minWidth:0 on the labels (not fixed widths): two
              80px inputs plus the gap no longer fit a phone's column */}
          <div style={{ display: "flex", gap: 14 }}>
            <label style={{ flex: "0 1 80px", minWidth: 0 }}>
              <Hint style={{ marginTop: 0, marginBottom: 4 }}>fuel kcal/h</Hint>
              <input type="number" min={0} max={1000} className="numerals" style={{ ...inputStyle, width: "100%", maxWidth: 80 }}
                value={form.nutrition_target_kcal_per_hour}
                onChange={(e) => patch("athlete", { nutrition_target_kcal_per_hour: e.target.value === "" ? "" : Number(e.target.value) })} />
            </label>
            <label style={{ flex: "0 1 80px", minWidth: 0 }}>
              <Hint style={{ marginTop: 0, marginBottom: 4 }}>heat °C</Hint>
              <input type="number" min={-10} max={50} className="numerals" style={{ ...inputStyle, width: "100%", maxWidth: 80 }}
                value={form.heat_threshold_c}
                onChange={(e) => patch("athlete", { heat_threshold_c: e.target.value === "" ? "" : Number(e.target.value) })} />
            </label>
          </div>
        </div>
      </Block>

      {sectionField("about_me")}
    </>
  );

  const goalsPanel = form && (
    <>
      <Block>
        <Eyebrow>goals · when no race is active</Eyebrow>
        <Hint style={{ marginTop: 0, marginBottom: 12 }}>
          what the coach trains you toward between races{hints ? " (config/goals.json)" : ""} · the volume band also
          sets the weekly targets of the rolling 12-week window, for any week the coach hasn't planned
        </Hint>
        {goalsError && (
          <p style={{ fontSize: 11.5, color: "var(--ember)", marginBottom: 10 }}>{goalsError}</p>
        )}
        <div className="settings-grid">
          <label style={{ gridColumn: "1 / -1" }}>
            <Hint style={{ marginTop: 0, marginBottom: 4 }}>event class</Hint>
            <input style={{ ...inputStyle, width: "100%" }} maxLength={200} value={form.goals.event_class}
              placeholder="e.g. 100 mi mountain race"
              onChange={(e) => patch("goals", { goals: { ...form.goals, event_class: e.target.value } })} />
          </label>
          <label>
            <Hint style={{ marginTop: 0, marginBottom: 4 }}>horizon</Hint>
            <input style={{ ...inputStyle, width: "100%" }} maxLength={200} value={form.goals.horizon}
              placeholder="e.g. next A-race ~Aug 2027"
              onChange={(e) => patch("goals", { goals: { ...form.goals, horizon: e.target.value } })} />
          </label>
          <label>
            <Hint style={{ marginTop: 0, marginBottom: 4 }}>phase</Hint>
            <select style={{ ...inputStyle, width: "100%" }} value={form.goals.phase}
              onChange={(e) => patch("goals", { goals: { ...form.goals, phase: e.target.value } })}>
              {GOAL_PHASES.map((ph) => (
                <option key={ph} value={ph}>{ph.replace(/_/g, " ")}</option>
              ))}
            </select>
          </label>
          <BandRow
            label="weekly miles" hint="low–high band the coach plans inside"
            value={form.goals.weekly_volume_band.dist_mi}
            onChange={(next) => patch("goals", { goals: { ...form.goals, weekly_volume_band: { ...form.goals.weekly_volume_band, dist_mi: next } } })}
          />
          <BandRow
            label="weekly vert (ft)" hint="its midpoint is the rolling window's target" step={100}
            value={form.goals.weekly_volume_band.vert_ft}
            onChange={(next) => patch("goals", { goals: { ...form.goals, weekly_volume_band: { ...form.goals.weekly_volume_band, vert_ft: next } } })}
          />
        </div>
        <div style={{ marginTop: 14 }}>
          <Hint style={{ marginTop: 0, marginBottom: 4 }}>goals notes</Hint>
          <AutoGrowArea
            value={form.goals.notes} minHeight={64} maxLength={2000}
            placeholder="injuries and their reassessment dates, why this phase, anything that caps the week"
            onChange={(v) => patch("goals", { goals: { ...form.goals, notes: v } })}
            aria-label="goals notes"
          />
          <Hint>sent to the coach verbatim in place of the race paragraph</Hint>
        </div>
      </Block>

      <Block>
        <Eyebrow>training philosophy</Eyebrow>
        <input style={{ ...inputStyle, width: "100%" }} value={form.training_philosophy} aria-label="training philosophy"
          onChange={(e) => patch("goals", { training_philosophy: e.target.value })} />
      </Block>

      {sectionField("training_preferences")}
    </>
  );

  const noteCard = (t: TemporaryContextItem, expired: boolean) => {
    if (!form) return null;
    const i = form.temporary.findIndex((x) => x.id === t.id);
    return (
      <div key={t.id} style={{
        border: "1px solid var(--edge)", borderLeft: `2px solid ${expired ? "var(--edge-bright)" : "var(--lamp)"}`,
        padding: "10px 12px 12px", opacity: expired ? 0.6 : 1, background: "var(--night-deep)",
      }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 8 }}>
          <span className="eyebrow" style={{ fontSize: 8.5, color: "var(--mist-mute)" }}>until</span>
          <input
            type="date" value={t.expires} className="numerals"
            onChange={(e) => patch("notes", { temporary: form.temporary.map((x) => x.id === t.id ? { ...x, expires: e.target.value } : x) })}
            style={{ ...inputStyle, fontSize: 11, padding: "3px 7px", colorScheme: "dark" }}
            aria-label={`temporary note ${i + 1} expiry`}
          />
          {t.source === "agent" && (
            <span className="eyebrow" style={{ fontSize: 8, border: "1px dashed var(--edge-bright)", padding: "2px 6px", color: "var(--lamp)" }}>agent</span>
          )}
          {expired && (
            <span className="eyebrow" style={{ fontSize: 8, color: "var(--ember)" }}>expired</span>
          )}
          <button className="chip" style={{ fontSize: 9, padding: "2px 8px", marginLeft: "auto" }}
            onClick={() => patch("notes", { temporary: form.temporary.filter((x) => x.id !== t.id) })}>
            delete
          </button>
        </div>
        <AutoGrowArea
          value={t.text} minHeight={40} maxLength={2000}
          onChange={(v) => patch("notes", { temporary: form.temporary.map((x) => x.id === t.id ? { ...x, text: v } : x) })}
          style={{ border: "1px solid var(--edge)", fontSize: 12 }}
          aria-label={`temporary note ${i + 1} text`}
        />
      </div>
    );
  };

  const activeNotes = form ? form.temporary.filter((t) => t.expires >= today) : [];
  const expiredNotes = form ? form.temporary.filter((t) => t.expires < today) : [];
  const notesPanel = form && (
    <>
      <Block>
        <Hint style={{ marginTop: 0, marginBottom: 12 }}>
          expired notes are ignored by the coach but kept here until you delete them
        </Hint>
        {/* add card first: adding is the common case */}
        <div style={{ border: "1px dashed var(--edge-bright)", padding: "10px 12px 12px", marginBottom: 18 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 8 }}>
            <span className="eyebrow" style={{ fontSize: 8.5, color: "var(--mist-mute)" }}>new note · until</span>
            <input
              type="date" value={newNote.expires} className="numerals"
              onChange={(e) => setNewNote((n) => ({ ...n, expires: e.target.value }))}
              style={{ ...inputStyle, fontSize: 11, padding: "3px 7px", colorScheme: "dark" }}
              aria-label="new note expiry"
            />
            <button className="chip" style={{ fontSize: 9, padding: "2px 10px", marginLeft: "auto" }} onClick={addNote}
              disabled={!newNote.text.trim() || !newNote.expires}
              title={!newNote.expires ? "pick an end date first" : undefined}>add</button>
          </div>
          <AutoGrowArea
            value={newNote.text} minHeight={40} maxLength={2000}
            onChange={(v) => { setSavedNote(null); setNewNote((n) => ({ ...n, text: v })); }}
            placeholder="e.g. travel, a niggle, a schedule change…"
            style={{ border: "1px solid var(--edge)", fontSize: 12 }}
            aria-label="new note text"
          />
        </div>
        <Eyebrow>in force · {activeNotes.length}</Eyebrow>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {activeNotes.length === 0 && (
            <span style={{ fontSize: 12, color: "var(--mist-mute)" }}>none right now</span>
          )}
          {activeNotes.map((t) => noteCard(t, false))}
        </div>
      </Block>
      {expiredNotes.length > 0 && (
        <Block>
          <Eyebrow>expired · {expiredNotes.length}</Eyebrow>
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {expiredNotes.map((t) => noteCard(t, true))}
          </div>
        </Block>
      )}
    </>
  );

  const calendarPanel = form && (
    <>
      <Block>
        <Eyebrow>calendars</Eyebrow>
        <Hint style={{ marginTop: 0 }}>
          which of your Google calendars the coach reads · the calendar re-syncs when you save ·{" "}
          <button type="button" className="today-link" style={{ fontSize: "inherit", minHeight: 0 }}
            onClick={() => selectTab("connections")}>connection status</button>
        </Hint>
        <div role="group" aria-label="calendars the coach reads" style={{ display: "grid", gap: 6, marginTop: 10 }}>
          {calendarRows.map((cal) => {
            const on = calendarIsOn(cal, form.calendar_ids);
            const last = on && onCount === 1;
            return (
              <label key={cal.id} className="cal-toggle" title={cal.id}>
                <input type="checkbox" checked={on} disabled={!!calendarError || last}
                  onChange={() => toggleCalendar(cal)} />
                <span className="cal-toggle-name">{cal.name}</span>
                {cal.primary && <span className="cal-toggle-tag">yours</span>}
                {cal.unlisted && <span className="cal-toggle-tag">not in your account's list</span>}
                {last && <span className="cal-toggle-tag">at least one stays on</span>}
              </label>
            );
          })}
        </div>
        {!accountCalendars && (
          <Hint>resync once to list the rest of your account's calendars here</Hint>
        )}
      </Block>

      <Block>
        <Eyebrow>calendar markers</Eyebrow>
        <Hint style={{ marginTop: 0 }}>single words that mark childcare days when they appear in an event title · the calendar re-syncs when you save</Hint>
        {calendarError && <div style={{ marginTop: 8 }}>{profileBroken}</div>}
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10, alignItems: "center" }}>
          {form.childcare_markers.map((mk) => (
            <button key={mk} className="chip" style={{ fontSize: 10, textTransform: "none" }} title="remove"
              disabled={!!calendarError}
              onClick={() => patch("calendar", { childcare_markers: form.childcare_markers.filter((x) => x !== mk) })}>
              {mk} ×
            </button>
          ))}
          <input
            placeholder="add marker…" value={newMarker} disabled={!!calendarError}
            onChange={(e) => { setNewMarker(e.target.value); setMarkerHint(null); }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && newMarker.trim()) {
                const mk = newMarker.trim().toLowerCase();
                if (/\s/.test(mk)) {
                  // the classifier matches markers against single words of the
                  // title — a spaced marker would save fine and match nothing
                  setMarkerHint("single words only — the sync matches each word of the event title");
                  return;
                }
                if (!form.childcare_markers.includes(mk)) patch("calendar", { childcare_markers: [...form.childcare_markers, mk] });
                setNewMarker("");
              }
            }}
            style={{ ...inputStyle, width: 130, fontSize: 11, padding: "4px 8px" }}
            aria-label="add childcare marker"
          />
          {markerHint && <span style={{ fontSize: 10.5, color: "var(--ember)" }}>{markerHint}</span>}
        </div>
      </Block>

      {Object.keys(form.calendar_keywords).length > 0 && (
        <Block>
          <Eyebrow>calendar keywords</Eyebrow>
          <Hint style={{ marginTop: 0 }}>title keywords that classify events (per classification) · the calendar re-syncs when you save</Hint>
          {Object.entries(form.calendar_keywords).map(([cls, words]) => (
            <div key={cls} style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10, alignItems: "center" }}>
              <span className="eyebrow" style={{ fontSize: 9, color: "var(--mist-dim)", width: 90, flexShrink: 0 }}>{cls}</span>
              {words.map((w) => (
                <button key={w} className="chip" style={{ fontSize: 10, textTransform: "none" }} title="remove"
                  disabled={!!calendarError}
                  onClick={() => patch("calendar", { calendar_keywords: { ...form.calendar_keywords, [cls]: words.filter((x) => x !== w) } })}>
                  {w} ×
                </button>
              ))}
              <input
                placeholder="add…" value={newKeyword[cls] ?? ""} disabled={!!calendarError}
                onChange={(e) => setNewKeyword((k) => ({ ...k, [cls]: e.target.value }))}
                onKeyDown={(e) => {
                  const v = (newKeyword[cls] ?? "").trim().toLowerCase();
                  if (e.key === "Enter" && v) {
                    if (!words.includes(v)) patch("calendar", { calendar_keywords: { ...form.calendar_keywords, [cls]: [...words, v] } });
                    setNewKeyword((k) => ({ ...k, [cls]: "" }));
                  }
                }}
                style={{ ...inputStyle, width: 100, fontSize: 11, padding: "4px 8px" }}
                aria-label={`add ${cls} keyword`}
              />
            </div>
          ))}
        </Block>
      )}

      {sectionField("calendar_conventions")}
    </>
  );

  const formPanel = tab === "athlete" ? athletePanel
    : tab === "goals" ? goalsPanel
    : tab === "notes" ? notesPanel
    : tab === "calendar" ? calendarPanel
    : null;

  const unsavedList = SETTINGS_TABS.filter((t) => unsavedTabs.has(t)).map((t) => SETTINGS_TAB_LABEL[t]);
  const showBar = !!form && (hasUnsaved || saving || !!saveError || !!savedNote);
  const barText = saveError ?? (hasUnsaved
    ? `unsaved changes · ${unsavedList.join(", ")}`
    : savedNote ? "saved ✓" : "");

  return (
    <section className="settings" aria-labelledby="settings-title">
      <div className="settings-head">
        <button type="button" className="today-link" onClick={() => { leave(); }}>← Back</button>
        <h1 id="settings-title" ref={headingRef} tabIndex={-1} className="today-headline" style={{ outline: "none" }}>Settings</h1>
        <p className="settings-lede">What the coach knows about you, and where its data comes from.</p>
      </div>

      <div className="settings-body">
        <div role="tablist" aria-label="settings sections" aria-orientation={narrow ? "horizontal" : "vertical"} className="settings-tabs">
          {SETTINGS_TABS.map((t, i) => (
            <button
              key={t}
              ref={(el) => { tabRefs.current[t] = el; }}
              type="button"
              role="tab"
              id={`settings-tab-${t}`}
              aria-selected={tab === t}
              aria-controls={tab === t ? `settings-panel-${t}` : undefined}
              tabIndex={tab === t ? 0 : -1}
              className={"settings-tab" + (tab === t ? " active" : "")}
              onClick={() => selectTab(t)}
              onKeyDown={(e) => onTabKey(e, i)}
            >
              {SETTINGS_TAB_LABEL[t]}
              {unsavedTabs.has(t) && <><span className="settings-dot" aria-hidden /><span className="visually-hidden"> · unsaved</span></>}
            </button>
          ))}
        </div>

        <div role="tabpanel" id={`settings-panel-${tab}`} aria-labelledby={`settings-tab-${tab}`} className="settings-panel">
          <h2 className="display settings-panel-title">{SETTINGS_TAB_LABEL[tab]}</h2>
          {TAB_BLURB[tab] && <p className="settings-lede">{TAB_BLURB[tab]}</p>}
          {tab === "connections" ? (
            <ConnectionsPanel focus={route.focus} onSelectTab={selectTab} />
          ) : !form ? (
            <p style={{ fontSize: 12.5, color: loadError ? "var(--ember)" : "var(--mist-mute)", padding: "12px 0" }}>
              {loadError ?? "loading…"}
            </p>
          ) : (
            // nothing is editable while a save (and its calendar sync) is in
            // flight — an edit made then would be overwritten by the read-back
            <fieldset disabled={saving} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
              {formPanel}
            </fieldset>
          )}
        </div>
      </div>

      {gated && (
        <AccountSection confirmLeave={() => {
          signingOutRef.current = guardRef.current?.() ?? true;
          return signingOutRef.current;
        }} />
      )}

      {/* always mounted, so what a save says is announced */}
      <span role="status" className="visually-hidden">{barText}</span>
      {showBar && (
        <div className="settings-savebar" role="region" aria-label="save settings">
          <span aria-hidden style={{ marginRight: "auto", fontSize: 12, minWidth: 0,
            color: saveError ? "var(--ember)" : savedNote && !hasUnsaved ? "var(--pine)" : "var(--mist-dim)" }}>
            {barText}
          </span>
          {hasUnsaved && (
            <button className="chip" onClick={discard} disabled={saving} style={{ fontSize: 10 }}>discard</button>
          )}
          <button
            // aria-disabled, not disabled: a disabled button drops keyboard
            // focus to <body> the moment it is pressed (save() returns early)
            className="chip" onClick={save} aria-disabled={saving || !form || !hasUnsaved}
            style={{
              fontSize: 10, padding: "5px 16px",
              background: saving || !hasUnsaved ? "transparent" : "var(--lamp)",
              borderColor: "var(--lamp)",
              color: saving || !hasUnsaved ? "var(--lamp)" : "var(--night)",
              cursor: saving ? "wait" : !hasUnsaved ? "default" : undefined,
            }}
          >
            {syncingCalendar ? "syncing calendar…" : saving ? "saving…" : "save"}
          </button>
        </div>
      )}
    </section>
  );
}
