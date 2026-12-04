// Plugs the real use cases into the controllers. Routes import from here.
import { callUseCases, customerUseCases, staffUseCases } from "../use-cases";
import { makeCallController } from "./call.controller";
import { makeCustomerController } from "./customer.controller";
import { makeStaffController } from "./staff.controller";

export const callController = makeCallController(callUseCases);
export const customerController = makeCustomerController(customerUseCases);
export const staffController = makeStaffController(staffUseCases);
