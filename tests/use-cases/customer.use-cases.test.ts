import { describe, expect, test } from "bun:test";
import type { Tx } from "../../src/repositories/types";
import { Cif, Customer } from "../../src/entities/customer.entity";
import { InvalidCustomerInput } from "../../src/entities/customer.errors";
import { AppError } from "../../src/shared/app-error";
import { makeCustomerUseCases } from "../../src/use-cases/customer.use-cases";
import { FakeCustomerRepository } from "../fakes/customer-repository.fake";

const T0 = new Date("2026-12-02T08:00:00Z");
const T1 = new Date("2026-12-02T09:00:00Z");
const tx = {} as Tx; // fakes ignore it

const make = (customerRepository = new FakeCustomerRepository(), now = T0) => ({
  customerRepository,
  ...makeCustomerUseCases({ customerRepository, clock: () => now }),
});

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
