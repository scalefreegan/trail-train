import type React from "react";

/* Shared by settings → Connections and the today view's connect notices. */
export const codeChip: React.CSSProperties = {
  background: "var(--night-deep)",
  border: "1px solid var(--edge)",
  padding: "1px 6px",
  fontFamily: "var(--font-mono)",
  fontSize: 11,
};
export const codeBlock: React.CSSProperties = {
  background: "var(--night-deep)",
  padding: 10,
  border: "1px solid var(--edge)",
  fontFamily: "var(--font-mono)",
  fontSize: 11.5,
  marginTop: 6,
  overflow: "auto",
  color: "var(--mist-dim)",
};
export const olStyle: React.CSSProperties = {
  fontSize: 13,
  lineHeight: 1.7,
  color: "var(--mist-dim)",
  paddingLeft: 20,
  margin: 0,
};
export const linkLamp: React.CSSProperties = { color: "var(--lamp)", textDecoration: "underline" };

