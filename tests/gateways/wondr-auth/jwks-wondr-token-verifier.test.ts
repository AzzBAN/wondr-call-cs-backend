import { afterAll, describe, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { makeJwtSigner } from "../../../core-sim/crypto";
import { makeJwksWondrTokenVerifier } from "../../../src/gateways/wondr-auth/jwks-wondr-token-verifier";
import { AppError } from "../../../src/shared/app-error";

const ISSUER = "http://wondr.test/wondr";
const AUDIENCE = "wondr-cs";

type Key = { kid: string; privateKey: CryptoKey; jwk: JWK };
async function newKey(kid: string): Promise<Key> {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  return { kid, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" } };
}

const CLAIMS = { sub: "wondr-1", cif: "CIF-1", name: "Nadia Putri", phone: "0812", device_id: "dev-1" };
async function sign(key: Key, claims: Record<string, unknown> = CLAIMS, o: { iss?: string; aud?: string; exp?: number } = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: key.kid })
    .setIssuer(o.iss ?? ISSUER)
    .setAudience(o.aud ?? AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(o.exp ?? now + 600)
    .sign(key.privateKey);
}

/** A JWKS endpoint whose behaviour tests switch at will. */
type Mode = "ok" | "http500" | "garbage" | "hang";
const state: { mode: Mode; keys: JWK[]; hits: number } = { mode: "ok", keys: [], hits: 0 };
const servers: ReturnType<typeof Bun.serve>[] = [];
function serve(port = 0) {
  const server = Bun.serve({
    port,
    async fetch() {
      state.hits++;
      if (state.mode === "http500") return new Response("boom", { status: 500 });
      if (state.mode === "garbage") return new Response("<html>not json</html>", { headers: { "content-type": "application/json" } });
      if (state.mode === "hang") return new Promise<Response>(() => {});
      return Response.json({ keys: state.keys });
    },
  });
  servers.push(server);
  return server;
}
afterAll(() => {
  for (const s of servers) void s.stop(true);
});

function verifier(url: string, o: { cooldownMs?: number; timeoutMs?: number } = {}) {
  return makeJwksWondrTokenVerifier({ jwksUrl: url, issuer: ISSUER, audience: AUDIENCE, cooldownMs: o.cooldownMs ?? 0, timeoutMs: o.timeoutMs ?? 1000 });
}
function reset(keys: JWK[]) {
  state.mode = "ok";
  state.keys = keys;
  state.hits = 0;
}

describe("JwksWondrTokenVerifier", () => {
  test("a valid token becomes a customer identity", async () => {
    const key = await newKey("k1");
    reset([key.jwk]);
    const url = `http://localhost:${serve().port}/jwks`;
    const result = await verifier(url).verify(await sign(key));
    expect(result).toEqual({
      cif: "CIF-1",
      wondrUserId: "wondr-1",
      fullName: "Nadia Putri",
      phone: "0812",
      deviceId: "dev-1",
      expiresAt: expect.any(Date),
    });
  });

  test("accepts a token minted by core-sim", async () => {
    const signer = makeJwtSigner({ issuer: ISSUER, audience: AUDIENCE });
    state.mode = "ok";
    state.keys = signer.jwks().keys as unknown as JWK[];
    const url = `http://localhost:${serve().port}/jwks`;
    const token = signer.signAccessToken({ wondrUserId: "u-1", cif: "SIM-CIF-01", fullName: "Nadia", phone: "0812", deviceId: "SIM-DEVICE-01" }, new Date());
    expect((await verifier(url).verify(token))?.cif).toBe("SIM-CIF-01");
  });

  test("wrong issuer, wrong audience and expired tokens are refused", async () => {
    const key = await newKey("k1");
    reset([key.jwk]);
    const v = verifier(`http://localhost:${serve().port}/jwks`);
    expect(await v.verify(await sign(key, CLAIMS, { iss: "http://evil.test" }))).toBeNull();
    expect(await v.verify(await sign(key, CLAIMS, { aud: "other-app" }))).toBeNull();
    expect(await v.verify(await sign(key, CLAIMS, { exp: Math.floor(Date.now() / 1000) - 10 }))).toBeNull();
  });

  test("a token signed by an unknown key is refused", async () => {
    const key = await newKey("k1");
    const attacker = await newKey("k1"); // same kid, different key
    reset([key.jwk]);
    expect(await verifier(`http://localhost:${serve().port}/jwks`).verify(await sign(attacker))).toBeNull();
  });

  test("only RS256: HS256 (also keyed with the public key), none and RS512 are refused", async () => {
    const key = await newKey("k1");
    reset([key.jwk]);
    const v = verifier(`http://localhost:${serve().port}/jwks`);
    const now = Math.floor(Date.now() / 1000);
    const base = { ...CLAIMS, iss: ISSUER, aud: AUDIENCE, exp: now + 600 };

    // Algorithm confusion: HMAC keyed with the public modulus.
    const hs = await new SignJWT(base).setProtectedHeader({ alg: "HS256", kid: "k1" }).sign(new TextEncoder().encode(String(key.jwk.n)));
    expect(await v.verify(hs)).toBeNull();

    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    expect(await v.verify(`${b64({ alg: "none", kid: "k1" })}.${b64(base)}.`)).toBeNull();

    const { privateKey } = await generateKeyPair("RS512", { extractable: true });
    const rs512 = await new SignJWT(base).setProtectedHeader({ alg: "RS512", kid: "k1" }).sign(privateKey);
    expect(await v.verify(rs512)).toBeNull();
  });

  test("claims are validated: missing, empty, oversized or wrongly typed claims are refused", async () => {
    const key = await newKey("k1");
    reset([key.jwk]);
    const v = verifier(`http://localhost:${serve().port}/jwks`);
    for (const bad of [
      { ...CLAIMS, cif: undefined },
      { ...CLAIMS, cif: "" },
      { ...CLAIMS, cif: "C".repeat(21) },
      { ...CLAIMS, sub: undefined },
      { ...CLAIMS, name: undefined },
      { ...CLAIMS, device_id: undefined },
      { ...CLAIMS, device_id: "d".repeat(65) },
      { ...CLAIMS, cif: 12345 },
      { ...CLAIMS, phone: "0".repeat(21) },
    ]) {
      expect(await v.verify(await sign(key, bad))).toBeNull();
    }
    // A missing or null phone is fine; it just is not known.
    expect((await v.verify(await sign(key, { ...CLAIMS, phone: undefined })))?.phone).toBeNull();
  });

  test("garbage tokens are refused without touching the JWKS endpoint", async () => {
    const key = await newKey("k1");
    reset([key.jwk]);
    const v = verifier(`http://localhost:${serve().port}/jwks`);
    for (const t of ["", "abc", "a.b.c", "x".repeat(10_000)]) expect(await v.verify(t)).toBeNull();
    expect(state.hits).toBe(0);
  });

  test("a restarted issuer with a new kid is picked up without restarting the backend", async () => {
    const before = await newKey("kid-before");
    const after = await newKey("kid-after");
    reset([before.jwk]);
    const v = verifier(`http://localhost:${serve().port}/jwks`);
    expect(await v.verify(await sign(before))).not.toBeNull();

    state.keys = [after.jwk]; // core-sim restarted: new key pair, new kid
    expect(await v.verify(await sign(after))).not.toBeNull();
    // The old key is gone with the old process.
    expect(await v.verify(await sign(before))).toBeNull();
  });

  test("unreachable, failing or garbled JWKS is SERVICE_UNAVAILABLE, never a 401-style null", async () => {
    const key = await newKey("k1");
    reset([key.jwk]);
    const token = await sign(key);
    const server = serve();
    const url = `http://localhost:${server.port}/jwks`;

    state.mode = "http500";
    await expect(verifier(url).verify(token)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    state.mode = "garbage";
    await expect(verifier(url).verify(token)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

    state.mode = "hang";
    const started = Date.now();
    await expect(verifier(url, { timeoutMs: 50 }).verify(token)).rejects.toBeInstanceOf(AppError);
    expect(Date.now() - started).toBeLessThan(1000);

    await server.stop(true);
    await expect(verifier(url).verify(token)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", status: 503 });
  });

  test("recovers by itself when the JWKS endpoint comes back", async () => {
    const key = await newKey("k1");
    reset([key.jwk]);
    const v = verifier(`http://localhost:${serve().port}/jwks`);
    const token = await sign(key);
    state.mode = "http500";
    await expect(v.verify(token)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    state.mode = "ok";
    expect(await v.verify(token)).not.toBeNull();
  });

  test("an error never carries the token", async () => {
    const key = await newKey("k1");
    reset([key.jwk]);
    state.mode = "http500";
    const token = await sign(key);
    const err = await verifier(`http://localhost:${serve().port}/jwks`).verify(token).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(JSON.stringify([(err as AppError).message, (err as AppError).details])).not.toContain(token);
  });
});
