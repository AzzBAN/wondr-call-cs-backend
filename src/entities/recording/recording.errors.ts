import { DomainError } from "../domain-error";

export class InvalidRecordingInput extends DomainError {
  readonly code = "INVALID_RECORDING_INPUT";
}

export class RecordingWithoutConsent extends DomainError {
  readonly code = "RECORDING_WITHOUT_CONSENT";
  constructor() {
    super("A call can only be recorded when the caller gave consent");
  }
}

export class RecordingAlreadyPurged extends DomainError {
  readonly code = "RECORDING_ALREADY_PURGED";
  constructor() {
    super("This recording was already purged");
  }
}

export class RecordingNotExpired extends DomainError {
  readonly code = "RECORDING_NOT_EXPIRED";
  constructor() {
    super("This recording is still within its retention period");
  }
}
