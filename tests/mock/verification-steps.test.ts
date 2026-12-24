import { describe, expect, test } from "bun:test";
import { isFreshTransaction, verificationStep } from "../../mock/verification-steps";

// Which part of the agent's Core Banking panel is open. The call reason plays no role.

const guest = (verificationStatus: string, transactionCheckPassed = false) => ({ callerType: "GUEST", verificationStatus, transactionCheckPassed });

describe("verificationStep", () => {
  test("a logged-in caller needs no steps", () => {
    expect(verificationStep({ callerType: "AUTHENTICATED", verificationStatus: "LOGGED_IN", transactionCheckPassed: false })).toBe("OPEN");
  });

  test("a guest goes from the questions to the transactions to the actions", () => {
    expect(verificationStep(guest("UNVERIFIED"))).toBe("IDENTITY");
    expect(verificationStep(guest("VERIFIED"))).toBe("TRANSACTIONS");
    expect(verificationStep(guest("VERIFIED", true))).toBe("ACTIONS");
  });

  test("three failures lock everything, whatever passed before", () => {
    expect(verificationStep(guest("FAILED"))).toBe("LOCKED");
    expect(verificationStep(guest("FAILED", true))).toBe("LOCKED");
  });
});

test("a transaction is fresh for 24 hours: a scammer may have made it", () => {
  const now = new Date("2026-12-23T12:00:00Z");
  expect(isFreshTransaction("2026-12-22T12:01:00Z", now)).toBe(true);
  expect(isFreshTransaction("2026-12-22T12:00:00Z", now)).toBe(false);
});
