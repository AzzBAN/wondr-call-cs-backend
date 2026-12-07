import type { CallSessionSummary } from "../entities/call/call-session.entity";
import {
  Cif,
  Customer,
  toCustomerSummary,
  type CustomerSummary,
  type UpdateCustomerProfileInput,
} from "../entities/customer/customer.entity";
import { DuplicateCustomer } from "../entities/customer/customer.errors";
import type { CallSessionRepository } from "../repositories/call-sessions.repo";
import type { CustomerRepository } from "../repositories/customers.repo";
import type { Transaction, Tx } from "../repositories/types";
import { notFound } from "../shared/app-error";
import type { Page, PageParams } from "../shared/page";

export type UpsertCustomerInput = {
  cif: string;
  wondrUserId?: string | null;
  fullName: string;
  phone?: string | null;
};

export type CreateCustomerInput = UpsertCustomerInput;

export type UpdateCustomerInput = { cif: string } & UpdateCustomerProfileInput;

export type ListCustomerCallsInput = {
  cif: string;
  from: Date | null;
  to: Date | null;
  page: number;
  pageSize: number;
};

export type CustomerDeleted = {
  cif: string;
  deleted: true;
};

export interface CustomerUseCases {
  /**
   * Makes sure a CUSTOMER row exists for this CIF and is up to date (spec §5 CUSTOMER).
   * Used by the call use cases for authenticated calls (wondr token claims) and for verified guests
   * (core banking response). Takes the caller's `tx`, so it commits together with the call.
   */
  upsertCustomer(tx: Tx, input: UpsertCustomerInput): Promise<CustomerSummary>;
  /** POST /api/customers: creates a customer record. Duplicate CIF / wondrUserId → 409. */
  createCustomer(input: CreateCustomerInput): Promise<CustomerSummary>;
  /** GET /api/customers: paged search by CIF, phone or name. */
  listCustomers(params: PageParams): Promise<Page<CustomerSummary>>;
  /** GET /api/customers/:cif. Throws 404 when the CIF is unknown. */
  getCustomer(input: { cif: string }): Promise<CustomerSummary>;
  /** PATCH /api/customers/:cif: updates profile fields (null clears optional fields). Unknown CIF → 404. */
  updateCustomer(input: UpdateCustomerInput): Promise<CustomerSummary>;
  /** DELETE /api/customers/:cif: deletes customer if no call history exists; 409 CUSTOMER_HAS_CALLS otherwise. */
  deleteCustomer(input: { cif: string }): Promise<CustomerDeleted>;
  /** GET /api/customers/:cif/calls: paged call history in `[from, to)` for a customer. Unknown CIF → 404. */
  listCustomerCalls(input: ListCustomerCallsInput): Promise<Page<CallSessionSummary>>;
}

export type CustomerUseCaseDeps = {
  customerRepository: CustomerRepository;
  callSessionRepository: Pick<CallSessionRepository, "listByCustomer">;
  transaction: Transaction;
  clock: () => Date;
};

export function makeCustomerUseCases({
  customerRepository,
  callSessionRepository,
  transaction,
  clock,
}: CustomerUseCaseDeps): CustomerUseCases {
  const useCases: CustomerUseCases = {
    async upsertCustomer(tx, input) {
      const cif = Cif.of(input.cif);
      const now = clock();

      const existing = await customerRepository.findByCif(tx, cif);
      if (existing) {
        if (existing.syncProfile(input, now)) await customerRepository.save(tx, existing);
        return toCustomerSummary(existing);
      }

      const customer = Customer.register({ ...input, cif, now });
      try {
        await customerRepository.save(tx, customer);
        return toCustomerSummary(customer);
      } catch (err) {
        // Two first-time requests for the same CIF at once: the other one inserted first. Use its row.
        if (!(err instanceof DuplicateCustomer)) throw err;
        const winner = await customerRepository.findByCif(tx, cif);
        if (!winner) throw err;
        if (winner.syncProfile(input, now)) await customerRepository.save(tx, winner);
        return toCustomerSummary(winner);
      }
    },

    async createCustomer(input) {
      return transaction(async (tx) => {
        const cif = Cif.of(input.cif);
        const customer = Customer.register({ ...input, cif, now: clock() });
        await customerRepository.save(tx, customer);
        return toCustomerSummary(customer);
      });
    },

    listCustomers(params) {
      return customerRepository.list(params);
    },

    async getCustomer({ cif }) {
      const customer = await customerRepository.findSummaryByCif(Cif.of(cif).value);
      if (!customer) throw notFound("Customer not found");
      return customer;
    },

    async updateCustomer({ cif, ...patch }) {
      const parsedCif = Cif.of(cif);
      return transaction(async (tx) => {
        const customer = await customerRepository.findByCif(tx, parsedCif);
        if (!customer) throw notFound("Customer not found");
        customer.updateProfile(patch, clock());
        await customerRepository.save(tx, customer);
        return toCustomerSummary(customer);
      });
    },

    async deleteCustomer({ cif }) {
      const parsedCif = Cif.of(cif);
      return transaction(async (tx) => {
        const customer = await customerRepository.findByCif(tx, parsedCif);
        if (!customer) throw notFound("Customer not found");
        await customerRepository.remove(tx, customer);
        return { cif: parsedCif.value, deleted: true as const };
      });
    },

    async listCustomerCalls({ cif, from, to, page, pageSize }) {
      const customer = await useCases.getCustomer({ cif });
      return callSessionRepository.listByCustomer({ customerId: customer.id, from, to, page, pageSize });
    },
  };
  return Object.freeze(useCases);
}
