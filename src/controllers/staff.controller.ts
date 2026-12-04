import type { StaffUseCases } from "../use-cases/staff.use-cases";
import { created, ok, validateRequest, type Controller } from "./http";
import { CreateStaffBody, ListStaffQuery, StaffIdParams, toStaffResponse } from "./staff.dto";

export type StaffController = Readonly<Record<keyof StaffUseCases, Controller>>;

export function makeStaffController(useCases: StaffUseCases): StaffController {
  const controller: StaffController = {
    async createStaff(req) {
      const { body } = validateRequest(req, { body: CreateStaffBody });
      return created(toStaffResponse(await useCases.createStaff(body)));
    },

    async listStaff(req) {
      const { query } = validateRequest(req, { query: ListStaffQuery });
      const { q, role, page, pageSize } = query;
      const result = await useCases.listStaff({ q: q || null, role: role ?? null, page, pageSize });
      return ok({ ...result, items: result.items.map(toStaffResponse) });
    },

    async getStaff(req) {
      const { params } = validateRequest(req, { params: StaffIdParams });
      return ok(toStaffResponse(await useCases.getStaff({ id: params.id })));
    },
  };
  return Object.freeze(controller);
}
