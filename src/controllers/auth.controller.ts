import type { AuthUseCases } from "../use-cases/auth.use-cases";
import type { StaffUseCases } from "../use-cases/staff.use-cases";
import { GuestSessionBody, StaffLoginBody, toGuestSessionResponse, toStaffSessionResponse } from "./auth.dto";
import { created, ok, staffIdOf, validateRequest, type Controller } from "./http";
import { toStaffResponse } from "./staff.dto";

export type AuthController = Readonly<{
  loginStaff: Controller;
  /** GET /api/auth/staff/me: the account behind the token (use case `getStaff`). */
  getStaffMe: Controller;
  startGuestSession: Controller;
}>;

export function makeAuthController({
  authUseCases,
  staffUseCases,
}: {
  authUseCases: Pick<AuthUseCases, "loginStaff" | "startGuestSession">;
  staffUseCases: Pick<StaffUseCases, "getStaff">;
}): AuthController {
  const controller: AuthController = {
    async loginStaff(req) {
      const { body } = validateRequest(req, { body: StaffLoginBody });
      return ok(toStaffSessionResponse(await authUseCases.loginStaff(body)));
    },

    async getStaffMe(req) {
      const id = staffIdOf(req);
      return ok(toStaffResponse(await staffUseCases.getStaff({ id })));
    },

    async startGuestSession(req) {
      const { body } = validateRequest(req, { body: GuestSessionBody });
      return created(toGuestSessionResponse(await authUseCases.startGuestSession(body)));
    },
  };
  return Object.freeze(controller);
}
