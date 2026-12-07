import { describe, expect, test } from "bun:test";
import { bcryptPasswordHasher, isBcryptHash } from "../../src/shared/password";

describe("bcryptPasswordHasher.verify", () => {
  test("accepts the right password and refuses a wrong one", async () => {
    const hash = await bcryptPasswordHasher.hash("correct horse");
    expect(await bcryptPasswordHasher.verify("correct horse", hash)).toBe(true);
    expect(await bcryptPasswordHasher.verify("wrong horse", hash)).toBe(false);
  });

  test("a malformed hash (seed placeholder) is false, not an exception", async () => {
    for (const bad of ["HASH-SIMULASI-BUKAN-PASSWORD", "", "$2b$10$short", "not a hash at all", "$2b$99$" + "a".repeat(53)]) {
      expect(await bcryptPasswordHasher.verify("anything", bad)).toBe(false);
    }
  });

  test("a missing or malformed hash costs about as much as a real check (no timing oracle)", async () => {
    const real = await bcryptPasswordHasher.hash("x");
    await bcryptPasswordHasher.verify("x", "");
    const time = async (hash: string) => {
      const start = performance.now();
      await bcryptPasswordHasher.verify("wrong", hash);
      return performance.now() - start;
    };
    const realMs = await time(real);
    for (const hash of ["", "HASH-SIMULASI-BUKAN-PASSWORD"]) expect(await time(hash)).toBeGreaterThan(realMs / 3);
  });

  test("isBcryptHash recognises only well-formed BCrypt hashes", async () => {
    expect(isBcryptHash(await bcryptPasswordHasher.hash("x"))).toBe(true);
    expect(isBcryptHash("HASH-SIMULASI-BUKAN-PASSWORD")).toBe(false);
    expect(isBcryptHash("")).toBe(false);
  });
});
