// Plugs the real use cases and config into the policies. Routes import from here.
import { config } from "../config";
import { authUseCases, tokenService } from "../use-cases";
import { makePolicies } from "./policies";

export const policies = makePolicies({
  authUseCases,
  rateLimits: config.rateLimits,
  tokens: tokenService,
  recording: { enabled: config.recording.enabled, webhookKey: config.recording.webhookKey },
});
