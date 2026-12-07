import { describe, expect, test } from "bun:test";
import { Cif, Customer } from "../../src/entities/customer/customer.entity";
import { InvalidCustomerInput } from "../../src/entities/customer/customer.errors";

const T0 = new Date("2026-12-02T08:00:00Z");
const T1 = new Date("2026-12-02T09:00:00Z");

describe("Cif", () => {
  test("trims, and rejects empty or longer than 20", () => {
    expect(Cif.of(" SIM-CIF-01 ").value).toBe("SIM-CIF-01");
    expect(() => Cif.of("  ")).toThrow(InvalidCustomerInput);
    expect(() => Cif.of("x".repeat(21))).toThrow(InvalidCustomerInput);
  });
  test("equals compares by value", () => {
    expect(Cif.of("C1").equals(Cif.of("C1"))).toBe(true);
    expect(Cif.of("C1").equals(Cif.of("C2"))).toBe(false);
  });
});

describe("Customer", () => {
  test("register trims, nulls empty optionals, starts unsaved", () => {
    const s = Customer.register({ cif: Cif.of("C1"), fullName: " Nadia Putri ", phone: "", now: T0 }).snapshot();
    expect(s).toMatchObject({ id: null, fullName: "Nadia Putri", phone: null, wondrUserId: null, createdAt: T0, updatedAt: T0 });
  });
  test("register rejects a blank or too-long name", () => {
    expect(() => Customer.register({ cif: Cif.of("C1"), fullName: "  ", now: T0 })).toThrow(InvalidCustomerInput);
    expect(() => Customer.register({ cif: Cif.of("C1"), fullName: "x".repeat(101), now: T0 })).toThrow(InvalidCustomerInput);
  });
  test("syncProfile updates changed fields and updatedAt only", () => {
    const c = Customer.register({ cif: Cif.of("C1"), fullName: "Andi", phone: "0811", now: T0 });
    expect(c.syncProfile({ fullName: "Andi Pratama", phone: "0811" }, T1)).toBe(true);
    expect(c.snapshot()).toMatchObject({ fullName: "Andi Pratama", createdAt: T0, updatedAt: T1 });
  });
  test("syncProfile with identical data changes nothing", () => {
    const c = Customer.register({ cif: Cif.of("C1"), fullName: "Andi", now: T0 });
    expect(c.syncProfile({ fullName: "Andi" }, T1)).toBe(false);
    expect(c.snapshot().updatedAt).toEqual(T0);
  });
  test("a missing wondrUserId/phone never erases known values", () => {
    const c = Customer.register({ cif: Cif.of("C1"), wondrUserId: "U-1", fullName: "Andi", phone: "0811", now: T0 });
    c.syncProfile({ wondrUserId: null, fullName: "Andi", phone: null }, T1);
    expect(c.snapshot()).toMatchObject({ wondrUserId: "U-1", phone: "0811" });
  });
  test("markSaved sets the id; restore round-trips a snapshot", () => {
    const c = Customer.register({ cif: Cif.of("C1"), fullName: "Andi", now: T0 });
    c.markSaved(7);
    expect(c.id).toBe(7);
    expect(Customer.restore(c.snapshot()).snapshot()).toEqual(c.snapshot());
  });
  test("updateProfile updates provided fields, clears optional fields on null/blank, and preserves omitted ones", () => {
    const c = Customer.register({ cif: Cif.of("C1"), wondrUserId: "U-1", fullName: "Andi", phone: "0811", now: T0 });
    c.updateProfile({ fullName: "Andi" }, T1);
    expect(c.snapshot().updatedAt).toBe(T0);

    c.updateProfile({ fullName: " Andi P. ", phone: null }, T1);
    expect(c.snapshot()).toMatchObject({ fullName: "Andi P.", phone: null, wondrUserId: "U-1", updatedAt: T1 });

    c.updateProfile({ wondrUserId: "   " }, T1);
    expect(c.snapshot().wondrUserId).toBeNull();
  });
});
