// Builds the real (Oracle) repositories. Use cases receive them through use-cases/index.ts.
import { query, withTransaction } from "../database";
import { makeCallRecordingRepository } from "./call-recordings.repo";
import { makeCallSessionRepository } from "./call-sessions.repo";
import { makeCustomerRepository } from "./customers.repo";
import { makeDashboardRepository } from "./dashboard.repo";
import { makePerformanceRepository } from "./performance.repo";
import { makeRecordingConsentRepository } from "./recording-consents.repo";
import { makeStaffRefreshTokenRepository } from "./staff-refresh-tokens.repo";
import { makeStaffRepository } from "./staff.repo";
import { makeTicketRepository } from "./tickets.repo";
import type { Transaction } from "./types";

export const callSessionRepository = makeCallSessionRepository({ query });
export const callRecordingRepository = makeCallRecordingRepository({ query });
export const customerRepository = makeCustomerRepository({ query });
export const staffRepository = makeStaffRepository({ query });
export const staffRefreshTokenRepository = makeStaffRefreshTokenRepository({ query });
export const recordingConsentRepository = makeRecordingConsentRepository({ query });
export const ticketRepository = makeTicketRepository({ query });
export const dashboardRepository = makeDashboardRepository({ query });
export const performanceRepository = makePerformanceRepository({ query });

export const transaction: Transaction = withTransaction;
