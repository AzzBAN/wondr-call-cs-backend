import type { CustomerRepository } from "../../src/repositories/customers.repo";
import type { Tx } from "../../src/repositories/types";
import { Cif, Customer, toCustomerSummary } from "../../src/entities/customer.entity";
import { DuplicateCustomer } from "../../src/entities/customer.errors";
import type { PageParams } from "../../src/shared/page";

/** In-memory stand-in for the Oracle customerRepository. Ignores `tx`. */
export class FakeCustomerRepository implements CustomerRepository {
  rows = new Map<string, Customer>();
  saves = 0;
  nextId = 1;
  /** Simulates another request inserting the same CIF just before our INSERT. */
  raceOnNextInsert: Customer | null = null;

  async findByCif(_tx: Tx, cif: Cif) {
    const c = this.rows.get(cif.value);
    return c ? Customer.restore(c.snapshot()) : null;
  }
  async findById(_tx: Tx, id: number) {
    for (const c of this.rows.values()) if (c.id === id) return Customer.restore(c.snapshot());
    return null;
  }
  async save(_tx: Tx, customer: Customer) {
    this.saves++;
    if (customer.id === null) {
      if (this.raceOnNextInsert) {
        this.rows.set(customer.cif.value, this.raceOnNextInsert);
        this.raceOnNextInsert = null;
      }
      if (this.rows.has(customer.cif.value)) throw new DuplicateCustomer(customer.cif.value);
      customer.markSaved(this.nextId++);
    }
    this.rows.set(customer.cif.value, Customer.restore(customer.snapshot()));
  }
  async list({ page, pageSize }: PageParams) {
    const items = [...this.rows.values()].map(toCustomerSummary);
    return { items: items.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: items.length };
  }
  async findSummaryByCif(cif: string) {
    const c = this.rows.get(cif);
    return c ? toCustomerSummary(c) : null;
  }
}
