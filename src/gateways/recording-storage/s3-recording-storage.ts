import { AppError, upstreamError } from "../../shared/app-error";
import { logger } from "../../shared/logger";
import type { RecordingCipher } from "./recording-cipher";
import type { RecordingStorage } from "./recording-storage";

export type S3RecordingStorageConfig = {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
};

/** The slice of Bun.S3Client we use, so tests can pass a client pointed at a fake endpoint. */
export type S3Like = Pick<Bun.S3Client, "write" | "file" | "delete" | "list">;

export function makeS3Client(cfg: S3RecordingStorageConfig): Bun.S3Client {
  // Path-style addressing: self-hosted S3 servers (RustFS, MinIO) expect http://host:9000/<bucket>/<key>.
  return new Bun.S3Client({ ...cfg, virtualHostedStyle: false });
}

/** Object path: recordings/<yyyy>/<mm>/<callUuid>-<epoch ms>.ogg.enc (UTC). Deterministic per call start. */
function storagePathOf(callUuid: string, startedAt: Date): string {
  const yyyy = startedAt.getUTCFullYear();
  const mm = String(startedAt.getUTCMonth() + 1).padStart(2, "0");
  return `recordings/${yyyy}/${mm}/${callUuid}-${startedAt.getTime()}.ogg.enc`;
}

/** Bun's S3Error carries the object key in `path`; keep only its name and code in anything that gets logged. */
function sanitized(err: unknown): Error {
  const code = (err as { code?: unknown } | null)?.code;
  const name = err instanceof Error ? err.name : "error";
  return new Error(typeof code === "string" ? `${name} ${code}` : name);
}

/** Default deadline of one storage operation (S3_TIMEOUT_MS). */
export const DEFAULT_S3_TIMEOUT_MS = 30_000;

class StorageTimeout extends Error {
  override name = "TimeoutError";
}

/**
 * Bun's S3 calls take no AbortSignal: stop waiting after `ms` instead, so a hung bucket cannot hold up a request or a
 * sweep forever. The request itself may still finish later; every operation here is idempotent.
 */
async function withDeadline<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StorageTimeout(`no answer within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([fn(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Delete one object; a missing one is fine. Shared by the full storage and the purge-only deleter. */
async function deleteObject(s3: Pick<S3Like, "delete">, storagePath: string, timeoutMs: number): Promise<void> {
  // Bun's S3 delete answers 204 for a missing key; a 404 from other servers is also fine.
  try {
    await withDeadline(timeoutMs, () => s3.delete(storagePath));
  } catch (err) {
    if (isNotFound(err)) return;
    logger.warn(`Recording storage delete failed: ${err instanceof Error ? err.name : "error"}`);
    throw upstreamError("Recording storage delete failed", { cause: sanitized(err) });
  }
}

/**
 * Only deletes, needs no encryption keys: the retention sweep keeps purging expired objects with it while recording is
 * disabled (RECORDING_ENABLED=false) but S3 is still configured.
 */
export function makeS3RecordingDeleter({ s3, timeoutMs = DEFAULT_S3_TIMEOUT_MS }: { s3: Pick<S3Like, "delete">; timeoutMs?: number }): Pick<RecordingStorage, "delete"> {
  return Object.freeze({ delete: (storagePath: string) => deleteObject(s3, storagePath, timeoutMs) });
}

export function makeS3RecordingStorage({ s3, cipher, timeoutMs = DEFAULT_S3_TIMEOUT_MS }: { s3: S3Like; cipher: RecordingCipher; timeoutMs?: number }): RecordingStorage {
  /** S3 failures (and no answer within `timeoutMs`) become UPSTREAM_ERROR with the cause attached; the message never names the object. */
  async function guard<T>(what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await withDeadline(timeoutMs, fn);
    } catch (err) {
      if (err instanceof AppError) throw err;
      logger.warn(`Recording storage ${what} failed: ${err instanceof Error ? err.name : "error"}`);
      throw upstreamError(`Recording storage ${what} failed`, { cause: sanitized(err) });
    }
  }

  const storage: RecordingStorage = {
    async put({ callUuid, startedAt, plain }) {
      const storagePath = storagePathOf(callUuid, startedAt);
      const sealed = cipher.seal(callUuid, plain);
      await guard("write", () => s3.write(storagePath, sealed, { type: "application/octet-stream" }));
      return { storagePath };
    },

    async get({ callUuid, storagePath }) {
      const sealed = await guard("read", async () => new Uint8Array(await s3.file(storagePath).arrayBuffer()));
      return cipher.open(callUuid, sealed);
    },

    delete: (storagePath) => deleteObject(s3, storagePath, timeoutMs),

    async ping() {
      // A signed one-key listing fails on bad credentials or a missing bucket (HEAD of a key would not:
      // a missing bucket looks like a missing key). Needs s3:ListBucket on the bucket (rustfs/README.md).
      await guard("ping", () => s3.list({ maxKeys: 1 }));
    },
  };
  return Object.freeze(storage);
}

function isNotFound(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "NoSuchKey" || code === "NotFound";
}
