import { AppError } from "../shared/app-error";
import type { CustomerUseCases } from "../use-cases/customer.use-cases";
import { toCallerCallResponse } from "./call.dto";
import { ListCustomerCallsQuery } from "./customer.dto";
import { customerOf, ok, validateRequest, type Controller } from "./http";

export type MeController = Readonly<{
  /** GET /api/me/calls: the logged-in customer's own call history (use case `listCustomerCalls`), caller-safe fields only. */
  listMyCalls: Controller;
}>;

export function makeMeController(useCases: Pick<CustomerUseCases, "listCustomerCalls">): MeController {
  const controller: MeController = {
    async listMyCalls(req) {
      // The CIF comes from the validated Wondr token, never from the URL or body.
      const { cif } = customerOf(req);
      const { query } = validateRequest(req, { query: ListCustomerCallsQuery });
      try {
        const page = await useCases.listCustomerCalls({ cif, from: query.from ?? null, to: query.to ?? null, page: query.page, pageSize: query.pageSize });
        return ok({ ...page, items: page.items.map(toCallerCallResponse) });
      } catch (err) {
        // A customer who never called is not in CUSTOMER yet: an empty history, not an error.
        if (err instanceof AppError && err.code === "NOT_FOUND") return ok({ items: [], page: query.page, pageSize: query.pageSize, total: 0 });
        throw err;
      }
    },
  };
  return Object.freeze(controller);
}
