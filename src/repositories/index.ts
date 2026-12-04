// Builds the real (Oracle) repositories. Use cases receive them through use-cases/index.ts.
import { query, withTransaction } from "../database";
import { makeCallSessionRepository } from "./call-sessions.repo";
import { makeCustomerRepository } from "./customers.repo";
import { makeStaffRepository } from "./staff.repo";
import type { Transaction } from "./types";

export const callSessionRepository = makeCallSessionRepository({ query });
export const customerRepository = makeCustomerRepository({ query });
export const staffRepository = makeStaffRepository({ query });

export const transaction: Transaction = withTransaction;
