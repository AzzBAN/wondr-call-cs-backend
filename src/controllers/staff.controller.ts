import type { StaffUseCases } from "../use-cases/staff.use-cases";
import { created, ok, staffIdOf, validateRequest, type Controller } from "./http";
import { CreateStaffBody, ListStaffQuery, SetAvailabilityBody, StaffIdParams, toStaffResponse, UpdateStaffBody } from "./staff.dto";

/** The staff use cases that have an HTTP route. The rest (sweeps, presence) are for the app's own wiring. */
type HttpStaffUseCase = "createStaff" | "listStaff" | "getStaff" | "updateStaff" | "deactivateStaff" | "setMyAvailability";

export type StaffController = Readonly<Record<HttpStaffUseCase, Controller>>;

export function makeStaffController(useCases: Pick<StaffUseCases, HttpStaffUseCase>): StaffController {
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
