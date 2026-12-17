import { describe, expect, test } from "bun:test";
import { CallSession } from "../../src/entities/call/call-session.entity";
import { Cif, Customer, toCustomerSummary } from "../../src/entities/customer/customer.entity";
import {
  CustomerHasCalls,
  DuplicateCustomer,
  DuplicateWondrUserId,
  InvalidCustomerInput,
} from "../../src/entities/customer/customer.errors";
import type { Transaction, Tx } from "../../src/repositories/types";
import { AppError } from "../../src/shared/app-error";
import { makeCustomerUseCases } from "../../src/use-cases/customer.use-cases";
import { FakeCallSessionRepository } from "../fakes/call-session-repository.fake";
import { FakeCustomerRepository } from "../fakes/customer-repository.fake";

const T0 = new Date("2026-12-02T08:00:00Z");
const T1 = new Date("2026-12-02T09:00:00Z");
const tx = {} as Tx; // fakes ignore it
const transaction: Transaction = (fn) => fn(tx);

const make = (
  customerRepository = new FakeCustomerRepository(),
  now = T0,
  callSessionRepository = new FakeCallSessionRepository(),
) => {
  callSessionRepository.customerById = (id) => {
    const found = [...customerRepository.rows.values()].find((c) => c.id === id);
    return found ? toCustomerSummary(found) : null;
  };
  return {
    customerRepository,
    callSessionRepository,
    ...makeCustomerUseCases({ customerRepository, callSessionRepository, transaction, clock: () => now }),
  };
};
describe("upsertCustomer", () => {
  test("creates a new customer and returns a plain summary", async () => {
    const { upsertCustomer } = make();
    const result = await upsertCustomer(tx, { cif: "SIM-CIF-01", fullName: "Nadia Putri", wondrUserId: "SIM-USER-01" });
    expect(result).toEqual({ id: 1, cif: "SIM-CIF-01", wondrUserId: "SIM-USER-01", fullName: "Nadia Putri", phone: null });
  });

  test("updates an existing customer and keeps the same id", async () => {
    const { upsertCustomer } = make();
    await upsertCustomer(tx, { cif: "C1", fullName: "Andi" });
    const result = await upsertCustomer(tx, { cif: "C1", fullName: "Andi Pratama", phone: "0812" });
    expect(result).toMatchObject({ id: 1, fullName: "Andi Pratama", phone: "0812" });
  });

  test("does not write when nothing changed", async () => {
    const { upsertCustomer, customerRepository } = make();
    await upsertCustomer(tx, { cif: "C1", fullName: "Andi" });
    await upsertCustomer(tx, { cif: "C1", fullName: "Andi" });
    expect(customerRepository.saves).toBe(1);
  });

  test("concurrent first insert: uses the row the other request created", async () => {
    const customerRepository = new FakeCustomerRepository();
    const other = Customer.register({ cif: Cif.of("C1"), fullName: "Andi", now: T0 });
    other.markSaved(99);
    customerRepository.raceOnNextInsert = other;
    const { upsertCustomer } = make(customerRepository, T1);
    expect(await upsertCustomer(tx, { cif: "C1", fullName: "Andi Pratama" })).toMatchObject({ id: 99, fullName: "Andi Pratama" });
  });

  test("invalid input is rejected before touching storage", async () => {
    const { upsertCustomer, customerRepository } = make();
    await expect(upsertCustomer(tx, { cif: "C1", fullName: "  " })).rejects.toBeInstanceOf(InvalidCustomerInput);
    await expect(upsertCustomer(tx, { cif: "", fullName: "Andi" })).rejects.toBeInstanceOf(InvalidCustomerInput);
    expect(customerRepository.saves).toBe(0);
  });
});

describe("getCustomer", () => {
  test("returns the summary, or throws a 404 AppError", async () => {
    const { upsertCustomer, getCustomer } = make();
    await upsertCustomer(tx, { cif: "SIM-CIF-01", fullName: "Nadia Putri" });
    expect(await getCustomer({ cif: "SIM-CIF-01" })).toMatchObject({ id: 1, cif: "SIM-CIF-01", fullName: "Nadia Putri" });
    const err = await getCustomer({ cif: "NOPE" }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ code: "NOT_FOUND", status: 404 });
  });
});

