import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import type { Server } from "node:http";
import { createCoreSimApp, type CoreSimAppDeps } from "../../core-sim/app";
import { loadCoreSimConfig } from "../../core-sim/config";
import {
  ACCESS_TOKEN_TTL_SEC,
  generateBlockRef,
  makeJwtSigner,
  maskAccountNumber,
  SEED_PASSWORD_PLACEHOLDER,
  sha256Hex,
} from "../../core-sim/crypto";
import type {
  BlockCardOutcome,
  CoreBlockCardReason,
  CoreCardRecord,
  CoreLoginCustomer,
  CoreStore,
  CoreTransactionRecord,
  CoreVerifiedCustomer,
  RotateTokenOutcome,
} from "../../core-sim/store";
import { HttpCoreBankingClient } from "../../src/gateways/core-banking/http-core-banking.client";
import { setupLogger } from "../../src/shared/logger";

setupLogger("silent");

const T0 = new Date("2026-12-07T01:00:00.000Z");

type FakeCustomer = {
  id: number;
  cif: string;
  wondrUserId: string | null;
  fullName: string;
  phone: string;
  birthDate: string;
  motherMaidenName: string;
  passwordHash: string | null;
  isActive: boolean;
};

type FakeAccount = {
  id: number;
  customerId: number;
  accountNumber: string;
};

type FakeCard = {
  id: number;
  accountId: number;
  cardType: string;
  maskedNumber: string;
  status: "ACTIVE" | "BLOCKED";
  blockedAt: Date | null;
  blockedReason: CoreBlockCardReason | null;
  blockRef: string | null;
  blockedChannel: "CS_CALL" | "APP" | null;
  blockedByRef: string | null;
  sourceRef: string | null;
};

type FakeRefreshToken = {
  id: number;
  customerId: number;
  tokenHash: string;
  deviceId: string;
  expiresAt: Date;
  revokedAt: Date | null;
  replacedBy: number | null;
  createdAt: Date;
};

class FakeCoreStore implements CoreStore {
  customers: FakeCustomer[] = [];
  accounts: FakeAccount[] = [];
  cards: FakeCard[] = [];
  refreshTokens: FakeRefreshToken[] = [];
  transactions: (CoreTransactionRecord & { accountId: number })[] = [];
  nextTokenId = 2000;
  pingError: Error | null = null;
  unexpectedError: Error | null = null;

