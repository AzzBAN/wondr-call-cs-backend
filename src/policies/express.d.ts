import type { StaffRole } from "../entities/staff/staff.entity";
import type { CallerIdentity } from "../use-cases/call.use-cases";

// Identity that policies put on the request; routes/make-callback.ts copies it into HttpRequest.
declare global {
  namespace Express {
    interface Request {
      staffId?: number;
      staffRole?: StaffRole;
      /** For responses that outlive the request check (SSE). */
      staffTokenExpiresAt?: Date;
      caller?: CallerIdentity;
    }
  }
}

export {};
