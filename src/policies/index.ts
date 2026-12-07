// Plugs the real use cases and config into the policies. Routes import from here.
import { config } from "../config";
import { authUseCases } from "../use-cases";
import { makePolicies } from "./policies";

export const policies = makePolicies({ authUseCases, rateLimits: config.rateLimits });
