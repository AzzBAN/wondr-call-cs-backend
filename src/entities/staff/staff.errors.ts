import { DomainError } from "../domain-error";

export class InvalidStaffInput extends DomainError {
  readonly code = "INVALID_STAFF_INPUT";
}

export class DuplicateStaff extends DomainError {
  readonly code = "DUPLICATE_STAFF";
  constructor(email: string) {
    super(`Staff with email ${email} already exists`);
  }
}

export class InvalidStaffState extends DomainError {
  readonly code = "INVALID_STAFF_STATE";
}

export class NotAnAgent extends DomainError {
  readonly code = "NOT_AN_AGENT";
  constructor() {
    super("Only an AGENT has availability");
  }
}
