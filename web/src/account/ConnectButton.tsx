import { connectUrl, SERVICE_NAME, type Service } from "./gateContract";
import { useConnections, useMe } from "./useGate";

/** The gated replacement for a source's terminal steps: connected or not,
    and the link that starts the provider's sign-in. */
export function ConnectService({ service }: { service: Service }) {
  const { data, failed } = useConnections(true);
  const name = SERVICE_NAME[service];
  const unavailable = data?.[service]?.available === false;
  const me = useMe(unavailable);
  if (!data && !failed) return <p className="settings-hint" style={{ marginTop: 10 }}>checking the connection…</p>;
  if (unavailable) {
    // the owner can fix it: the gate's page for it names the file to fill in
    return (
      <p className="settings-hint" style={{ marginTop: 10 }}>
        Not available on this Trail Train yet{me && !me.owner ? " — ask its owner" : ""}.
        {me?.owner && <> <a href={connectUrl(service)} style={{ color: "var(--lamp)" }}>Set up {name}</a></>}
      </p>
    );
  }
  const connected = data?.[service]?.connected === true;
  return (
    <div style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
      {/* a plain navigation: the gate redirects to the provider and back */}
      <a href={connectUrl(service)} className={"today-btn" + (connected ? "" : " nav")} style={{ textDecoration: "none", display: "inline-flex", alignItems: "center" }}>
        {connected ? <>Reconnect<span className="visually-hidden"> {name}</span></> : `Connect ${name}`}
      </a>
      <span className="settings-hint">
        {failed ? "Could not check whether it is connected." : connected ? `${name} account linked.` : `No ${name} account linked yet.`}
      </span>
    </div>
  );
}
