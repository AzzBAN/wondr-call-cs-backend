import z from "zod";
import type { CustomerSummary } from "../entities/customer.entity";

// HTTP shapes only: request schemas (zod) and response mappers. Use-case inputs live in use-cases/customer.use-cases.ts.

// ---- Requests

export const ListCustomersQuery = z.object({
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListCustomersQuery = z.infer<typeof ListCustomersQuery>;

export const CustomerCifParams = z.object({
  cif: z.string().trim().min(1).max(20),
});
export type CustomerCifParams = z.infer<typeof CustomerCifParams>;

// ---- Responses

export type CustomerResponse = {
  id: number;
  cif: string;
  fullName: string;
  phone: string | null;
  hasWondrAccount: boolean;
};

export function toCustomerResponse(c: CustomerSummary): CustomerResponse {
  return {
    id: c.id,
    cif: c.cif,
    fullName: c.fullName,
    phone: c.phone,
    hasWondrAccount: c.wondrUserId !== null,
  };
}
