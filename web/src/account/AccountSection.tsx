import { useState } from "react";
import { allowanceLabel } from "./gateContract";
import { useMe } from "./useGate";
import { wipeBrowserData } from "./person";

/** Who is signed in, what their AI allowance is, and the way out. At the foot
    of settings, gated only. `confirmLeave` is false to stay (unsaved edits). */
export function AccountSection({ confirmLeave }: { confirmLeave: () => boolean }) {
  const me = useMe(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signOut = async () => {
    if (!confirmLeave()) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/__gate/logout", { method: "POST" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      // whoever signs in here next starts with nothing of this person's
      wipeBrowserData(me?.email);
      window.location.assign("/__gate/login");
    } catch (e) {
      setError(`Sign out did not work (${(e as Error).message}). Try again.`);
      setBusy(false);
    }
  };

  return (
    <section className="settings-account" aria-label="account">
      <span className="eyebrow" style={{ color: "var(--mist-mute)" }}>account</span>
      {me && (
        <>
          <span style={{ overflowWrap: "anywhere", minWidth: 0 }}>{me.email}</span>
          <span style={{ color: "var(--mist-dim)" }}>{allowanceLabel(me)}</span>
        </>
      )}
      <button type="button" className="today-btn" disabled={busy} onClick={() => { void signOut(); }}>
        {busy ? "Signing out…" : "Sign out"}
      </button>
      {error && <span role="alert" style={{ color: "var(--ember)" }}>{error}</span>}
    </section>
  );
}
