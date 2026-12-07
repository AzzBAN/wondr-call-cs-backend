import { DomainError } from "../domain-error";

export class InvalidCustomerInput extends DomainError {
  readonly code = "INVALID_CUSTOMER_INPUT";
}

export class DuplicateCustomer extends DomainError {
  readonly code = "DUPLICATE_CUSTOMER";
  constructor(cif: string) {
    super(`Customer with CIF ${cif} already exist`);
  }
}

export class DuplicateWondrUserId extends DomainError {
  readonly code = "DUPLICATE_CUSTOMER";
  constructor(wondrUserId: string) {
    super(`Customer with wondrUserId ${wondrUserId} already exists`);
  }
}

export class CustomerHasCalls extends DomainError {
  readonly code = "CUSTOMER_HAS_CALLS";
  constructor(cif: string) {
    super(`Cannot delete customer ${cif} because call history exists`);
  }
}
