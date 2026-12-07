import z from "zod";
import type { CustomerSummary } from "../entities/customer/customer.entity";
import type { CustomerDeleted } from "../use-cases/customer.use-cases";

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

export const CreateCustomerBody = z.object({
  cif: z.string().trim().min(1).max(20),
  fullName: z.string().trim().min(1).max(100),
  phone: z.string().trim().min(1).max(20).nullable().optional(),
  wondrUserId: z.string().trim().min(1).max(64).nullable().optional(),
});
export type CreateCustomerBody = z.infer<typeof CreateCustomerBody>;

export const UpdateCustomerBody = z
  .object({
    fullName: z.string().trim().min(1).max(100).optional(),
    phone: z.string().trim().max(20).nullable().optional(),
    wondrUserId: z.string().trim().max(64).nullable().optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: "At least one field must be provided",
  });
export type UpdateCustomerBody = z.infer<typeof UpdateCustomerBody>;

const IsoDateOrDateTime = z
  .union([z.iso.datetime({ offset: true }), z.iso.date()])
  .transform((s) => new Date(s));

export const ListCustomerCallsQuery = z
  .object({
    from: IsoDateOrDateTime.optional(),
    to: IsoDateOrDateTime.optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  })
  .refine((q) => !q.from || !q.to || q.from < q.to, {
    path: ["from"],
    message: "from must be before to",
  });
export type ListCustomerCallsQuery = z.infer<typeof ListCustomerCallsQuery>;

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

export type CustomerDeletedResponse = {
  cif: string;
  deleted: true;
};

export function toCustomerDeletedResponse(d: CustomerDeleted): CustomerDeletedResponse {
  return { cif: d.cif, deleted: d.deleted };
}
