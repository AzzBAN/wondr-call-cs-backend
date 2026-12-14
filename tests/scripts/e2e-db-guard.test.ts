import { describe, expect, test } from "bun:test";
import { checkE2eDbTarget, parseConnectString } from "../../scripts/lib/e2e-db-guard";

const APP = "localhost:1521/FREEPDB1";

describe("parseConnectString", () => {
  test("host, port and service from Easy Connect", () => {
    expect(parseConnectString("localhost:1522/FREEPDB1")).toEqual({ host: "localhost", port: 1522, service: "FREEPDB1" });
  });

  test("optional // prefix, case-insensitive host and service", () => {
    expect(parseConnectString("//LocalHost:1522/freepdb1")).toEqual({ host: "localhost", port: 1522, service: "FREEPDB1" });
  });

  test("port defaults to 1521 when omitted", () => {
    expect(parseConnectString("127.0.0.1/FREEPDB1")).toEqual({ host: "127.0.0.1", port: 1521, service: "FREEPDB1" });
  });

  test("bracketed IPv6 host", () => {
    expect(parseConnectString("[::1]:1600/X")).toEqual({ host: "::1", port: 1600, service: "X" });
  });

  test("TNS descriptor", () => {
    expect(parseConnectString("(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=db.example)(PORT=1530))(CONNECT_DATA=(SERVICE_NAME=svc)))")).toEqual({
      host: "db.example",
      port: 1530,
      service: "SVC",
    });
  });

  test("bare TNS alias and garbage are not understood", () => {
    expect(parseConnectString("MYALIAS")).toBeNull();
    expect(parseConnectString("")).toBeNull();
    expect(parseConnectString("localhost:abc/X")).toBeNull();
  });
});

describe("checkE2eDbTarget", () => {
  test("default target localhost:1522 is allowed", () => {
    expect(checkE2eDbTarget({ target: "localhost:1522/FREEPDB1", appConnectString: APP })).toEqual({ ok: true });
  });

  test("port 1521 is refused", () => {
    expect(checkE2eDbTarget({ target: "localhost:1521/OTHERPDB", appConnectString: "localhost:1600/X" }).ok).toBe(false);
  });

  test("127.0.0.1:1521 spelling of the dev DB is refused", () => {
    expect(checkE2eDbTarget({ target: "127.0.0.1:1521/FREEPDB1", appConnectString: APP }).ok).toBe(false);
  });

  test("//localhost:1521/x is refused", () => {
    expect(checkE2eDbTarget({ target: "//localhost:1521/x", appConnectString: APP }).ok).toBe(false);
  });

  test("omitted port means 1521 and is refused", () => {
    expect(checkE2eDbTarget({ target: "localhost/FREEPDB1", appConnectString: APP }).ok).toBe(false);
  });

  test("the app DB's port is refused", () => {
    const result = checkE2eDbTarget({ target: "127.0.0.1:1522/OTHER", appConnectString: "//LOCALHOST:1522/freepdb1" });
    expect(result.ok).toBe(false);
  });

  test("non-loopback host is refused", () => {
    expect(checkE2eDbTarget({ target: "db.internal:1522/FREEPDB1", appConnectString: APP }).ok).toBe(false);
    expect(checkE2eDbTarget({ target: "10.0.0.5:1522/FREEPDB1", appConnectString: APP }).ok).toBe(false);
  });

  test("unparseable target is refused", () => {
    expect(checkE2eDbTarget({ target: "MYALIAS", appConnectString: APP }).ok).toBe(false);
  });

  test("E2E_ALLOW_APP_DB override allows anything", () => {
    expect(checkE2eDbTarget({ target: APP, appConnectString: APP, allowAppDb: true })).toEqual({ ok: true });
  });

  test("allowed without an app DB_CONNECT_STRING", () => {
    expect(checkE2eDbTarget({ target: "[::1]:1522/FREEPDB1" })).toEqual({ ok: true });
  });
});
