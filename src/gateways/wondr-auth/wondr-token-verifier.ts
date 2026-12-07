/** The customer a valid Wondr access token stands for. */
export type WondrCustomer = {
  cif: string;
  wondrUserId: string;
  fullName: string;
  phone: string | null;
  deviceId: string;
  expiresAt: Date;
};

/**
 * Gateway to Wondr Auth (the bank app's login, db-spec §9): checks the RS256 access token a customer
 * sends and turns its claims into a `WondrCustomer`. Implementations: jwks-wondr-token-verifier.ts
 * (real, keys from the JWKS endpoint, built in ./index.ts) or a fake in tests.
 */
export interface WondrTokenVerifier {
  /**
   * The customer behind the token, or null when it is not a valid Wondr access token (bad signature,
   * expired, wrong issuer/audience/algorithm, claims missing). Throws `AppError("SERVICE_UNAVAILABLE")`
   * when the keys cannot be fetched: that is our dependency failing, not a bad token.
   */
  verify(token: string): Promise<WondrCustomer | null>;
}