  constructor(bcryptHash: string, now: Date) {
    this.customers = [
      {
        id: 1,
        cif: "SIM-CIF-01",
        wondrUserId: "SIM-USER-01",
        fullName: "Nadia Putri",
        phone: "080000000001",
        birthDate: "1993-04-12",
        motherMaidenName: "Ibu Simulasi 1",
        passwordHash: SEED_PASSWORD_PLACEHOLDER,
        isActive: true,
      },
      {
        id: 2,
        cif: "SIM-CIF-02",
        wondrUserId: null,
        fullName: "Andi Pratama",
        phone: "080000000002",
        birthDate: "1994-04-12",
        motherMaidenName: "Ibu Simulasi 2",
        passwordHash: null,
        isActive: true,
      },
      {
        id: 3,
        cif: "SIM-CIF-03",
        wondrUserId: "SIM-USER-03",
        fullName: "Maya Sari",
        phone: "080000000003",
        birthDate: "1995-04-12",
        motherMaidenName: "Ibu Simulasi 3",
        passwordHash: SEED_PASSWORD_PLACEHOLDER,
        isActive: true,
      },
      {
        id: 4,
        cif: "SIM-CIF-04",
        wondrUserId: "SIM-USER-04",
        fullName: "Dimas Saputra",
        phone: "080000000004",
        birthDate: "1996-04-12",
        motherMaidenName: "Ibu Simulasi 4",
        passwordHash: SEED_PASSWORD_PLACEHOLDER,
        isActive: true,
      },
      {
        id: 5,
        cif: "SIM-CIF-99",
        wondrUserId: "SIM-USER-99",
        fullName: "Inactive User",
        phone: "080000000099",
        birthDate: "1990-01-01",
        motherMaidenName: "Ibu Inactive",
        passwordHash: SEED_PASSWORD_PLACEHOLDER,
        isActive: false,
      },
      {
        id: 6,
        cif: "SIM-CIF-BCRYPT",
        wondrUserId: "SIM-USER-BCRYPT",
        fullName: "Bcrypt Customer",
        phone: "080000000088",
        birthDate: "1991-05-05",
        motherMaidenName: "Ibu Bcrypt",
        passwordHash: bcryptHash,
        isActive: true,
      },
    ];

    this.accounts = [
      { id: 101, customerId: 1, accountNumber: "1000000001" },
      { id: 102, customerId: 2, accountNumber: "1000000002" },
      { id: 103, customerId: 3, accountNumber: "1000000003" },
    ];

    this.cards = [
      {
        id: 1,
        accountId: 101,
        cardType: "DEBIT",
        maskedNumber: "9999 **** **** 0001",
        status: "ACTIVE",
        blockedAt: null,
        blockedReason: null,
        blockRef: null,
        blockedChannel: null,
        blockedByRef: null,
        sourceRef: null,
      },
      {
        id: 2,
        accountId: 102,
        cardType: "DEBIT",
        maskedNumber: "9999 **** **** 0002",
        status: "BLOCKED",
        blockedAt: new Date(now.getTime() - 26 * 60_000),
        blockedReason: "LOST",
        blockRef: "SIM-BLOCK-02",
        blockedChannel: "CS_CALL",
        blockedByRef: "SIM-AGENT-01",
        sourceRef: "SIM-CALL-02",
      },
      {
        id: 3,
        accountId: 103,
        cardType: "CREDIT",
        maskedNumber: "9999 **** **** 0003",
        status: "ACTIVE",
        blockedAt: null,
        blockedReason: null,
        blockRef: null,
        blockedChannel: null,
        blockedByRef: null,
        sourceRef: null,
      },
    ];

    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    this.refreshTokens = [
      {
        id: 1001,
        customerId: 1,
        tokenHash: sha256Hex("SIM-TOKEN-01B"),
        deviceId: "SIM-DEVICE-01",
        expiresAt: new Date(now.getTime() + thirtyDaysMs),
        revokedAt: null,
        replacedBy: null,
        createdAt: now,
      },
      {
        id: 1002,
        customerId: 1,
        tokenHash: sha256Hex("SIM-TOKEN-01A"),
        deviceId: "SIM-DEVICE-01",
        expiresAt: new Date(now.getTime() + 29 * 24 * 60 * 60 * 1000),
        revokedAt: new Date(now.getTime() - 60_000),
        replacedBy: 1001,
        createdAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
      },
      {
        id: 1003,
        customerId: 3,
        tokenHash: sha256Hex("SIM-TOKEN-03"),
        deviceId: "SIM-DEVICE-03",
        expiresAt: new Date(now.getTime() + thirtyDaysMs),
        revokedAt: null,
        replacedBy: null,
        createdAt: now,
      },
      {
        id: 1004,
        customerId: 4,
        tokenHash: sha256Hex("SIM-TOKEN-04"),
        deviceId: "SIM-DEVICE-04",
        expiresAt: new Date(now.getTime() + thirtyDaysMs),
        revokedAt: now,
        replacedBy: null,
        createdAt: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000),
      },
      {
        id: 1005,
        customerId: 3,
        tokenHash: sha256Hex("SIM-TOKEN-EXPIRED"),
        deviceId: "SIM-DEVICE-03",
        expiresAt: new Date(now.getTime() - 1000),
        revokedAt: null,
        replacedBy: null,
        createdAt: new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000),
      },
    ];
  }

  async ping(): Promise<Date> {
    if (this.pingError) throw this.pingError;
    return new Date(T0.getTime());
  }

  async verifyCustomer(input: {
    phone: string;
    birthDate: string;
    motherMaidenName: string;
  }): Promise<CoreVerifiedCustomer | null> {
    if (this.unexpectedError) throw this.unexpectedError;
    const normalizedMaiden = input.motherMaidenName.trim().toLowerCase();
    const match = this.customers.find(
      (c) =>
        c.phone === input.phone &&
        c.isActive &&
        c.birthDate === input.birthDate &&
        c.motherMaidenName.trim().toLowerCase() === normalizedMaiden,
    );
    if (!match) return null;
    return {
      cif: match.cif,
      wondrUserId: match.wondrUserId,
      fullName: match.fullName,
      phone: match.phone,
    };
  }

  async listCardsByCif(cif: string): Promise<CoreCardRecord[] | null> {
    if (this.unexpectedError) throw this.unexpectedError;
    const cust = this.customers.find((c) => c.cif === cif);
    if (!cust) return null;
    const accMap = new Map(
      this.accounts.filter((a) => a.customerId === cust.id).map((a) => [a.id, a.accountNumber]),
    );
    return this.cards
      .filter((cd) => accMap.has(cd.accountId))
      .sort((a, b) => a.id - b.id)
      .map((cd) => ({
        id: cd.id,
        cardType: cd.cardType,
        maskedNumber: cd.maskedNumber,
        status: cd.status,
        accountNumber: accMap.get(cd.accountId)!,
      }));
  }

  async blockCard(input: {
    cardId: number;
    cif: string;
    reason: CoreBlockCardReason;
    blockedByRef: string;
    sourceRef: string;
    blockRef: string;
    now: Date;
  }): Promise<BlockCardOutcome> {
    if (this.unexpectedError) throw this.unexpectedError;
    const card = this.cards.find((cd) => cd.id === input.cardId);
    if (!card) return { outcome: "NOT_FOUND" };
    const acc = this.accounts.find((a) => a.id === card.accountId)!;
    const cust = this.customers.find((c) => c.id === acc.customerId)!;
    if (cust.cif !== input.cif) return { outcome: "FORBIDDEN" };
    if (card.status === "BLOCKED") return { outcome: "ALREADY_BLOCKED" };

    card.status = "BLOCKED";
    card.blockedAt = input.now;
    card.blockedReason = input.reason;
    card.blockRef = input.blockRef;
    card.blockedChannel = "CS_CALL";
    card.blockedByRef = input.blockedByRef;
    card.sourceRef = input.sourceRef;
    return { outcome: "BLOCKED", blockRef: input.blockRef, blockedAt: input.now };
  }

  async findRecentTransactions({ cif, key, since, limit }: Parameters<CoreStore["findRecentTransactions"]>[0]): ReturnType<CoreStore["findRecentTransactions"]> {
    if (this.unexpectedError) throw this.unexpectedError;
    const cust = this.customers.find((c) => c.cif === cif);
    if (!cust) return { outcome: "NOT_FOUND" };
    const accountIds = this.accounts
      .filter((a) => a.customerId === cust.id)
      .filter((a) => ("accountNumber" in key ? a.accountNumber === key.accountNumber : this.cards.some((cd) => cd.accountId === a.id && cd.maskedNumber.endsWith(key.cardLast4))))
      .map((a) => a.id);
    if (accountIds.length === 0) return { outcome: "NO_MATCH" };
    const transactions = this.transactions
      .filter((t) => accountIds.includes(t.accountId) && t.occurredAt >= since)
      .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())
      .slice(0, limit)
      .map(({ accountId: _accountId, ...t }) => t);
    return { outcome: "MATCH", transactions };
  }

  async findCustomerByPhone(phone: string): Promise<CoreLoginCustomer | null> {
    if (this.unexpectedError) throw this.unexpectedError;
    const cust = this.customers.find((c) => c.phone === phone);
    if (!cust) return null;
    return {
      id: cust.id,
      cif: cust.cif,
      wondrUserId: cust.wondrUserId,
      fullName: cust.fullName,
      phone: cust.phone,
      passwordHash: cust.passwordHash,
      isActive: cust.isActive,
    };
  }

  async createRefreshToken(input: {
    customerId: number;
    tokenHash: string;
    deviceId: string;
    expiresAt: Date;
    now: Date;
  }): Promise<void> {
    if (this.unexpectedError) throw this.unexpectedError;
    this.refreshTokens.push({
      id: this.nextTokenId++,
      customerId: input.customerId,
      tokenHash: input.tokenHash,
      deviceId: input.deviceId,
      expiresAt: input.expiresAt,
      revokedAt: null,
      replacedBy: null,
      createdAt: input.now,
    });
  }

  async rotateRefreshToken(input: {
    oldTokenHash: string;
    newTokenHash: string;
    deviceId: string;
    newExpiresAt: Date;
    now: Date;
  }): Promise<RotateTokenOutcome> {
    if (this.unexpectedError) throw this.unexpectedError;
    const rt = this.refreshTokens.find((t) => t.tokenHash === input.oldTokenHash);
    if (!rt) return { outcome: "INVALID" };

    if (rt.revokedAt !== null) {
      for (const token of this.refreshTokens) {
        if (token.customerId === rt.customerId && token.revokedAt === null) {
          token.revokedAt = input.now;
        }
      }
      return { outcome: "REVOKED_REUSE" };
    }

    const cust = this.customers.find((c) => c.id === rt.customerId)!;
    if (
      rt.expiresAt.getTime() <= input.now.getTime() ||
      rt.deviceId !== input.deviceId ||
      !cust.isActive ||
      cust.wondrUserId === null
    ) {
      return { outcome: "INVALID" };
    }

    const newId = this.nextTokenId++;
    this.refreshTokens.push({
      id: newId,
      customerId: cust.id,
      tokenHash: input.newTokenHash,
      deviceId: input.deviceId,
      expiresAt: input.newExpiresAt,
      revokedAt: null,
      replacedBy: null,
      createdAt: input.now,
    });
    rt.revokedAt = input.now;
    rt.replacedBy = newId;

    return {
      outcome: "ROTATED",
      customer: {
        cif: cust.cif,
        wondrUserId: cust.wondrUserId,
        fullName: cust.fullName,
        phone: cust.phone,
      },
    };
  }

  async revokeRefreshToken(input: { tokenHash: string; now: Date }): Promise<boolean> {
    if (this.unexpectedError) throw this.unexpectedError;
    const rt = this.refreshTokens.find((t) => t.tokenHash === input.tokenHash);
    if (!rt) return false;
    if (rt.revokedAt === null) rt.revokedAt = input.now;
    return true;
  }
}

