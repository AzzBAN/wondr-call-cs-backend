// Plugs the real use cases into the controllers. Routes import from here.
import { authUseCases, callUseCases, customerUseCases, dashboardUseCases, performanceUseCases, realtimeUseCases, recordingUseCases, staffUseCases, ticketUseCases } from "../use-cases";
import { makeAuthController } from "./auth.controller";
import { makeCallController } from "./call.controller";
import { makeCustomerController } from "./customer.controller";
import { makeDashboardController } from "./dashboard.controller";
import { makeMeController } from "./me.controller";
import { makePerformanceController } from "./performance.controller";
import { makeRealtimeController } from "./realtime.controller";
import { makeRecordingController } from "./recording.controller";
import { makeStaffController } from "./staff.controller";
import { makeTicketController } from "./ticket.controller";

export const authController = makeAuthController({ authUseCases, staffUseCases });
export const callController = makeCallController(callUseCases, realtimeUseCases);
export const realtimeController = makeRealtimeController(realtimeUseCases);
export const customerController = makeCustomerController(customerUseCases);
export const meController = makeMeController(customerUseCases);
export const staffController = makeStaffController(staffUseCases);
export const ticketController = makeTicketController(ticketUseCases);
export const dashboardController = makeDashboardController(dashboardUseCases);
export const performanceController = makePerformanceController(performanceUseCases);
export const recordingController = makeRecordingController(recordingUseCases);
