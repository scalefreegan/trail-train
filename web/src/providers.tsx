// Context providers, split from data.ts so that file can export hooks and
// helpers without breaking react-refresh (fast refresh needs component-only
// files). All contexts + hooks live in data.ts; the components live here.

import { useCallback, useEffect, useMemo, useState } from "react";
import { useTheme } from "./themes/useTheme";
import {
  RefreshContext, useRefresh, type RefreshStep, type StepStatus, type RefreshCtx,
  UnitsContext, useUnits, type System, type UnitsCtx,
  StravaContext, type StravaCtx, type Activity, type CrossActivity,
  OuraContext, type OuraCtx, type OuraRaw,
  PersistentStateContext, type PersistentState,
  useBlockConfig,
} from "./data";
import { ALLOWANCE_USED_UP } from "./account/gateContract";
import { checkSession } from "./account/signedOut";
import { cacheGet, cachePutBounded } from "./race/offlineCache";

/* ------------------------------------------------------------------ */
/*  Refresh — drives the "resync everything" pulse                     */
/* ------------------------------------------------------------------ */

type RefreshEventPayload = {
  id?: string;
  status?: string;
  label?: string;
  line?: string;
  ok?: boolean;
};

export function RefreshProvider({ children }: { children: React.ReactNode }) {
  const { system } = useUnits();
  const [key, setKey] = useState(0);
  const [syncing, setSyncing] = useState(false);
  // null until a resync on this page finishes: the top bar's "synced …" is
  // the Strava snapshot's own time, and with no snapshot it must not invent one
  const [lastSync, setLastSync] = useState<number | null>(null);
  const [status, setStatus] = useState<Partial<Record<RefreshStep, StepStatus>>>({});
  const [currentStep, setCurrentStep] = useState<RefreshStep | null>(null);
  const [lastLog, setLastLog] = useState("");
  const [allowanceNote, setAllowanceNote] = useState<string | null>(null);
  const [refusedNote, setRefusedNote] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (syncing) return;
    setSyncing(true);
    setStatus({ strava: "pending", streams: "pending", oura: "pending", gcal: "pending", coach: "pending" });
    setCurrentStep(null);
    setLastLog("");
    setAllowanceNote(null);
    setRefusedNote(null);

    try {
      const res = await fetch("/api/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // the coach step generates its readout in the dashboard's units
        body: JSON.stringify({ units: system }),
      });
      // refused before anything ran (a friend's storage full, a sync already
      // running): the server's own sentence, not a silent "pending" forever
      if (!res.ok) {
        const body: unknown = await res.json().catch(() => null);
        const said = (body as { error?: unknown } | null)?.error;
        const why = typeof said === "string" && said ? said : `the server answered ${res.status}`;
        setRefusedNote(why);
        setLastLog(`resync refused: ${why}`);
        setStatus({});
        return;
      }
      if (!res.body) throw new Error("no body");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      const parseEvent = (block: string) => {
        const lines = block.split("\n");
        let evt = "message", data = "";
        for (const l of lines) {
          if (l.startsWith("event:")) evt = l.slice(6).trim();
          else if (l.startsWith("data:")) data += l.slice(5).trim();
        }
        if (!data) return;
        let payload: RefreshEventPayload;
        try { payload = JSON.parse(data); } catch { return; }
        if (evt === "step") {
          const s = payload.id as RefreshStep;
          if (payload.status === "start") {
            setCurrentStep(s);
            setStatus((prev) => ({ ...prev, [s]: "running" }));
            setLastLog(payload.label || `running ${s}`);
          } else if (payload.status === "done") {
            setStatus((prev) => ({ ...prev, [s]: "done" }));
          } else if (payload.status === "error") {
            setStatus((prev) => ({ ...prev, [s]: "error" }));
          }
        } else if (evt === "log") {
          setLastLog(payload.line ?? "");
          // the coach script's own error line; it would otherwise be gone
          // with the sync's progress text
          if (payload.line?.includes(ALLOWANCE_USED_UP)) setAllowanceNote(ALLOWANCE_USED_UP);
        } else if (evt === "done") {
          if (payload.ok) setLastSync(Date.now());
          setCurrentStep(null);
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          parseEvent(block);
        }
      }
    } catch (e) {
      setLastLog(`error: ${(e as Error).message}`);
      // a stream the gate cut (the session ended under it) is a sign-in
      checkSession();
    } finally {
      // bump key so subscribers refetch /strava.json etc
      setKey((k) => k + 1);
      setSyncing(false);
    }
  }, [syncing, system]);

  // The pulse without the sync: every snapshot hook is keyed on `key`, so a
  // bump is all it takes to make the whole dashboard re-read its files. The
  // race switcher uses it — a different race means different race/course/
  // nutrition files, and nothing at all about Strava, Oura or the calendar.
  const reload = useCallback(() => setKey((k) => k + 1), []);

  const value = useMemo<RefreshCtx>(() => ({
    key, syncing, lastSync, status, currentStep, lastLog, allowanceNote, refusedNote, refresh, reload,
  }), [key, syncing, lastSync, status, currentStep, lastLog, allowanceNote, refusedNote, refresh, reload]);

  return <RefreshContext.Provider value={value}>{children}</RefreshContext.Provider>;
}

