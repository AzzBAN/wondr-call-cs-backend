import type { CustomerUseCases } from "../use-cases/customer.use-cases";
import { toCallResponse } from "./call.dto";
import {
  CreateCustomerBody,
  CustomerCifParams,
  ListCustomerCallsQuery,
  ListCustomersQuery,
  toCustomerDeletedResponse,
  toCustomerResponse,
  UpdateCustomerBody,
} from "./customer.dto";
import { created, ok, validateRequest, type Controller } from "./http";

export type CustomerController = Readonly<Record<Exclude<keyof CustomerUseCases, "upsertCustomer">, Controller>>;

export function makeCustomerController(useCases: Pick<CustomerUseCases, keyof CustomerController>): CustomerController {
  const controller: CustomerController = {
    async createCustomer(req) {
      const { body } = validateRequest(req, { body: CreateCustomerBody });
      return created(toCustomerResponse(await useCases.createCustomer(body)));
    },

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

    async updateCustomer(req) {
      const { params, body } = validateRequest(req, { params: CustomerCifParams, body: UpdateCustomerBody });
      return ok(toCustomerResponse(await useCases.updateCustomer({ cif: params.cif, ...body })));
    },

    async deleteCustomer(req) {
      const { params } = validateRequest(req, { params: CustomerCifParams });
      return ok(toCustomerDeletedResponse(await useCases.deleteCustomer({ cif: params.cif })));
    },

    async listCustomerCalls(req) {
      const { params, query } = validateRequest(req, { params: CustomerCifParams, query: ListCustomerCallsQuery });
      const result = await useCases.listCustomerCalls({
        cif: params.cif,
        from: query.from ?? null,
        to: query.to ?? null,
        page: query.page,
        pageSize: query.pageSize,
      });
      return ok({ ...result, items: result.items.map(toCallResponse) });
    },
  };
  return Object.freeze(controller);
}
