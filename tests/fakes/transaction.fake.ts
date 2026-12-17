import type { Transaction, Tx } from "../../src/repositories/types";
import type { FakeCallRecordingRepository } from "./call-recording-repository.fake";
import type { FakeCallSessionRepository } from "./call-session-repository.fake";
import type { FakeRecordingConsentRepository } from "./recording-consent-repository.fake";
import type { FakeStaffRefreshTokenRepository } from "./staff-refresh-token-repository.fake";
import type { FakeStaffRepository } from "./staff-repository.fake";
import type { FakeTicketRepository } from "./ticket-repository.fake";

const tx = {} as Tx; // fakes ignore it

type Undoable = { undo: (() => void)[] };

/**
 * A transaction runner for fakes. When `fn` throws it takes back what THIS transaction wrote (each fake keeps an
 * undo log), like a rollback; what other transactions committed meanwhile (a test interleaving "another request"
 * from inside a repository hook) stays. A transaction that completes drops its undo entries: committed.
 * Ids a failed run used are not reused (Oracle sequences do not roll back either).
 */
export function makeFakeTransaction(repos: {
  calls?: FakeCallSessionRepository;
  staff?: FakeStaffRepository;
  refreshTokens?: FakeStaffRefreshTokenRepository;
  consents?: FakeRecordingConsentRepository;
  tickets?: FakeTicketRepository;
  recordings?: FakeCallRecordingRepository;
  /** Gets a "tx" entry whenever a transaction starts, between the repositories' own "call:…"/"staff:…" entries. */
  journal?: string[];
}): Transaction {
  const logs: Undoable[] = [repos.calls, repos.staff, repos.refreshTokens, repos.consents, repos.tickets, repos.recordings].filter(
    (r): r is NonNullable<typeof r> => r !== undefined,
  );
  return async (fn) => {
    repos.journal?.push("tx");
    const marks = logs.map((log) => log.undo.length);
    try {
      const result = await fn(tx);
      logs.forEach((log, i) => (log.undo.length = marks[i]!)); // committed: nothing to take back
      return result;
    } catch (err) {
      logs.forEach((log, i) => {
        for (const undo of log.undo.splice(marks[i]!).reverse()) undo();
      });
      throw err;
    }
  };
}
