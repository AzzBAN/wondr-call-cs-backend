import { DomainError } from "./domain-error";

export class InvalidCustomerInput extends DomainError {
  readonly code = "INVALID_CUSTOMER_INPUT";
}

export class DuplicateCustomer extends DomainError {
  readonly code = "DUPLICATE_CUSTOMER"
  constructor(cif: string) {
    super(`Customer with CIF ${cif} already exist`)
  }
}
