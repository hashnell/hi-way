import type { ForwardSpec } from "../api";

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i;

/**
 * Why a forward is reachable from other computers, or null when it only listens on loopback.
 * Bind-host semantics follow forward.rs: empty = loopback, "*" = all interfaces; for remote
 * forwards the address is on the server.
 */
export function forwardExposure(spec: Pick<ForwardSpec, "kind" | "bindHost" | "bindPort">): string | null {
  const h = spec.bindHost.trim();
  if (!h || LOOPBACK.test(h)) return null;
  const where = h === "*" || h === "0.0.0.0" || h === "::" ? "all network interfaces" : h;
  switch (spec.kind) {
    case "dynamic":
      return `Listens on ${where}: other computers on your network can use this SOCKS proxy — no password — to reach anything the server can reach.`;
    case "local":
      return `Listens on ${where}: other computers on your network can use this tunnel to reach its destination through the server.`;
    case "remote":
      return `Listens on ${where} of the server: anyone who can reach the server on port ${spec.bindPort || "(any)"} can connect through it to this PC's network (if the server's GatewayPorts allows it).`;
  }
}
