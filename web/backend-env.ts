// Two of the backend environment variables the accounts gate sets
// (docs/PRD-accounts.md, "Backend environment") that web/vite.config.ts reads
// itself rather than through scripts/. They live in their own file only so
// the parsing can be unit-tested: scripts/backend-env.test.mjs imports this
// file directly, and vite.config.ts cannot be imported outside vite. Pure on
// purpose — the caller passes the raw value and prints any warning.

/** The port the app has always been pinned to (see `server` in vite.config.ts). */
export const DEFAULT_PORT = 38100

/**
 * TRAIL_PORT: the port vite listens on. The gate owns 38100 and starts each
 * person's backend on a port of its own; unset, it is 38100 as before.
 * Anything but a whole number from 1 to 65535 is ignored with a warning — a
 * typo must not become a different, silently chosen port, and strictPort
 * still makes a taken one fail loudly.
 */
export function parsePort(raw: string | undefined): { port: number; warning: string | null } {
  const spec = (raw ?? '').trim()
  if (!spec) return { port: DEFAULT_PORT, warning: null }
  const n = /^\d+$/.test(spec) ? Number(spec) : NaN
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return { port: n, warning: null }
  return {
    port: DEFAULT_PORT,
    warning: `[dev-api] ignoring TRAIL_PORT="${spec}" — it must be a whole number from 1 to 65535; using ${DEFAULT_PORT}`,
  }
}

/**
 * TRAIL_GATED: true when this backend runs behind the gate, so the UI can
 * offer "Connect" buttons and an account menu instead of terminal
 * instructions nobody reaching it over the tailnet can follow. Exactly "1",
 * like TRAIL_FAKE_SYNC; anything else is today's ungated app.
 */
export function parseGated(raw: string | undefined): boolean {
  return (raw ?? '').trim() === '1'
}
