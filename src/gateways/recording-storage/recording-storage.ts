/**
 * Gateway to the recording bucket (S3-compatible, RustFS locally). Objects are AES-256-GCM encrypted
 * before they leave the backend; the bucket is private and never hands out presigned URLs (playback
 * streams through the backend). Use cases depend only on this interface; the implementation is
 * s3-recording-storage.ts, wired in ./index.ts.
 *
 * Call these OUTSIDE the CS database transaction. Object keys and bodies are never logged.
 */
export interface RecordingStorage {
  /** Encrypts and stores. Returns the storage path. Overwrites (idempotent retry). */
  put(input: { callUuid: string; startedAt: Date; plain: Uint8Array }): Promise<{ storagePath: string }>;
  /** Reads and decrypts; throws AppError 500 when the tag or the AAD does not match. */
  get(input: { callUuid: string; storagePath: string }): Promise<Uint8Array>;
  /** Idempotent: a missing object is not an error (compensation after a failed insert, retention purge). */
  delete(storagePath: string): Promise<void>;
  /** Startup / health probe: bucket reachable with these credentials. */
  ping(): Promise<void>;
}
