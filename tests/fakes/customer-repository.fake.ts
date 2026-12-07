import type { CustomerRepository } from "../../src/repositories/customers.repo";
import type { Tx } from "../../src/repositories/types";
import { Cif, Customer, toCustomerSummary } from "../../src/entities/customer/customer.entity";
import { CustomerHasCalls, DuplicateCustomer, DuplicateWondrUserId } from "../../src/entities/customer/customer.errors";
import type { PageParams } from "../../src/shared/page";

/** In-memory stand-in for the Oracle customerRepository. Ignores `tx`. */
export class FakeCustomerRepository implements CustomerRepository {
  rows = new Map<string, Customer>();
  saves = 0;
  nextId = 1;
  /** Simulates another request inserting the same CIF just before our INSERT. */
  raceOnNextInsert: Customer | null = null;
  /** Customer ids referenced by CALL_SESSION rows (triggers CustomerHasCalls on remove). */
  referencedCustomerIds = new Set<number>();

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
    const snap = customer.snapshot();
    const wondrClash =
      snap.wondrUserId !== null &&
      [...this.rows.values()].some(
        (c) => c.cif.value !== snap.cif.value && c.snapshot().wondrUserId === snap.wondrUserId,
      );
    if (wondrClash) throw new DuplicateWondrUserId(snap.wondrUserId!);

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
  async remove(_tx: Tx, customer: Customer) {
    if (customer.id !== null && this.referencedCustomerIds.has(customer.id)) {
      throw new CustomerHasCalls(customer.cif.value);
    }
    this.rows.delete(customer.cif.value);
  }
  async findSummaryById(id: number) {
    for (const c of this.rows.values()) if (c.id === id) return toCustomerSummary(c);
    return null;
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
