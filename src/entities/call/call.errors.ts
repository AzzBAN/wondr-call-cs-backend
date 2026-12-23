import { DomainError } from "../domain-error";
import type { CallStatus } from "./call-session.entity";

export class InvalidCallInput extends DomainError {
  readonly code = "INVALID_CALL_INPUT";
}

export class InvalidCallTransition extends DomainError {
  readonly code = "INVALID_CALL_TRANSITION";
  constructor(from: CallStatus, to: CallStatus) {
    super(`Call cannot go from ${from} to ${to}`);
  }
}

export class AgentNotAssigned extends DomainError {
  readonly code = "AGENT_NOT_ASSIGNED";
  constructor() {
    super("This call is not assigned to you");
  }
}

export class CallNotOngoing extends DomainError {
  readonly code = "CALL_NOT_ONGOING";
  constructor() {
    super("This action is only allowed during an ongoing call");
  }
}

export class VerificationNotRequired extends DomainError {
  readonly code = "VERIFICATION_NOT_REQUIRED";
  constructor() {
    super("Caller is already identified; verification is not needed");
  }
}

export class VerificationLimitReached extends DomainError {
  readonly code = "VERIFICATION_LIMIT_REACHED";
  constructor() {
    super("Verification failed too many times for this call");
  }
}

export class CallerNotVerified extends DomainError {
  readonly code = "CALLER_NOT_VERIFIED";
  constructor(message = "Caller must be logged in or verified before card or account actions") {
    super(message);
  }
}

/** A verified guest must also recognise their recent transactions before card and fraud actions. */
export class TransactionCheckRequired extends DomainError {
  readonly code = "TRANSACTION_CHECK_REQUIRED";
  constructor() {
    super("Confirm the caller's recent transactions first");
  }
}

export class TransactionsNotViewed extends DomainError {
  readonly code = "TRANSACTIONS_NOT_VIEWED";
  constructor() {
    super("Look up the caller's recent transactions first");
  }
}

export class CallAlreadyOnHold extends DomainError {
  readonly code = "CALL_ALREADY_ON_HOLD";
  constructor() {
    super("Call is already on hold");
  }
}

export class CallNotOnHold extends DomainError {
  readonly code = "CALL_NOT_ON_HOLD";
  constructor() {
    super("Call is not on hold");
  }
}


export class CallAlreadyEnded extends DomainError {
  readonly code = "CALL_ALREADY_ENDED";
  constructor() {
    super("The call has already ended");
  }
}
