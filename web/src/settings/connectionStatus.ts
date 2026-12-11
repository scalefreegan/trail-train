import { CALENDAR_STALE_DAYS, dayDiff, localDay, type RecoveryStanding } from "../today/standing.ts";

/* ------------------------------------------------------------------ */
/*  Where each connection stands, for the settings page's Connections  */
/*  tab. Pure, so the rules are tested once (scripts/                  */
/*  connection-status.test.mjs) and the cards only render them.        */
/*                                                                    */
/*  One freshness rule for every source: a snapshot synced             */
/*  SYNC_STALE_DAYS calendar days ago or more is stale — the rule the  */
/*  today view already holds the calendar to. The ring has one more:   */
/*  it can sync fine and still have recorded nothing (the today        */
/*  view's recovery standing), which is stale too.                     */
/* ------------------------------------------------------------------ */

export const SYNC_STALE_DAYS = CALENDAR_STALE_DAYS;

export type ConnectionState =
  /** the snapshot has not answered yet */
  | "loading"
  /** never set up: there is no snapshot, or an empty one */
  | "missing"
  /** this source's step failed in the last resync (this session) */
  | "failed"
  /** set up, but the data is old */
  | "stale"
  | "ok";

export type ConnectionStatus = {
  state: ConnectionState;
  /** when the snapshot was written; null when there is none or it has no date */
  syncedAt: Date | null;
  /** whole calendar days since syncedAt */
  ageDays: number | null;
  /** one sentence on what is wrong, for every state but ok and loading */
  problem: string | null;
};

export type ConnectionInput = {
  loading: boolean;
  /** the snapshot exists and holds something */
  present: boolean;
  syncedAt: Date | null;
  /** the resync step(s) for this source errored this session */
  failed: boolean;
  /** the ring's own recovery read, when this is the ring */
  recovery?: RecoveryStanding;
  now: Date;
};

export function connectionStatus(input: ConnectionInput): ConnectionStatus {
  const { loading, present, failed, recovery, now } = input;
  const syncedAt = input.syncedAt && !Number.isNaN(input.syncedAt.getTime()) ? input.syncedAt : null;
  const ageDays = syncedAt ? dayDiff(localDay(syncedAt), localDay(now)) : null;
  const base = { syncedAt, ageDays };

  if (failed) {
    return { ...base, state: "failed", problem: "The last resync could not reach it, so what you see is from before." };
  }
  if (loading && !present) return { ...base, state: "loading", problem: null };
  if (!present) return { ...base, state: "missing", problem: "Not set up yet. The coach works without it." };
  if (ageDays == null) {
    return { ...base, state: "stale", problem: "The snapshot has no sync date, so there is no telling whether it is current." };
  }
  if (ageDays >= SYNC_STALE_DAYS) {
    return { ...base, state: "stale", problem: `Last synced ${ageDays} days ago.` };
  }
  if (recovery?.state === "stale") {
    return {
      ...base, state: "stale",
      problem: recovery.daysAgo != null
        ? `Synced, but the ring has recorded nothing for ${recovery.daysAgo} days.`
        : "Synced, but the ring has recorded no nights.",
    };
  }
  return { ...base, state: "ok", problem: null };
}
