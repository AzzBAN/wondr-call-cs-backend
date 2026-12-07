// Plugs the real repositories and gateways into the use cases. Controllers import from here.
import { config } from "../config";
import { coreBanking } from "../gateways/core-banking";
import { callSessionRepository, customerRepository, staffRepository, transaction } from "../repositories";
import { bcryptPasswordHasher } from "../shared/password";
import { makeCallUseCases } from "./call.use-cases";
import { makeCustomerUseCases } from "./customer.use-cases";
import { makeStaffUseCases } from "./staff.use-cases";

const clock = () => new Date();

export const customerUseCases = makeCustomerUseCases({
  customerRepository,
  callSessionRepository,
  transaction,
  clock,
});

export const callUseCases = makeCallUseCases({
  callSessionRepository,
  customerRepository,
  staffRepository,
  coreBanking,
  upsertCustomer: customerUseCases.upsertCustomer,
  transaction,
  clock,
  ringTimeoutMs: config.calls.ringTimeoutMs,
  missedTimeoutMs: config.calls.missedTimeoutMs,
});

export const staffUseCases = makeStaffUseCases({
  staffRepository,
  passwordHasher: bcryptPasswordHasher,
  transaction,
  clock,
  onAgentAvailable: async () => {
    await callUseCases.dispatchNextCall();
  },
});
