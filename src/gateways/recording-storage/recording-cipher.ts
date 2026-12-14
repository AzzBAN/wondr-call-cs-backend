import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { AppError } from "../../shared/app-error";

// Object format: "WREC1" | keyIdLen:u8 | keyId | iv(12) | ciphertext | tag(16).
// AES-256-GCM with AAD = callUuid, so an object copied to another call's path fails to decrypt.
// Each object names the key that sealed it, which is what makes key rotation work.

const MAGIC = Buffer.from("WREC1", "ascii");
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;

export type RecordingKeys = { activeKeyId: string; keys: ReadonlyMap<string, Buffer> };

export interface RecordingCipher {
  seal(callUuid: string, plain: Uint8Array): Uint8Array;
  /** Throws AppError 500 when the format, key id, tag or AAD does not match. */
  open(callUuid: string, sealed: Uint8Array): Uint8Array;
}

/** Parses `id:base64,id:base64` (each key 32 bytes). Throws a plain Error with a safe message. */
export function parseRecordingKeys(raw: string, activeKeyId: string): RecordingKeys {
  const keys = new Map<string, Buffer>();
  for (const part of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
    const sep = part.indexOf(":");
    const id = part.slice(0, sep);
    if (sep < 1 || !/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new Error("recording key entries must look like <id>:<base64>");
    if (keys.has(id)) throw new Error(`duplicate recording key id ${id}`);
    const key = Buffer.from(part.slice(sep + 1), "base64");
    if (key.length !== KEY_LENGTH) throw new Error(`recording key ${id} must decode to ${KEY_LENGTH} bytes`);
    keys.set(id, key);
  }
  if (keys.size === 0) throw new Error("no recording keys configured");
  if (!keys.has(activeKeyId)) throw new Error(`active recording key ${activeKeyId} is not in the key list`);
  return { activeKeyId, keys };
}

export function makeRecordingCipher({ activeKeyId, keys }: RecordingKeys): RecordingCipher {
  const activeKey = keys.get(activeKeyId);
  if (!activeKey) throw new Error(`active recording key ${activeKeyId} is not in the key list`);
  const keyIdBytes = Buffer.from(activeKeyId, "ascii");

  const fail = (cause?: unknown) =>
    new AppError("INTERNAL_ERROR", "Recording could not be decrypted", cause === undefined ? undefined : { cause });

  const cipherImpl: RecordingCipher = {
    seal(callUuid, plain) {
      const iv = randomBytes(IV_LENGTH);
      const cipher = createCipheriv("aes-256-gcm", activeKey, iv, { authTagLength: TAG_LENGTH });
      cipher.setAAD(Buffer.from(callUuid, "utf8"));
      const body = Buffer.concat([cipher.update(plain), cipher.final()]);
      return Buffer.concat([MAGIC, Buffer.from([keyIdBytes.length]), keyIdBytes, iv, body, cipher.getAuthTag()]);
    },

    open(callUuid, sealed) {
      const buf = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
      if (buf.length < MAGIC.length + 1 || !buf.subarray(0, MAGIC.length).equals(MAGIC)) throw fail();
      const idLen = buf[MAGIC.length]!;
      const ivStart = MAGIC.length + 1 + idLen;
      const bodyStart = ivStart + IV_LENGTH;
      if (buf.length < bodyStart + TAG_LENGTH) throw fail();
      const key = keys.get(buf.subarray(MAGIC.length + 1, ivStart).toString("ascii"));
      if (!key) throw fail();
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(ivStart, bodyStart), { authTagLength: TAG_LENGTH });
        decipher.setAAD(Buffer.from(callUuid, "utf8"));
        decipher.setAuthTag(buf.subarray(buf.length - TAG_LENGTH));
        return Buffer.concat([decipher.update(buf.subarray(bodyStart, buf.length - TAG_LENGTH)), decipher.final()]);
      } catch (err) {
        throw fail(err);
      }
    },
  };
  return Object.freeze(cipherImpl);
}
