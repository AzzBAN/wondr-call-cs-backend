import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { z } from "zod";
import { AppError } from "../../shared/app-error";
import type { WondrTokenVerifier } from "./wondr-token-verifier";

export type JwksWondrTokenVerifierOptions = {
  jwksUrl: string;
  issuer: string;
  audience: string;
  /** How long one JWKS request may take. */
  timeoutMs?: number;
  /** Minimum time between JWKS refetches triggered by an unknown `kid` (a restarted issuer has a new one). */
  cooldownMs?: number;
};

const MAX_TOKEN_LENGTH = 4096;

// The claims core-sim/crypto.ts signs. Limits are the CUSTOMER column sizes, so an accepted token
// never trips a validation error later.
const Claims = z.object({
  sub: z.string().min(1).max(64),
  cif: z.string().min(1).max(20),
  name: z.string().min(1).max(100),
  phone: z.string().max(20).nullish(),
  device_id: z.string().min(1).max(64),
});

/** Validates Wondr's RS256 access tokens against its JWKS endpoint (cached, refetched on an unknown kid). */
export function makeJwksWondrTokenVerifier({
  jwksUrl,
  issuer,
  audience,
  timeoutMs = 3000,
  cooldownMs = 5000,
}: JwksWondrTokenVerifierOptions): WondrTokenVerifier {
  const keys = createRemoteJWKSet(new URL(jwksUrl), { timeoutDuration: timeoutMs, cooldownDuration: cooldownMs });

  return {
    async verify(token) {
      if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;

      let payload;
      try {
        ({ payload } = await jwtVerify(token, keys, {
          algorithms: ["RS256"],
          issuer,
          audience,
          requiredClaims: ["exp", "sub"],
        }));
      } catch (err) {
        if (isJwksFailure(err)) {
          // No token, no key id, no URL in the message: only that the issuer's keys are unavailable.
          throw new AppError("SERVICE_UNAVAILABLE", "Wondr Auth is unavailable", { cause: err });
        }
        return null;
      }

      const claims = Claims.safeParse(payload);
      if (!claims.success) return null;
      const c = claims.data;
      return {
        cif: c.cif,
        wondrUserId: c.sub,
        fullName: c.name,
        phone: c.phone || null,
        deviceId: c.device_id,
        expiresAt: new Date(payload.exp! * 1000),
      };
    },
  };
}

/**
 * Tells "we could not get the keys" (fetch failed, timeout, non-200, not JSON, malformed set) from
 * "this token is bad". The first is an outage (503); everything else jose throws is about the token.
 */
function isJwksFailure(err: unknown): boolean {
  if (!(err instanceof errors.JOSEError)) return true; // network errors surface as TypeError/DOMException
  return err instanceof errors.JWKSTimeout || err instanceof errors.JWKSInvalid || err.code === "ERR_JOSE_GENERIC";
}
