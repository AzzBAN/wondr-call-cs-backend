// Which part of the agent's Core Banking panel is open for this call. Kept apart from agent.ts so it can be tested,
// and so the frontend team can read the rule in one place (docs/fe-transaction-check.md).

/**
 * OPEN: logged-in caller, no checks. IDENTITY: the three questions. TRANSACTIONS: the transaction check.
 * ACTIONS: card and fraud actions. LOCKED: three failed attempts.
 */
export type VerificationStep = "OPEN" | "IDENTITY" | "TRANSACTIONS" | "ACTIONS" | "LOCKED";

export function verificationStep(call: { callerType: string; verificationStatus: string; transactionCheckPassed: boolean }): VerificationStep {
  if (call.verificationStatus === "FAILED") return "LOCKED";
  if (call.callerType !== "GUEST") return "OPEN";
  if (call.verificationStatus !== "VERIFIED") return "IDENTITY";
  return call.transactionCheckPassed ? "ACTIONS" : "TRANSACTIONS";
}

const DAY_MS = 86_400_000;

/** Under 24 hours old: a scammer may have made it, so ask about an older one. */
export function isFreshTransaction(occurredAt: string, now: Date): boolean {
  return now.getTime() - new Date(occurredAt).getTime() < DAY_MS;
}