const servers: Server[] = [];

async function startTestApp(opts: Partial<CoreSimAppDeps> & { store: CoreStore }) {
  const signer =
    opts.signer ??
    makeJwtSigner({
      issuer: "http://core-sim.test/wondr",
      audience: "wondr-cs",
    });
  const app = createCoreSimApp({
    store: opts.store,
    signer,
    apiKey: opts.apiKey,
    devPassword: opts.devPassword ?? "password123",
    corsOrigins: opts.corsOrigins ?? ["http://localhost:3000"],
    clock: opts.clock ?? (() => new Date(T0.getTime())),
    logError: opts.logError ?? (() => {}),
  });
  const listening = Promise.withResolvers<void>();
  const server = app.listen(0, () => listening.resolve());
  await listening.promise;
  servers.push(server);
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { baseUrl: `http://localhost:${port}`, signer };
}

afterAll(() => {
  for (const s of servers) s.close();
});

const jsonOf = async (res: Response): Promise<any> => res.json();

describe("core-sim config & crypto", () => {
  test("loadCoreSimConfig parses defaults, custom values, PEM newlines, and empty API key", () => {
    const defaults = loadCoreSimConfig({
      DB_USER: "CS_APP",
      DB_PASSWORD: "secret",
      DB_CONNECT_STRING: "localhost:1521/FREEPDB1",
      CORE_BANKING_API_KEY: "",
    });
    expect(defaults).toEqual({
      nodeEnv: "development",
      port: 4000,
      corsOrigins: ["http://localhost:3000"],
      db: { user: "CS_APP", password: "secret", connectString: "localhost:1521/FREEPDB1" },
      apiKey: undefined,
      devPassword: "password123",
      jwt: {
        privateKeyPem: undefined,
        issuer: "http://localhost:4000/wondr",
        audience: "wondr-cs",
      },
    });

    const custom = loadCoreSimConfig({
      NODE_ENV: "staging",
      CORE_SIM_PORT: "4100",
      CORS_ORIGINS: "http://a.test, http://b.test ",
      DB_USER: "CS_APP",
      DB_PASSWORD: "secret",
      DB_CONNECT_STRING: "localhost:1521/FREEPDB1",
      CORE_BANKING_API_KEY: "k-secret",
      CORE_SIM_DEV_PASSWORD: "custom-dev-password",
      CORE_SIM_RSA_PRIVATE_KEY_PEM: "line1\\nline2",
      CORE_SIM_JWT_ISSUER: "https://auth.test",
      CORE_SIM_JWT_AUDIENCE: "custom-aud",
    });
    expect(custom.port).toBe(4100);
    expect(custom.corsOrigins).toEqual(["http://a.test", "http://b.test"]);
    expect(custom.apiKey).toBe("k-secret");
    expect(custom.devPassword).toBe("custom-dev-password");
    expect(custom.jwt.privateKeyPem).toBe("line1\nline2");
    expect(custom.jwt.issuer).toBe("https://auth.test");
    expect(custom.jwt.audience).toBe("custom-aud");
  });

  test("loadCoreSimConfig refuses production with dev password enabled, allows production when disabled", () => {
    expect(() =>
      loadCoreSimConfig({
        NODE_ENV: "production",
        DB_USER: "CS_APP",
        DB_PASSWORD: "secret",
        DB_CONNECT_STRING: "localhost:1521/FREEPDB1",
      }),
    ).toThrow(/production/);

    const prod = loadCoreSimConfig({
      NODE_ENV: "production",
      CORE_SIM_DEV_PASSWORD: "",
      DB_USER: "CS_APP",
      DB_PASSWORD: "secret",
      DB_CONNECT_STRING: "localhost:1521/FREEPDB1",
    });
    expect(prod.devPassword).toBeUndefined();
  });

  test("loadCoreSimConfig rejects missing Oracle credentials", () => {
    expect(() => loadCoreSimConfig({})).toThrow(/DB_USER/);
  });

  test("maskAccountNumber, generateBlockRef, sha256Hex, and PEM JwtSigner round-trip", () => {
    expect(maskAccountNumber("1000000001")).toBe("******0001");
    expect(maskAccountNumber("1234565678")).toBe("******5678");
    expect(maskAccountNumber("1234567890")).toBe("******7890");
    expect(maskAccountNumber("1234")).toBe("1234");

    const ref = generateBlockRef(T0);
    expect(ref).toMatch(/^BLK-20261207-[0-9A-F]{8}$/);
    expect(sha256Hex("SIM-TOKEN-01B")).toMatch(/^[0-9a-f]{64}$/);

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const s1 = makeJwtSigner({ privateKeyPem: pem, issuer: "iss-1", audience: "aud-1" });
    const s2 = makeJwtSigner({ privateKeyPem: pem, issuer: "iss-1", audience: "aud-1" });
    expect(s1.kid).toBe(s2.kid);
    expect(s1.jwks()).toEqual(s2.jwks());
  });
});

