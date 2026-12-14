// Builds the real recording storage from config. Use cases receive it through use-cases/index.ts.
import { config } from "../../config";
import { AppError } from "../../shared/app-error";
import type { RecordingStorage } from "./recording-storage";
import { makeRecordingCipher, parseRecordingKeys } from "./recording-cipher";
import { makeS3Client, makeS3RecordingDeleter, makeS3RecordingStorage } from "./s3-recording-storage";

const { enabled, storage, encryptionKeys, activeKeyId, storageTimeoutMs } = config.recording;
const s3Configured = storage.accessKeyId !== "" && storage.secretAccessKey !== "";

const disabled = () => Promise.reject(new AppError("SERVICE_UNAVAILABLE", "Call recording is disabled"));

// config.ts has already checked the keys and S3 credentials when recording is enabled.
export const recordingStorage: RecordingStorage = enabled
  ? makeS3RecordingStorage({
      s3: makeS3Client(storage),
      cipher: makeRecordingCipher(parseRecordingKeys(encryptionKeys, activeKeyId)),
      timeoutMs: storageTimeoutMs,
    })
  : Object.freeze({ put: disabled, get: disabled, delete: disabled, ping: disabled });

/**
 * What the retention sweep deletes with. While recording is disabled but S3 credentials are still set, a delete-only
 * client (no encryption keys needed) keeps purging what was recorded before. null: S3 is not configured at all.
 */
export const recordingPurgeStorage: Pick<RecordingStorage, "delete"> | null = enabled
  ? recordingStorage
  : s3Configured
    ? makeS3RecordingDeleter({ s3: makeS3Client(storage), timeoutMs: storageTimeoutMs })
    : null;
