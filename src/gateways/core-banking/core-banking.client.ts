/**
 * Gateway to the core banking / Wondr Core bounded context (spec §9). This is the anti-corruption layer:
 * use cases depend only on this interface and these types, never on core banking's tables or raw payloads.
 * Implementations: http-core-banking.client.ts (real HTTP to /mb/**, built in ./index.ts), or a fake in tests.
 *
 * Rules (spec §9, §10, §17):
 *  - Verification answers go to core banking and only match/no-match comes back.
 *  - Card ownership is enforced by core banking (403 if the card is not the CIF's).
 *  - Call these OUTSIDE the CS database transaction.
 */
export interface CoreBankingClient {
  verifyCustomer(input: VerifyCustomerInput): Promise<VerifyCustomerResult>;
  listCards(cif: string): Promise<CardSummary[]>;
  blockCard(input: BlockCardInput): Promise<BlockCardResult>;
  /** Recent transactions of the CIF's account with this number or card; `match: false` when it is not the CIF's. */
  lookupTransactions(input: LookupTransactionsInput): Promise<LookupTransactionsResult>;
}

export type VerifyCustomerInput = {
  phone: string;
  birthDate: string; // YYYY-MM-DD; forwarded, never stored or logged
  motherMaidenName: string; // forwarded, never stored or logged
};

export type VerifyCustomerResult =
  | { match: false }
  | { match: true; cif: string; wondrUserId: string | null; fullName: string; phone: string };

/** The caller's account number, or the last 4 digits of one of their cards. Forwarded, never stored or logged. */
export type TransactionLookupKey = { accountNumber: string } | { cardLast4: string };

export type LookupTransactionsInput = { cif: string; key: TransactionLookupKey };

/** Shown to the assigned agent only, never stored or logged. */
export type TransactionSummary = {
  occurredAt: Date;
  amount: number;
  direction: "DEBIT" | "CREDIT";
  type: string;
  counterparty: string | null;
};

/** Newest first. An empty list is still a match: the account is the caller's but has nothing recent. */
export type LookupTransactionsResult = { match: false } | { match: true; transactions: TransactionSummary[] };

export type CardSummary = {
  id: number;
  cardType: string;
  maskedNumber: string;
  status: "ACTIVE" | "BLOCKED" | string;
  maskedAccountNumber: string;
};

/** Values of CB_CARD.blocked_reason (ck_cb_card_blocked_reason). */
export const CARD_BLOCK_REASONS = ["LOST", "STOLEN", "FRAUD", "OTHER"] as const;
export type CardBlockReason = (typeof CARD_BLOCK_REASONS)[number];

export type BlockCardInput = {
  cardId: number;
  cif: string;
  reason: CardBlockReason;
  blockedByRef: string; // agent reference
  sourceRef: string; // call_uuid, so the block can be traced back to the call
};

export type BlockCardResult = {
  blockRef: string;
  blockedAt: Date;
};
