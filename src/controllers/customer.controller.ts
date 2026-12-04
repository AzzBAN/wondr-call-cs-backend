import type { CustomerUseCases } from "../use-cases/customer.use-cases";
import { CustomerCifParams, ListCustomersQuery, toCustomerResponse } from "./customer.dto";
import { ok, validateRequest, type Controller } from "./http";

/** Read-only: customers are only created/updated by the call use cases (upsertCustomer), never over HTTP. */
export type CustomerController = Readonly<Record<"listCustomers" | "getCustomer", Controller>>;

export function makeCustomerController(useCases: Pick<CustomerUseCases, keyof CustomerController>): CustomerController {
  const controller: CustomerController = {
    async listCustomers(req) {
      const { query } = validateRequest(req, { query: ListCustomersQuery });
      const { q, page, pageSize } = query;
      const result = await useCases.listCustomers({ q: q || null, page, pageSize });
      return ok({ ...result, items: result.items.map(toCustomerResponse) });
    },

    async getCustomer(req) {
      const { params } = validateRequest(req, { params: CustomerCifParams });
      return ok(toCustomerResponse(await useCases.getCustomer({ cif: params.cif })));
    },
  };
  return Object.freeze(controller);
}
