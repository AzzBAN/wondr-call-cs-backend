import type { CustomerRepository } from "../repositories/customers.repo";
import type { Tx } from "../repositories/types";
import { Cif, Customer, toCustomerSummary, type CustomerSummary } from "../entities/customer.entity";
import { DuplicateCustomer } from "../entities/customer.errors";
import { notFound } from "../shared/app-error";
import type { Page, PageParams } from "../shared/page";

export type UpsertCustomerInput = {
  cif: string;
  wondrUserId?: string | null;
  fullName: string;
  phone?: string | null;
};

export interface CustomerUseCases {
  /**
   * Makes sure a CUSTOMER row exists for this CIF and is up to date (spec §5 CUSTOMER).
   * Used by the call use cases for authenticated calls (wondr token claims) and for verified guests
   * (core banking response). Takes the caller's `tx`, so it commits together with the call.
   */
  upsertCustomer(tx: Tx, input: UpsertCustomerInput): Promise<CustomerSummary>;
  /** GET /api/customers: paged search by CIF, phone or name. */
  listCustomers(params: PageParams): Promise<Page<CustomerSummary>>;
  /** GET /api/customers/:cif. Throws 404 when the CIF is unknown. */
  getCustomer(input: { cif: string }): Promise<CustomerSummary>;
}

export type CustomerUseCaseDeps = { customerRepository: CustomerRepository; clock: () => Date };

export function makeCustomerUseCases({ customerRepository, clock }: CustomerUseCaseDeps): CustomerUseCases {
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

    listCustomers(params) {
      return customerRepository.list(params);
    },

    async getCustomer({ cif }) {
      const customer = await customerRepository.findSummaryByCif(Cif.of(cif).value);
      if (!customer) throw notFound("Customer not found");
      return customer;
    },
  };
  return Object.freeze(useCases);
}