/* ------------------------------------------------------------------ */
/*  Units — imperial / metric toggle                                   */
/* ------------------------------------------------------------------ */

const MI_TO_KM = 1.609344;
const FT_TO_M = 0.3048;

export function UnitsProvider({ children }: { children: React.ReactNode }) {
  const [system, setSystem] = useState<System>(() =>
    (typeof localStorage !== "undefined" && (localStorage.getItem("units") as System)) || "metric"
  );
  const toggle = useCallback(() => {
    setSystem((s) => {
      const next = s === "imperial" ? "metric" : "imperial";
      try { localStorage.setItem("units", next); } catch { /* private mode — preference just won't persist */ }
      return next;
    });
  }, []);

  const value = useMemo<UnitsCtx>(() => {
    const metric = system === "metric";
    const distVal = (mi: number) => (metric ? mi * MI_TO_KM : mi);
    const elevVal = (ft: number) => (metric ? ft * FT_TO_M : ft);
    return {
      system,
      toggle,
      distVal,
      elevVal,
      distUnit: metric ? "km" : "mi",
      elevUnit: metric ? "m" : "ft",
      paceUnit: metric ? "/km" : "/mi",
      tempUnit: metric ? "°C" : "°F",
      temp: (f) => String(Math.round(metric ? (f - 32) * 5 / 9 : f)),
      // D4: a render before the data these come from has loaded (e.g. the
      // moment right after a reload, before /api/race/active answers) can
      // pass `undefined` here. In METRIC mode `undefined * MI_TO_KM` is NaN,
      // and NaN.toLocaleString() harmlessly prints "NaN" — but in IMPERIAL
      // mode distVal returns `undefined` untouched, and undefined has no
      // .toLocaleString, which threw and white-screened the whole app. That
      // white screen is what read as "the units toggle doesn't survive a
      // reload": the toggle persisted fine, imperial mode just couldn't
      // render the very first frame. Both modes now render "0" for that one
      // frame instead of one of them crashing.
      dist: (mi, digits = 1) => {
        const v = distVal(mi);
        return Number.isFinite(v)
          ? v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })
          : "0";
      },
      elev: (ft) => {
        const v = elevVal(ft);
        return Number.isFinite(v) ? Math.round(v).toLocaleString("en-US") : "0";
      },
      paceFmt: (sec, mi) => {
        if (!mi || !Number.isFinite(sec)) return "—";
        const distanceUnits = metric ? mi * MI_TO_KM : mi;
        // round to whole seconds FIRST — independent floor/round yields "9:60"
        const t = Math.max(0, Math.round(sec / distanceUnits));
        const m = Math.floor(t / 60);
        const s = t - m * 60;
        return `${m}:${s.toString().padStart(2, "0")}`;
      },
    };
  }, [system, toggle]);

  return <UnitsContext.Provider value={value}>{children}</UnitsContext.Provider>;
}

/* ------------------------------------------------------------------ */
/*  Strava — loads /strava.json snapshot                               */
/* ------------------------------------------------------------------ */

const M_PER_MI = 1609.344;
const M_PER_FT = 0.3048;

type StravaRaw = {
  fetched_at: string;
  window: { start: string; end: string };
  totals: { distance_km: number; elevation_m: number; moving_s: number; count: number };
  activities: Array<{
    id: string;
    date: string;
    start_time_local?: string | null;
    title: string;
    sport: string;
    type: Activity["type"];
    distance_m: number;
    elevation_m: number;
    moving_s: number;
    avg_hr: number | null;
    rpe: number;
    strava_url: string;
    weather?: {
      temp_min_c: number;
      temp_max_c: number;
      temp_avg_c: number;
      apparent_avg_c: number | null;
      humidity_avg: number | null;
    } | null;
  }>;
};

type CrossRaw = {
  fetched_at: string;
  activities: Array<{
    id: string;
    date: string;
    start_time_local?: string | null;
    title: string;
    sport: string;
    distance_m: number;
    elevation_m: number;
    moving_s: number;
    avg_hr: number | null;
    strava_url: string;
  }>;
};

function weekIndex(date: string, blockStart: string) {
  const d = new Date(date).getTime();
  const s = new Date(blockStart + "T00:00:00").getTime();
  const days = Math.floor((d - s) / 86400000);
  return Math.floor(days / 7) + 1; // 1-indexed
}

