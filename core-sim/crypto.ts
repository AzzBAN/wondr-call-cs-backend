import {
  createHash,
  createPrivateKey,
  createPublicKey,
  createSign,
  generateKeyPairSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export const SEED_PASSWORD_PLACEHOLDER = "HASH-SIMULASI-BUKAN-PASSWORD";
export const ACCESS_TOKEN_TTL_SEC = 900; // 15 minutes (db-spec.md §9)
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (db-spec.md §9)

export type AccessTokenClaims = {
  wondrUserId: string;
  cif: string;
  fullName: string;
  phone: string;
  deviceId: string;
};

export type RsaPublicJwk = {
  kty: "RSA";
  use: "sig";
  alg: "RS256";
  kid: string;
  n: string;
  e: string;
};

export type JwksDocument = {
  keys: RsaPublicJwk[];
};

export type JwtSigner = {
  readonly kid: string;
  readonly accessTtlSec: number;
  jwks(): JwksDocument;
  signAccessToken(claims: AccessTokenClaims, now: Date): string;
};

export type JwtSignerOptions = {
  privateKeyPem?: string;
  issuer: string;
  audience: string;
  accessTtlSec?: number;
};

/** Builds an RS256 JWT signer and matching JWKS document from a PEM private key or an ephemeral 2048-bit RSA keypair. */
export function makeJwtSigner(opts: JwtSignerOptions): JwtSigner {
  const accessTtlSec = opts.accessTtlSec ?? ACCESS_TOKEN_TTL_SEC;
  const privateKey = opts.privateKeyPem
    ? createPrivateKey(opts.privateKeyPem)
    : generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;

  const publicKey = createPublicKey(privateKey);
  const jwk = publicKey.export({ format: "jwk" });
  if (jwk.kty !== "RSA" || typeof jwk.n !== "string" || typeof jwk.e !== "string") {
    throw new Error("Expected an RSA keypair for core-sim JWT signing");
  }

  const n = jwk.n;
  const e = jwk.e;
  const kid = createHash("sha256").update(`${n}.${e}`, "utf8").digest("hex").slice(0, 16);

  return {
    kid,
    accessTtlSec,
    jwks(): JwksDocument {
      return {
        keys: [{ kty: "RSA", use: "sig", alg: "RS256", kid, n, e }],
      };
    },
    signAccessToken(claims: AccessTokenClaims, now: Date): string {
      const iat = Math.floor(now.getTime() / 1000);
      const exp = iat + accessTtlSec;
      const header = { alg: "RS256", typ: "JWT", kid };
      const payload = {
        sub: claims.wondrUserId,
        cif: claims.cif,
        name: claims.fullName,
        phone: claims.phone,
        device_id: claims.deviceId,
        iss: opts.issuer,
        aud: opts.audience,
        iat,
        exp,
      };
      const encodedHeader = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
      const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      const signingInput = `${encodedHeader}.${encodedPayload}`;

      const signer = createSign("RSA-SHA256");
      signer.update(signingInput, "utf8");
      signer.end();
      const signature = signer.sign(privateKey).toString("base64url");
      return `${signingInput}.${signature}`;
    },
  };
}

/** Lowercase 64-char SHA-256 hex digest, matching Oracle LOWER(RAWTOHEX(STANDARD_HASH(..., 'SHA256'))). */
export function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

/** Generates an opaque 256-bit base64url refresh token. */
export function generateRefreshToken(): string {
  return randomBytes(32).toString("base64url");
}

function constantTimeEquals(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

/**
 * Verifies a customer's password against a BCrypt hash or, exclusively for seeded placeholder rows
 * (`HASH-SIMULASI-BUKAN-PASSWORD`), against the configured dev password in constant time.
 */
export async function verifyCustomerPassword(
  plain: string,
  passwordHash: string | null,
  devPassword?: string,
): Promise<boolean> {
  if (passwordHash === null) return false;
  if (passwordHash === SEED_PASSWORD_PLACEHOLDER) {
    return devPassword ? constantTimeEquals(plain, devPassword) : false;
  }
  try {
    return await Bun.password.verify(plain, passwordHash);
  } catch {
    return false;
  }
}

/** Constant-time comparison for X-API-Key header values via equal-length SHA-256 digests. */
export function matchesApiKey(expected: string, provided: string | undefined): boolean {
  if (!provided) return false;
  return constantTimeEquals(expected, provided);
}

/** Masks all but the last 4 characters of an account number (e.g. "******5678", "******C-01"). */
export function maskAccountNumber(accountNumber: string): string {
  return accountNumber.length <= 4
    ? accountNumber
    : "*".repeat(accountNumber.length - 4) + accountNumber.slice(-4);
}

/** Generates a 21-char unique block reference matching `BLK-YYYYMMDD-XXXXXXXX` (fits VARCHAR2(30)). */
export function generateBlockRef(now: Date): string {
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  return `BLK-${yyyy}${mm}${dd}-${randomBytes(4).toString("hex").toUpperCase()}`;
}
