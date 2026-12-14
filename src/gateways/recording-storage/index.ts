// Builds the real recording storage from config. Use cases receive it through use-cases/index.ts.
import { config } from "../../config";
import { AppError } from "../../shared/app-error";
import type { RecordingStorage } from "./recording-storage";
import { makeRecordingCipher, parseRecordingKeys } from "./recording-cipher";
import { makeS3Client, makeS3RecordingStorage } from "./s3-recording-storage";

const { enabled, storage, encryptionKeys, activeKeyId } = config.recording;

const disabled = () => Promise.reject(new AppError("SERVICE_UNAVAILABLE", "Call recording is disabled"));

// config.ts has already checked the keys and S3 credentials when recording is enabled.
export const recordingStorage: RecordingStorage = enabled
  ? makeS3RecordingStorage({
      s3: makeS3Client(storage),
      cipher: makeRecordingCipher(parseRecordingKeys(encryptionKeys, activeKeyId)),
    })
  : Object.freeze({ put: disabled, get: disabled, delete: disabled, ping: disabled });