type StravaFetch = { loading: boolean; error: string | null; data: StravaRaw | null };

/** Not namespaced by slug (unlike offlineCache.ts's course/crew-base/
    nutrition/race-active keys): /strava.json is the athlete's own training
    history, the same file regardless of which race is on screen. */
const STRAVA_CACHE_KEY = "strava";

/** cachePutBounded's fallback for /strava.json (v2 review ui2 #1): the raw
    snapshot is the one payload here big enough to blow localStorage's quota
    on its own — years of activities, each carrying a title, a Strava URL and
    an optional weather object. The offline race-day projection only ever
    reads distance/elevation/moving-time/heart-rate/date off each activity
    (fitPacing, in pacing.ts) — everything else exists for the dashboard's
    training log and weekly chart, which this offline path does not render.
    So the fallback drops each activity's `weather` (its bulkiest optional
    field) rather than dropping activities themselves: every consumer of
    useStrava() still gets every run offline, just without the temperature
    chip on the oldest ones. */
function reduceStravaForOffline(raw: StravaRaw): StravaRaw {
  return { ...raw, activities: raw.activities.map((a) => ({ ...a, weather: null })) };
}

export function StravaProvider({ children }: { children: React.ReactNode }) {
  const { key: refreshKey } = useRefresh();
  const { blockStart, totalWeeks } = useBlockConfig();
  const [fetchState, setFetchState] = useState<StravaFetch>({ loading: true, error: null, data: null });
  const [crossData, setCrossData] = useState<CrossRaw | null>(null);
  const [crossError, setCrossError] = useState<string | null>(null);
  const [crossLoading, setCrossLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetch(`/strava.json?t=${Date.now()}`)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<StravaRaw>;
      })
      .then((d) => {
        if (cancelled) return;
        cachePutBounded(STRAVA_CACHE_KEY, d, () => reduceStravaForOffline(d));
        setFetchState({ loading: false, error: null, data: d });
      })
      .catch((e) => {
        if (cancelled) return;
        setFetchState((s) => {
          // A failure mid-session (a real error, not the first load) keeps
          // whatever is already showing — same rule as every other snapshot
          // hook. Only a NEVER-loaded state (s.data null: the first fetch of
          // this session, which is exactly what a reload with the laptop
          // gone produces) falls back to the offline cache.
          if (s.data) return { loading: false, error: String(e.message || e), data: s.data };
          const cached = cacheGet<StravaRaw>(STRAVA_CACHE_KEY);
          return cached
            ? { loading: false, error: `${String(e.message || e)} — showing the last saved copy`, data: cached }
            : { loading: false, error: String(e.message || e), data: null };
        });
      });
    // optional snapshot — absent until the next sync:strava writes it. Only a
    // 404 is the soft "not synced yet" path; anything else (5xx, network,
    // malformed JSON) is a real error the UI must be able to distinguish.
    fetch(`/cross-train.json?t=${Date.now()}`)
      .then(async (r) => {
        if (r.status === 404) {
          if (!cancelled) { setCrossData(null); setCrossError(null); }
          return;
        }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = (await r.json()) as CrossRaw;
        if (!cancelled) { setCrossData(d); setCrossError(null); }
      })
      .catch((e) => { if (!cancelled) setCrossError(String((e as Error).message || e)); })
      .finally(() => { if (!cancelled) setCrossLoading(false); });
    return () => { cancelled = true; };
  }, [refreshKey]);

  const value = useMemo<StravaCtx>(() => {
    const { loading, error, data } = fetchState;
    const cToF = (c: number) => Math.round(c * 9 / 5 + 32);
    const activities: Activity[] = (data?.activities ?? []).map((a) => ({
      id: a.id,
      date: a.date,
      start_time_local: a.start_time_local ?? null,
      title: a.title,
      type: a.type,
      distance_mi: a.distance_m / M_PER_MI,
      elevation_ft: a.elevation_m / M_PER_FT,
      moving_s: a.moving_s,
      avg_hr: a.avg_hr ?? null,
      rpe: Math.max(1, Math.min(5, Math.round(a.rpe))) as Activity["rpe"],
      strava_url: a.strava_url,
      temp_max_f: a.weather?.temp_max_c != null ? cToF(a.weather.temp_max_c) : null,
      temp_avg_f: a.weather?.temp_avg_c != null ? cToF(a.weather.temp_avg_c) : null,
      apparent_avg_f: a.weather?.apparent_avg_c != null ? cToF(a.weather.apparent_avg_c) : null,
      humidity_avg: a.weather?.humidity_avg ?? null,
    }));

    const weekly: { wk: number; dist_mi: number; elev_ft: number; sessions: number }[] =
      Array.from({ length: totalWeeks }, (_, i) => ({
        wk: i + 1, dist_mi: 0, elev_ft: 0, sessions: 0,
      }));
    for (const a of activities) {
      const w = weekIndex(a.date, blockStart);
      if (w >= 1 && w <= totalWeeks) {
        weekly[w - 1].dist_mi += a.distance_mi;
        weekly[w - 1].elev_ft += a.elevation_ft;
        weekly[w - 1].sessions += 1;
      }
    }
    const today = new Date();
    const cw = Math.max(1, Math.min(totalWeeks, weekIndex(today.toISOString(), blockStart)));

    // deliberately NOT folded into activities/weekly — metrics stay run-only
    const cross: CrossActivity[] = (crossData?.activities ?? []).map((a) => ({
      id: a.id,
      date: a.date,
      start_time_local: a.start_time_local ?? null,
      title: a.title,
      sport: a.sport,
      distance_mi: a.distance_m / M_PER_MI,
      elevation_ft: a.elevation_m / M_PER_FT,
      moving_s: a.moving_s,
      avg_hr: a.avg_hr ?? null,
      strava_url: a.strava_url,
    }));

    return {
      loading, error,
      fetchedAt: data ? new Date(data.fetched_at) : null,
      activities, cross, crossError, crossLoading, crossSynced: crossData !== null,
      weekly, currentWeek: cw,
    };
  }, [fetchState, crossData, crossError, crossLoading, blockStart, totalWeeks]);

  return <StravaContext.Provider value={value}>{children}</StravaContext.Provider>;
}