describe("createCustomer / updateCustomer / deleteCustomer / listCustomerCalls", () => {
  test("createCustomer inserts a new customer and rejects duplicate CIF or wondrUserId", async () => {
    const { createCustomer } = make();
    const created = await createCustomer({ cif: "SIM-CIF-01", fullName: "Nadia Putri", wondrUserId: "U-1" });
    expect(created).toEqual({ id: 1, cif: "SIM-CIF-01", wondrUserId: "U-1", fullName: "Nadia Putri", phone: null });

    await expect(createCustomer({ cif: "SIM-CIF-01", fullName: "Dup CIF" })).rejects.toBeInstanceOf(DuplicateCustomer);
    await expect(createCustomer({ cif: "SIM-CIF-02", fullName: "Dup Wondr", wondrUserId: "U-1" })).rejects.toBeInstanceOf(
      DuplicateWondrUserId,
    );
  });

  test("updateCustomer updates profile, clears optional fields with null, and throws 404 when unknown", async () => {
    const { createCustomer, updateCustomer } = make();
    await createCustomer({ cif: "C1", fullName: "Andi", phone: "0811", wondrUserId: "U-1" });

    const updated = await updateCustomer({ cif: "C1", fullName: "Andi Pratama", phone: null });
    expect(updated).toEqual({ id: 1, cif: "C1", fullName: "Andi Pratama", phone: null, wondrUserId: "U-1" });

    await expect(updateCustomer({ cif: "NOPE", fullName: "Ghost" })).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
  });

  test("deleteCustomer deletes unreferenced customer and throws CustomerHasCalls when referenced", async () => {
    const { createCustomer, deleteCustomer, getCustomer, customerRepository } = make();
    const c1 = await createCustomer({ cif: "C1", fullName: "Andi" });
    customerRepository.referencedCustomerIds.add(c1.id);
    await expect(deleteCustomer({ cif: "C1" })).rejects.toBeInstanceOf(CustomerHasCalls);

    customerRepository.referencedCustomerIds.delete(c1.id);
    expect(await deleteCustomer({ cif: "C1" })).toEqual({ cif: "C1", deleted: true });
    await expect(getCustomer({ cif: "C1" })).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    await expect(deleteCustomer({ cif: "C1" })).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
  });

  test("listCustomerCalls filters [from, to) for a customer and returns 404 for unknown CIF", async () => {
    const { createCustomer, listCustomerCalls, callSessionRepository } = make();
    const c1 = await createCustomer({ cif: "C1", fullName: "Andi" });
    const c2 = await createCustomer({ cif: "C2", fullName: "Budi" });

    const callEarly = CallSession.startAuthenticated({ customerId: c1.id, deviceId: "d1", callReason: "GENERAL", now: T0 });
    await callSessionRepository.save(tx, callEarly);
    callEarly.cancelByCaller(T0);
    await callSessionRepository.save(tx, callEarly);

    const callLate = CallSession.startAuthenticated({ customerId: c1.id, deviceId: "d1", callReason: "BLOCK_CARD", now: T1 });
    await callSessionRepository.save(tx, callLate);

    const otherCall = CallSession.startAuthenticated({ customerId: c2.id, deviceId: "d2", callReason: "GENERAL", now: T0 });
    await callSessionRepository.save(tx, otherCall);

    const all = await listCustomerCalls({ cif: "C1", from: null, to: null, page: 1, pageSize: 20 });
    expect(all.items.map((x) => x.uuid)).toEqual([callLate.uuid.value, callEarly.uuid.value]);
    expect(all.items[0]?.customer).toEqual(c1);

    // Half-open [T0, T1): includes T0, excludes T1
    const window = await listCustomerCalls({ cif: "C1", from: T0, to: T1, page: 1, pageSize: 20 });
    expect(window.items.map((x) => x.uuid)).toEqual([callEarly.uuid.value]);

    await expect(listCustomerCalls({ cif: "NOPE", from: null, to: null, page: 1, pageSize: 20 })).rejects.toMatchObject({
      code: "NOT_FOUND",
      status: 404,
    });
  });
});
