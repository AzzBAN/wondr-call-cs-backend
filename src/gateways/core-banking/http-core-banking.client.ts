import { z } from "zod";
import { AppError, conflict, forbidden, notFound, upstreamError } from "../../shared/app-error";
import { logger } from "../../shared/logger";
import type {
  BlockCardInput,
  BlockCardResult,
  CardSummary,
  CoreBankingClient,
  LookupTransactionsInput,
  LookupTransactionsResult,
  VerifyCustomerInput,
  VerifyCustomerResult,
} from "./core-banking.client";

export type HttpCoreBankingConfig = {
  baseUrl: string;
  /** Sent as X-API-Key (spec §9: /mb/** is for the CS backend only). */
  apiKey: string | undefined;
  timeoutMs: number;
};

// Wire format of Wondr Core Service (spec §9, snake_case). Validated here so nothing unexpected leaks in.
const VerifyResponse = z.discriminatedUnion("match", [
  z.object({ match: z.literal(false) }),
  z.object({
    match: z.literal(true),
    cif: z.string().min(1),
    wondr_user_id: z.string().nullish(),
    full_name: z.string().min(1),
    phone: z.string().min(1),
  }),
]);

const CardsResponse = z.array(
  z.object({
    id: z.number().int(),
    card_type: z.string(),
    masked_number: z.string(),
    status: z.string(),
    masked_account_number: z.string(),
  }),
);

const LookupTransactionsResponse = z.discriminatedUnion("match", [
  z.object({ match: z.literal(false) }),
  z.object({
    match: z.literal(true),
    transactions: z.array(
      z.object({
        occurred_at: z.coerce.date(),
        amount: z.number(),
        direction: z.enum(["DEBIT", "CREDIT"]),
        type: z.string(),
        counterparty: z.string().nullable(),
      }),
    ),
  }),
]);

const BlockResponse = z.object({
  block_ref: z.string().min(1),
  blocked_at: z.coerce.date(),
});

/** Client-facing errors for core banking's 4xx answers; anything else becomes 502 UPSTREAM_ERROR. */
type ErrorMap = Partial<Record<number, AppError>>;

/** CoreBankingClient over HTTP to Wondr Core Service (`/mb/**`). */
export class HttpCoreBankingClient implements CoreBankingClient {
  private readonly baseUrl: string;

  constructor(
    private readonly cfg: HttpCoreBankingConfig,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
  }

  async verifyCustomer(input: VerifyCustomerInput): Promise<VerifyCustomerResult> {
    const body = await this.request("POST", "/mb/customers/verify", VerifyResponse, {
      phone: input.phone,
      birth_date: input.birthDate,
      mother_maiden_name: input.motherMaidenName,
    });
    if (!body.match) return { match: false };
    return { match: true, cif: body.cif, wondrUserId: body.wondr_user_id ?? null, fullName: body.full_name, phone: body.phone };
  }

  async listCards(cif: string): Promise<CardSummary[]> {
    const cards = await this.request("GET", `/mb/customers/${encodeURIComponent(cif)}/cards`, CardsResponse, undefined, {
      404: notFound("Customer not found in core banking"),
    });
    return cards.map((c) => ({
      id: c.id,
      cardType: c.card_type,
      maskedNumber: c.masked_number,
      status: c.status,
      maskedAccountNumber: c.masked_account_number,
    }));
  }

  async blockCard(input: BlockCardInput): Promise<BlockCardResult> {
    const body = await this.request(
      "POST",
      `/mb/cards/${input.cardId}/block`,
      BlockResponse,
      { cif: input.cif, reason: input.reason, blocked_by_ref: input.blockedByRef, source_ref: input.sourceRef },
      {
        403: forbidden("This card does not belong to the caller"), // spec rule #8, checked by core banking
        404: notFound("Card not found"),
        409: conflict("Card is already blocked"),
      },
    );
    return { blockRef: body.block_ref, blockedAt: body.blocked_at };
  }

  async lookupTransactions({ cif, key }: LookupTransactionsInput): Promise<LookupTransactionsResult> {
    const body = await this.request(
      "POST",
      `/mb/customers/${encodeURIComponent(cif)}/transactions/lookup`,
      LookupTransactionsResponse,
      "accountNumber" in key ? { account_number: key.accountNumber } : { card_last4: key.cardLast4 },
      { 404: notFound("Customer not found in core banking") },
    );
    if (!body.match) return { match: false };
    return {
      match: true,
      transactions: body.transactions.map(({ occurred_at, ...transaction }) => ({ occurredAt: occurred_at, ...transaction })),
    };
  }

  /**
   * One JSON request. Request bodies may hold verification answers, so neither bodies nor
   * responses are ever logged; only method, path and status.
   */
  private async request<S extends z.ZodType>(
    method: "GET" | "POST",
    path: string,
    schema: S,
    body?: unknown,
    errors: ErrorMap = {},
  ): Promise<z.infer<S>> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.cfg.apiKey) headers["X-API-Key"] = this.cfg.apiKey;

    let res: Response;
    try {
      res = await this.fetchFn(this.baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      });
    } catch (err) {
      logger.warn(`Core banking ${method} ${path} failed: ${err instanceof Error ? err.name : "error"}`);
      throw upstreamError("Core banking is unavailable", { cause: err });
    }

    if (!res.ok) {
      const mapped = errors[res.status];
      if (mapped) throw mapped;
      logger.warn(`Core banking ${method} ${path} answered HTTP ${res.status}`);
      throw upstreamError("Core banking rejected the request");
    }

    const parsed = schema.safeParse(await res.json().catch(() => undefined));
    if (!parsed.success) {
      logger.warn(`Core banking ${method} ${path} returned an unexpected body`);
      throw upstreamError("Core banking returned an unexpected response");
    }
    return parsed.data;
  }
}
