import { createHash, createHmac } from "node:crypto";

/** One entry of RTCConfiguration.iceServers. */
export type IceServer = { urls: string[]; username: string; credential: string };
export type IceCredentials = { iceServers: IceServer[]; iceExpiresAt: Date };

export interface IceServerIssuer {
  /** Time-limited coturn credentials (use-auth-secret) for `userId`; the id carries no names, phones or CIF. */
  issue(userId: string): IceCredentials;
}

export type IceServerConfig = {
  /** Same value as TURN_SECRET in coturn/.env. */
  secret: string;
  urls: string[];
  ttlSec: number;
  clock: () => Date;
};

/** TURN user for a caller's own call. */
export const callerTurnUser = (callUuid: string) => `call-${callUuid}-caller`;
/** TURN user for an agent. */
export const staffTurnUser = (staffId: number) => `staff-${staffId}`;
/** TURN user for a device outside a call: a hash, so the device id itself never reaches coturn logs. */
export const deviceTurnUser = (deviceId: string) => `device-${createHash("sha256").update(deviceId).digest("hex").slice(0, 16)}`;

/**
 * coturn's REST credentials (coturn/README.md): `username = "<expiryUnix>:<userId>"`,
 * `credential = base64(HMAC-SHA1(TURN_SECRET, username))`. Express and coturn never talk to each other:
 * both just know the secret.
 */
export function makeIceServers({ secret, urls, ttlSec, clock }: IceServerConfig): IceServerIssuer {
  const issuer: IceServerIssuer = {
    issue(userId) {
      // A ":" would end the user part early for coturn, whitespace/control characters corrupt the credential string.
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(userId)) throw new Error("Invalid TURN user id");
      const expiry = Math.floor(clock().getTime() / 1000) + ttlSec;
      const username = `${expiry}:${userId}`;
      const credential = createHmac("sha1", secret).update(username).digest("base64");
      return { iceServers: [{ urls: [...urls], username, credential }], iceExpiresAt: new Date(expiry * 1000) };
    },
  };
  return Object.freeze(issuer);
}
