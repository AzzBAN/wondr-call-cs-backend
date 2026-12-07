import type { StaffUseCases } from "../use-cases/staff.use-cases";
import { created, ok, staffIdOf, validateRequest, type Controller } from "./http";
import { CreateStaffBody, ListStaffQuery, SetAvailabilityBody, StaffIdParams, toStaffResponse, UpdateStaffBody } from "./staff.dto";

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

    async updateStaff(req) {
      const { params, body } = validateRequest(req, { params: StaffIdParams, body: UpdateStaffBody });
      return ok(toStaffResponse(await useCases.updateStaff({ id: params.id, ...body })));
    },

    async deactivateStaff(req) {
      const { params } = validateRequest(req, { params: StaffIdParams });
      return ok(toStaffResponse(await useCases.deactivateStaff({ id: params.id })));
    },

    async setMyAvailability(req) {
      const staffId = staffIdOf(req);
      const { body } = validateRequest(req, { body: SetAvailabilityBody });
      return ok(toStaffResponse(await useCases.setMyAvailability({ staffId, availability: body.availability })));
    },
  };
  return Object.freeze(controller);
}
