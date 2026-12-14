/**
 * Safety guard for scripts that write to a database (e.g. scripts/e2e-recording.ts resets dev staff
 * passwords and inserts test calls). Pure functions only, so they are unit-testable without Oracle.
 */

export const DEFAULT_ORACLE_PORT = 1521;

export type ConnectTarget = { host: string; port: number; service: string };

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * Parses an Oracle connect string into host, port and service.
 * Supports Easy Connect (`[//]host[:port][/service]`, `[::1]:port/service`) and simple
 * `(DESCRIPTION=...(HOST=..)(PORT=..)...(SERVICE_NAME=..))` descriptors. Port defaults to 1521.
 * Returns null when the string cannot be understood (e.g. a bare TNS alias).
 */
export function parseConnectString(raw: string): ConnectTarget | null {
  const text = raw.trim();
  if (text === "") return null;

  if (text.startsWith("(")) {
    const host = /\(\s*HOST\s*=\s*([^)\s]+)\s*\)/i.exec(text)?.[1];
    if (!host) return null;
    const portText = /\(\s*PORT\s*=\s*(\d+)\s*\)/i.exec(text)?.[1];
    const service = /\(\s*SERVICE_NAME\s*=\s*([^)\s]+)\s*\)/i.exec(text)?.[1] ?? "";
    return { host: host.toLowerCase(), port: portText ? Number(portText) : DEFAULT_ORACLE_PORT, service: service.toUpperCase() };
  }

  let rest = text.replace(/^[a-z]+:\/\//i, "//"); // tcp://, tcps://
  if (rest.startsWith("//")) rest = rest.slice(2);

  let host: string;
  let afterHost: string;
  if (rest.startsWith("[")) {
    const close = rest.indexOf("]");
    if (close < 0) return null;
    host = rest.slice(1, close);
    afterHost = rest.slice(close + 1);
  } else {
    const match = /^([^:/?]+)(.*)$/.exec(rest);
    if (!match) return null;
    host = match[1]!;
    afterHost = match[2]!;
  }

  let port = DEFAULT_ORACLE_PORT;
  const portMatch = /^:(\d*)(.*)$/.exec(afterHost);
  if (portMatch) {
    if (portMatch[1] !== "") port = Number(portMatch[1]);
    afterHost = portMatch[2]!;
  } else if (afterHost.startsWith(":")) {
    return null;
  }

  let service = "";
  if (afterHost.startsWith("/")) service = afterHost.slice(1).split(/[:/?]/)[0] ?? "";
  else if (afterHost !== "" && !afterHost.startsWith("?")) return null;

  // A bare word with no port or service is most likely a TNS alias, which we cannot resolve here.
  if (!portMatch && service === "" && !text.includes("/")) return null;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;

  return { host: host.toLowerCase(), port, service: service.toUpperCase() };
}

export type E2eDbGuardInput = {
  /** The connect string the script will write to. */
  target: string;
  /** The app's DB_CONNECT_STRING (the dev DB), if set. */
  appConnectString?: string;
  /** E2E_ALLOW_APP_DB=1 */
  allowAppDb?: boolean;
};

export type E2eDbGuardResult = { ok: true } | { ok: false; reason: string };

/**
 * Allows the target only when it is on a loopback host, not on port 1521, and not on the app DB's port,
 * unless the explicit override is set.
 */
export function checkE2eDbTarget({ target, appConnectString, allowAppDb }: E2eDbGuardInput): E2eDbGuardResult {
  if (allowAppDb) return { ok: true };
  const parsed = parseConnectString(target);
  if (!parsed) return { ok: false, reason: `cannot parse E2E target "${target}"` };
  if (!LOOPBACK_HOSTS.has(parsed.host)) return { ok: false, reason: `E2E target host ${parsed.host} is not loopback` };
  if (parsed.port === DEFAULT_ORACLE_PORT) return { ok: false, reason: `E2E target uses port ${DEFAULT_ORACLE_PORT} (the dev DB port)` };
  if (appConnectString && appConnectString.trim() !== "") {
    const app = parseConnectString(appConnectString);
    if (!app) return { ok: false, reason: "cannot parse DB_CONNECT_STRING to compare against the E2E target" };
    if (app.port === parsed.port) return { ok: false, reason: `E2E target port ${parsed.port} is the app DB_CONNECT_STRING's port` };
  }
  return { ok: true };
}
