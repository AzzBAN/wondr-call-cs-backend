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

export function makeS3RecordingStorage({ s3, cipher }: { s3: S3Like; cipher: RecordingCipher }): RecordingStorage {
  /** S3 failures become UPSTREAM_ERROR with the cause attached; the message never names the object. */
  async function guard<T>(what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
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

    async delete(storagePath) {
      // Bun's S3 delete answers 204 for a missing key; a 404 from other servers is also fine.
      try {
        await s3.delete(storagePath);
      } catch (err) {
        if (isNotFound(err)) return;
        logger.warn(`Recording storage delete failed: ${err instanceof Error ? err.name : "error"}`);
        throw upstreamError("Recording storage delete failed", { cause: sanitized(err) });
      }
    },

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
