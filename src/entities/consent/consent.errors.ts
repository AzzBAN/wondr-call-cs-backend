import { DomainError } from "../domain-error";

export class InvalidConsentInput extends DomainError {
  readonly code = "INVALID_CONSENT_INPUT";
}

export class ConsentAlreadyRecorded extends DomainError {
  readonly code = "CONSENT_ALREADY_RECORDED";
  constructor() {
    super("The recording consent for this call was already answered");
  }
}