describe("core-sim HTTP endpoints & HttpCoreBankingClient integration", () => {
  const bcryptHash = Bun.password.hashSync("SecretPass!99", { algorithm: "bcrypt", cost: 4 });
  let store: FakeCoreStore;
  let now: Date;

  beforeEach(() => {
    now = new Date(T0.getTime());
    store = new FakeCoreStore(bcryptHash, now);
  });

  test("GET /health and GET /health/db (200 and 503)", async () => {
    const { baseUrl } = await startTestApp({ store });

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await jsonOf(health)).toEqual({ status: "ok" });

    const dbOk = await fetch(`${baseUrl}/health/db`);
    expect(dbOk.status).toBe(200);
    expect(await jsonOf(dbOk)).toEqual({ status: "ok", db_time: T0.toISOString() });

    store.pingError = new Error("ORA-12541: TNS:no listener");
    const dbDown = await fetch(`${baseUrl}/health/db`);
    expect(dbDown.status).toBe(503);
    expect(await jsonOf(dbDown)).toEqual({
      error: { code: "SERVICE_UNAVAILABLE", message: "Database unavailable" },
    });
  });

  test("/mb/** works end-to-end with real HttpCoreBankingClient", async () => {
    const { baseUrl } = await startTestApp({ store, apiKey: "shared-key" });
    const client = new HttpCoreBankingClient({
      baseUrl,
      apiKey: "shared-key",
      timeoutMs: 2000,
    });

    // verifyCustomer match (case-insensitive trimmed motherMaidenName)
    const verified = await client.verifyCustomer({
      phone: "080000000001",
      birthDate: "1993-04-12",
      motherMaidenName: "  ibu simulasi 1  ",
    });
    expect(verified).toEqual({
      match: true,
      cif: "SIM-CIF-01",
      wondrUserId: "SIM-USER-01",
      fullName: "Nadia Putri",
      phone: "080000000001",
    });

    // Raw verify response never leaks birth_date, mother_maiden_name, or password_hash
    const rawVerifyRes = await fetch(`${baseUrl}/mb/customers/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "shared-key" },
      body: JSON.stringify({
        phone: "080000000002",
        birth_date: "1994-04-12",
        mother_maiden_name: "Ibu Simulasi 2",
      }),
    });
    const rawVerifyBody = await jsonOf(rawVerifyRes);
    expect(rawVerifyBody).toEqual({
      match: true,
      cif: "SIM-CIF-02",
      wondr_user_id: null,
      full_name: "Andi Pratama",
      phone: "080000000002",
    });
    expect(rawVerifyBody.birth_date).toBeUndefined();
    expect(rawVerifyBody.mother_maiden_name).toBeUndefined();
    expect(rawVerifyBody.password_hash).toBeUndefined();

    // Non-matching cases (wrong date, wrong name, inactive customer)
    expect(
      await client.verifyCustomer({
        phone: "080000000001",
        birthDate: "1993-04-13",
        motherMaidenName: "Ibu Simulasi 1",
      }),
    ).toEqual({ match: false });
    expect(
      await client.verifyCustomer({
        phone: "080000000099",
        birthDate: "1990-01-01",
        motherMaidenName: "Ibu Inactive",
      }),
    ).toEqual({ match: false });

    // listCards
    const rawCardsRes = await fetch(`${baseUrl}/mb/customers/SIM-CIF-01/cards`, {
      headers: { "X-API-Key": "shared-key" },
    });
    expect(rawCardsRes.status).toBe(200);
    const rawCardsText = await rawCardsRes.text();
    expect(rawCardsText).not.toContain("1000000001");

    const cards = await client.listCards("SIM-CIF-01");
    expect(cards).toEqual([
      {
        id: 1,
        cardType: "DEBIT",
        maskedNumber: "9999 **** **** 0001",
        status: "ACTIVE",
        maskedAccountNumber: "******0001",
      },
    ]);
    expect(await client.listCards("SIM-CIF-04")).toEqual([]);
    await expect(client.listCards("UNKNOWN-CIF")).rejects.toMatchObject({
      code: "NOT_FOUND",
      status: 404,
    });

    // blockCard: success, conflict, forbidden (wrong CIF), not found
    const blocked = await client.blockCard({
      cardId: 1,
      cif: "SIM-CIF-01",
      reason: "LOST",
      blockedByRef: "SIM-AGENT-01",
      sourceRef: "SIM-CALL-01",
    });
    expect(blocked.blockRef).toMatch(/^BLK-20261207-[0-9A-F]{8}$/);
    expect(blocked.blockedAt.toISOString()).toBe(T0.toISOString());
    expect(store.cards.find((c) => c.id === 1)).toMatchObject({
      status: "BLOCKED",
      blockedReason: "LOST",
      blockedChannel: "CS_CALL",
      blockedByRef: "SIM-AGENT-01",
      sourceRef: "SIM-CALL-01",
    });

    await expect(
      client.blockCard({
        cardId: 1,
        cif: "SIM-CIF-01",
        reason: "LOST",
        blockedByRef: "SIM-AGENT-01",
        sourceRef: "SIM-CALL-01",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", status: 409 });

    await expect(
      client.blockCard({
        cardId: 3,
        cif: "SIM-CIF-01",
        reason: "FRAUD",
        blockedByRef: "SIM-AGENT-01",
        sourceRef: "SIM-CALL-01",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });

    await expect(
      client.blockCard({
        cardId: 9999,
        cif: "SIM-CIF-01",
        reason: "OTHER",
        blockedByRef: "SIM-AGENT-01",
        sourceRef: "SIM-CALL-01",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
  });

  describe("POST /mb/customers/:cif/transactions/lookup", () => {
    const DAY_MS = 86_400_000;
    const daysAgo = (days: number) => new Date(T0.getTime() - days * DAY_MS);
    const tx = (accountId: number, days: number, amount = 1000) => ({
      accountId,
      occurredAt: daysAgo(days),
      amount,
      direction: "DEBIT" as const,
      type: "TRANSFER",
      counterparty: "Rina Sari",
    });

    async function start() {
      const store = new FakeCoreStore("unused", T0);
      const { baseUrl } = await startTestApp({ store, apiKey: "shared-key" });
      const client = new HttpCoreBankingClient({ baseUrl, apiKey: "shared-key", timeoutMs: 2000 });
      const raw = (body: unknown, headers: Record<string, string> = { "X-API-Key": "shared-key" }) =>
        fetch(`${baseUrl}/mb/customers/SIM-CIF-03/transactions/lookup`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      return { store, client, raw };
    }

    test("the customer's own account number or card digits match", async () => {
      const { store, client } = await start();
      store.transactions = [tx(103, 2), tx(101, 1)];
      const { accountId: _, ...expected } = tx(103, 2);
      const match = { match: true as const, transactions: [expected] };
      expect(await client.lookupTransactions({ cif: "SIM-CIF-03", key: { accountNumber: "1000000003" } })).toEqual(match);
      expect(await client.lookupTransactions({ cif: "SIM-CIF-03", key: { cardLast4: "0003" } })).toEqual(match);
    });

    test("another customer's account number or card digits do not match", async () => {
      const { store, client } = await start();
      store.transactions = [tx(101, 1)];
      expect(await client.lookupTransactions({ cif: "SIM-CIF-03", key: { accountNumber: "1000000001" } })).toEqual({ match: false });
      expect(await client.lookupTransactions({ cif: "SIM-CIF-03", key: { cardLast4: "0001" } })).toEqual({ match: false });
    });

    test("an unknown CIF is 404", async () => {
      const { client } = await start();
      await expect(client.lookupTransactions({ cif: "NOPE", key: { cardLast4: "0003" } })).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    test("exactly one well-formed key is needed, and the API key", async () => {
      const { raw } = await start();
      for (const body of [{}, { account_number: "1000000003", card_last4: "0003" }, { card_last4: "003" }, { account_number: "10-3" }]) {
        expect((await raw(body)).status).toBe(400);
      }
      expect((await raw({ card_last4: "0003" }, {})).status).toBe(401);
    });

    test("only the newest 10 of the last 90 days, newest first", async () => {
      const { store, client } = await start();
      store.transactions = [tx(103, 91), ...Array.from({ length: 12 }, (_, i) => tx(103, i + 1))].reverse();
      const result = await client.lookupTransactions({ cif: "SIM-CIF-03", key: { cardLast4: "0003" } });
      expect(result.match && result.transactions.map((t) => t.occurredAt)).toEqual(Array.from({ length: 10 }, (_, i) => daysAgo(i + 1)));

      store.transactions = [tx(103, 90), tx(103, 91)];
      const edge = await client.lookupTransactions({ cif: "SIM-CIF-03", key: { cardLast4: "0003" } });
      expect(edge.match && edge.transactions.map((t) => t.occurredAt)).toEqual([daysAgo(90)]);
    });

    test("an account with only old transactions still matches, and so does a blocked card", async () => {
      const { store, client } = await start();
      store.transactions = [tx(102, 120)];
      expect(await client.lookupTransactions({ cif: "SIM-CIF-02", key: { cardLast4: "0002" } })).toEqual({ match: true, transactions: [] });
    });

    test("two cards with the same digits on one account return each transaction once", async () => {
      const { store, client } = await start();
      store.cards.push({ ...store.cards[2]!, id: 4 });
      store.transactions = [tx(103, 1), tx(103, 2)];
      const result = await client.lookupTransactions({ cif: "SIM-CIF-03", key: { cardLast4: "0003" } });
      expect(result.match && result.transactions).toHaveLength(2);
    });

    test("the response holds no account number, id or balance", async () => {
      const { store, raw } = await start();
      store.transactions = [tx(103, 1)];
      const body = await jsonOf(await raw({ account_number: "1000000003" }));
      expect(Object.keys(body.transactions[0]).sort()).toEqual(["amount", "counterparty", "direction", "occurred_at", "type"]);
      expect(JSON.stringify(body)).not.toContain("1000000003");
    });
  });

  test("/mb/** API key enforcement and open mode when apiKey is omitted", async () => {
    const secured = await startTestApp({ store, apiKey: "secret-key" });
    const unauthRes = await fetch(`${secured.baseUrl}/mb/customers/SIM-CIF-01/cards`);
    expect(unauthRes.status).toBe(401);
    expect(await jsonOf(unauthRes)).toEqual({
      error: { code: "UNAUTHORIZED", message: "Invalid or missing X-API-Key" },
    });

    const badClient = new HttpCoreBankingClient({
      baseUrl: secured.baseUrl,
      apiKey: "wrong-key",
      timeoutMs: 2000,
    });
    await expect(badClient.listCards("SIM-CIF-01")).rejects.toMatchObject({
      code: "UPSTREAM_ERROR",
      status: 502,
    });

    const open = await startTestApp({ store });
    const openClient = new HttpCoreBankingClient({
      baseUrl: open.baseUrl,
      apiKey: undefined,
      timeoutMs: 2000,
    });
    expect(await openClient.listCards("SIM-CIF-04")).toEqual([]);
  });

  test("/wondr/auth/login + JWKS RS256 verification", async () => {
    const { baseUrl, signer } = await startTestApp({ store, clock: () => now });

    // Seeded placeholder user login
    const loginRes = await fetch(`${baseUrl}/wondr/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phone: "080000000001",
        password: "password123",
        device_id: "DEVICE-LOGIN-1",
      }),
    });
    expect(loginRes.status).toBe(200);
    const tokens = await jsonOf(loginRes);
    expect(tokens).toEqual({
      access_token: expect.any(String),
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: expect.any(String),
    });

    // Fetch JWKS and verify RS256 JWT signature and claims
    const jwksRes = await fetch(`${baseUrl}/wondr/.well-known/jwks.json`);
    expect(jwksRes.status).toBe(200);
    const jwks = await jsonOf(jwksRes);
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({
      kty: "RSA",
      use: "sig",
      alg: "RS256",
      kid: signer.kid,
    });

    const [hB64, pB64, sigB64] = (tokens.access_token as string).split(".");
    const header = JSON.parse(Buffer.from(hB64!, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(pB64!, "base64url").toString("utf8"));

    expect(header).toEqual({ alg: "RS256", typ: "JWT", kid: signer.kid });
    expect(payload).toEqual({
      sub: "SIM-USER-01",
      cif: "SIM-CIF-01",
      name: "Nadia Putri",
      phone: "080000000001",
      device_id: "DEVICE-LOGIN-1",
      iss: "http://core-sim.test/wondr",
      aud: "wondr-cs",
      iat: Math.floor(T0.getTime() / 1000),
      exp: Math.floor(T0.getTime() / 1000) + 900,
    });

    const pubKey = createPublicKey({ key: jwks.keys[0], format: "jwk" });
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${hB64}.${pB64}`);
    verifier.end();
    expect(verifier.verify(pubKey, Buffer.from(sigB64!, "base64url"))).toBe(true);

    // BCrypt hash login succeeds with real password and rejects devPassword
    const bcryptOk = await fetch(`${baseUrl}/wondr/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phone: "080000000088",
        password: "SecretPass!99",
        device_id: "DEV-BCRYPT",
      }),
    });
    expect(bcryptOk.status).toBe(200);

    const bcryptDevRejected = await fetch(`${baseUrl}/wondr/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phone: "080000000088",
        password: "password123",
        device_id: "DEV-BCRYPT",
      }),
    });
    expect(bcryptDevRejected.status).toBe(401);

    // Rejects wrong password, non-Wondr SIM-CIF-02, inactive customer, unknown phone
    for (const bad of [
      { phone: "080000000001", password: "wrong", device_id: "D1" },
      { phone: "080000000002", password: "password123", device_id: "D1" },
      { phone: "080000000099", password: "password123", device_id: "D1" },
      { phone: "089999999999", password: "password123", device_id: "D1" },
    ]) {
      const res = await fetch(`${baseUrl}/wondr/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bad),
      });
      expect(res.status).toBe(401);
      expect(await jsonOf(res)).toMatchObject({ error: { code: "INVALID_CREDENTIALS" } });
    }
  });

  test("/wondr/auth/refresh rotation, theft reuse detection, and /wondr/auth/logout", async () => {
    const { baseUrl } = await startTestApp({ store, clock: () => now });

    // Rotate SIM-TOKEN-01B
    const rotateRes = await fetch(`${baseUrl}/wondr/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: "SIM-TOKEN-01B", device_id: "SIM-DEVICE-01" }),
    });
    expect(rotateRes.status).toBe(200);
    const rotated = await jsonOf(rotateRes);
    expect(rotated.refresh_token).not.toBe("SIM-TOKEN-01B");

    const oldRow = store.refreshTokens.find((t) => t.tokenHash === sha256Hex("SIM-TOKEN-01B"))!;
    const newRow = store.refreshTokens.find(
      (t) => t.tokenHash === sha256Hex(rotated.refresh_token),
    )!;
    expect(oldRow.revokedAt).not.toBeNull();
    expect(oldRow.replacedBy).toBe(newRow.id);

    // Replay revoked SIM-TOKEN-01B -> 401 and revokes ALL active tokens for SIM-CIF-01
    const replayRes = await fetch(`${baseUrl}/wondr/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: "SIM-TOKEN-01B", device_id: "SIM-DEVICE-01" }),
    });
    expect(replayRes.status).toBe(401);
    expect(await jsonOf(replayRes)).toMatchObject({ error: { code: "INVALID_REFRESH_TOKEN" } });
    expect(newRow.revokedAt).not.toBeNull();

    // Newly rotated token is now also rejected due to theft revocation
    const compromisedRes = await fetch(`${baseUrl}/wondr/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: rotated.refresh_token, device_id: "SIM-DEVICE-01" }),
    });
    expect(compromisedRes.status).toBe(401);

    // Seeded revoked token SIM-TOKEN-01A also triggers theft detection (401)
    const seededRevokedRes = await fetch(`${baseUrl}/wondr/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: "SIM-TOKEN-01A", device_id: "SIM-DEVICE-01" }),
    });
    expect(seededRevokedRes.status).toBe(401);

    // Wrong device_id, expired token, unknown token, and inactive customer on refresh
    store.refreshTokens.push({
      id: 1999,
      customerId: 5,
      tokenHash: sha256Hex("SIM-TOKEN-INACTIVE"),
      deviceId: "DEV-INACTIVE",
      expiresAt: new Date(now.getTime() + 60_000),
      revokedAt: null,
      replacedBy: null,
      createdAt: now,
    });
    const inactiveRefresh = await fetch(`${baseUrl}/wondr/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: "SIM-TOKEN-INACTIVE", device_id: "DEV-INACTIVE" }),
    });
    expect(inactiveRefresh.status).toBe(401);

    const unknownRefresh = await fetch(`${baseUrl}/wondr/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: "DOES-NOT-EXIST", device_id: "SIM-DEVICE-03" }),
    });
    expect(unknownRefresh.status).toBe(401);

    const wrongDevice = await fetch(`${baseUrl}/wondr/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: "SIM-TOKEN-03", device_id: "OTHER-DEVICE" }),
    });
    expect(wrongDevice.status).toBe(401);

    const expired = await fetch(`${baseUrl}/wondr/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: "SIM-TOKEN-EXPIRED", device_id: "SIM-DEVICE-03" }),
    });
    expect(expired.status).toBe(401);

    // Logout revokes active SIM-TOKEN-03 and is idempotent
    const logout1 = await fetch(`${baseUrl}/wondr/auth/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: "SIM-TOKEN-03" }),
    });
    expect(logout1.status).toBe(200);
    expect(await jsonOf(logout1)).toEqual({ revoked: true });

    const refreshAfterLogout = await fetch(`${baseUrl}/wondr/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: "SIM-TOKEN-03", device_id: "SIM-DEVICE-03" }),
    });
    expect(refreshAfterLogout.status).toBe(401);

    const logoutUnknown = await fetch(`${baseUrl}/wondr/auth/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: "NON-EXISTENT-TOKEN" }),
    });
    expect(logoutUnknown.status).toBe(200);
    expect(await jsonOf(logoutUnknown)).toEqual({ revoked: true });
  });

  test("validation errors, malformed JSON, 404, and 500 never leak secrets", async () => {
    const logged: string[] = [];
    const { baseUrl } = await startTestApp({
      store,
      logError: (msg) => logged.push(msg),
    });

    const badDate = await fetch(`${baseUrl}/mb/customers/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phone: "080000000001",
        birth_date: "2026-02-30",
        mother_maiden_name: "Ibu",
      }),
    });
    expect(badDate.status).toBe(400);
    expect(await jsonOf(badDate)).toMatchObject({ error: { code: "VALIDATION_ERROR" } });

    const badCardId = await fetch(`${baseUrl}/mb/cards/not-a-number/block`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cif: "SIM-CIF-01",
        reason: "LOST",
        blocked_by_ref: "A1",
        source_ref: "C1",
      }),
    });
    expect(badCardId.status).toBe(400);

    const malformed = await fetch(`${baseUrl}/wondr/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad json",
    });
    expect(malformed.status).toBe(400);
    expect(await jsonOf(malformed)).toEqual({
      error: { code: "BAD_REQUEST", message: "Malformed JSON body" },
    });

    const notFound = await fetch(`${baseUrl}/unknown/path`);
    expect(notFound.status).toBe(404);
    expect(await jsonOf(notFound)).toEqual({
      error: { code: "NOT_FOUND", message: "Route not found" },
    });

    store.unexpectedError = new Error("ORA-00942: table or view does not exist");
    const boom = await fetch(`${baseUrl}/wondr/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phone: "080000000001",
        password: "super-secret-password-do-not-log",
        device_id: "DEV-1",
      }),
    });
    expect(boom.status).toBe(500);
    expect(await jsonOf(boom)).toEqual({
      error: { code: "INTERNAL_ERROR", message: "Internal server error" },
    });
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain("super-secret-password-do-not-log");
    expect(logged[0]).toContain("POST");
    expect(logged[0]).toContain("500");
  });
});