/* ------------------------------------------------------------------ */
/*  Oura — loads /oura.json snapshot                                   */
/* ------------------------------------------------------------------ */

type OuraFetch = { loading: boolean; error: string | null; data: OuraRaw | null };

export function OuraProvider({ children }: { children: React.ReactNode }) {
  const { key: refreshKey } = useRefresh();
  const [fetchState, setFetchState] = useState<OuraFetch>({ loading: true, error: null, data: null });

  useEffect(() => {
    let cancelled = false;
    fetch(`/oura.json?t=${Date.now()}`)
      .then((r) => (r.ok ? (r.json() as Promise<OuraRaw>) : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => { if (!cancelled) setFetchState({ loading: false, error: null, data: d }); })
      .catch((e) => {
        if (!cancelled) setFetchState((s) => ({ loading: false, error: String(e.message || e), data: s.data }));
      });
    return () => { cancelled = true; };
  }, [refreshKey]);

  const value = useMemo<OuraCtx>(() => {
    const { loading, error, data } = fetchState;
    const days = (data?.days ?? []).slice().sort((a, b) => b.day.localeCompare(a.day));
    return {
      loading,
      error,
      connected: !!data && days.length > 0,
      fetchedAt: data ? new Date(data.fetched_at) : null,
      days,
      latest: days[0] ?? null,
      summary: data?.summary ?? {},
    };
  }, [fetchState]);

  return <OuraContext.Provider value={value}>{children}</OuraContext.Provider>;
}

/* ------------------------------------------------------------------ */
/*  Persistent state — loads /state.json once, shared via context      */
/* ------------------------------------------------------------------ */

export function StateProvider({ children }: { children: React.ReactNode }) {
  const { key: refreshKey } = useRefresh();
  const [data, setData] = useState<PersistentState | null>(null);
  const [missing, setMissing] = useState(false);
  // bumped after a settings save — refetches only /state.json, without the
  // full resync a useRefresh() bump would trigger
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    fetch(`/state.json?t=${Date.now()}`)
      .then((r) => {
        // not written yet (a new person's root): missing, which is no failure
        if (r.status === 404) return null;
        return r.ok ? r.json() : Promise.reject(new Error(`status ${r.status}`));
      })
      .then((d) => {
        if (d === null) { setMissing(true); return; }
        setData(d); setMissing(false);
      })
      .catch((e) => {
        console.warn(`[state] /state.json fetch failed: ${(e as Error).message}`);
        setMissing(true);
      });
  }, [refreshKey, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const value = useMemo(() => ({ data, missing, reload }), [data, missing, reload]);
  return <PersistentStateContext.Provider value={value}>{children}</PersistentStateContext.Provider>;
}

/* ------------------------------------------------------------------ */
/*  Race theme — the race on screen wears its own palette (PRD §7)     */
/* ------------------------------------------------------------------ */

/**
 * Renders nothing; applies the viewed race's `visual` to :root. A leaf, not
 * a provider, so a theme swap costs eighteen setProperty calls and no
 * re-render. Mount it once, anywhere inside RefreshProvider.
 */
export function RaceTheme() {
  useTheme();
  return null;
}
