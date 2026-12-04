import { describe, expect, test } from "bun:test";
import { HttpCoreBankingClient } from "../../../src/gateways/core-banking/http-core-banking.client";
import { setupLogger } from "../../../src/shared/logger";

setupLogger("silent");

type Sent = { url: string; init: RequestInit };

/** `apiKey: null` = no key configured (undefined would pick the default). */
function clientWith(respond: (sent: Sent) => Response | Promise<Response>, apiKey: string | null = "k-1") {
  const sent: Sent[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const s = { url, init };
    sent.push(s);
    return respond(s);
  }) as unknown as typeof fetch;
  const cfg = { baseUrl: "http://core.test/", apiKey: apiKey ?? undefined, timeoutMs: 1000 };
  return { sent, client: new HttpCoreBankingClient(cfg, fetchFn) };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

describe("HttpCoreBankingClient", () => {
  test("verify sends snake_case with the API key and maps the match", async () => {
    const { client, sent } = clientWith(() =>
      json({ match: true, cif: "SIM-CIF-02", wondr_user_id: null, full_name: "Andi Pratama", phone: "0812" }),
    );
    const result = await client.verifyCustomer({ phone: "0812", birthDate: "1990-01-01", motherMaidenName: "Siti" });
    expect(result).toEqual({ match: true, cif: "SIM-CIF-02", wondrUserId: null, fullName: "Andi Pratama", phone: "0812" });
    expect(sent[0]!.url).toBe("http://core.test/mb/customers/verify");
    expect(JSON.parse(sent[0]!.init.body as string)).toEqual({ phone: "0812", birth_date: "1990-01-01", mother_maiden_name: "Siti" });
    expect((sent[0]!.init.headers as Record<string, string>)["X-API-Key"]).toBe("k-1");
  });

  test("no match", async () => {
    const { client } = clientWith(() => json({ match: false }));
    expect(await client.verifyCustomer({ phone: "1", birthDate: "1990-01-01", motherMaidenName: "x" })).toEqual({ match: false });
  });

  test("cards are mapped; the CIF is URL-encoded", async () => {
    const { client, sent } = clientWith(() =>
      json([{ id: 501, card_type: "DEBIT", masked_number: "**** 1234", status: "ACTIVE", masked_account_number: "******5678" }]),
    );
    expect(await client.listCards("CIF/1")).toEqual([
      { id: 501, cardType: "DEBIT", maskedNumber: "**** 1234", status: "ACTIVE", maskedAccountNumber: "******5678" },
    ]);
    expect(sent[0]!.url).toBe("http://core.test/mb/customers/CIF%2F1/cards");
  });

  test("block maps the result; 403 (card not owned by the CIF) becomes FORBIDDEN", async () => {
    const ok = clientWith(() => json({ block_ref: "BLK-1", blocked_at: "2026-12-02T08:00:00Z" }));
    const input = { cardId: 501, cif: "C1", reason: "LOST" as const, blockedByRef: "CS-AGENT-7", sourceRef: "SIM-CALL-02" };
    expect(await ok.client.blockCard(input)).toEqual({ blockRef: "BLK-1", blockedAt: new Date("2026-12-02T08:00:00Z") });
    expect(JSON.parse(ok.sent[0]!.init.body as string)).toEqual({
      cif: "C1",
      reason: "LOST",
      blocked_by_ref: "CS-AGENT-7",
      source_ref: "SIM-CALL-02",
    });

    const denied = clientWith(() => json({ error: "not yours" }, 403));
    await expect(denied.client.blockCard(input)).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
  });

  test("network failure, 5xx and unexpected bodies are 502 UPSTREAM_ERROR", async () => {
    const down = clientWith(() => {
      throw new TypeError("fetch failed");
    });
    await expect(down.client.listCards("C1")).rejects.toMatchObject({ code: "UPSTREAM_ERROR", status: 502 });

    const broken = clientWith(() => json({ oops: true }, 500));
    await expect(broken.client.listCards("C1")).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });

    const weird = clientWith(() => json({ match: "yes" }));
    await expect(weird.client.verifyCustomer({ phone: "1", birthDate: "1990-01-01", motherMaidenName: "x" })).rejects.toMatchObject({
      code: "UPSTREAM_ERROR",
    });
  });

  test("no API key configured: header is omitted", async () => {
    const { client, sent } = clientWith(() => json([]), null);
    await client.listCards("C1");
    expect((sent[0]!.init.headers as Record<string, string>)["X-API-Key"]).toBeUndefined();
  });
});
