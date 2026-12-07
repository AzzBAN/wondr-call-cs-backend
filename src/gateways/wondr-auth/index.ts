// Builds the real Wondr Auth gateway from config. Policies receive it through policies/index.ts.
import { config } from "../../config";
import { makeJwksWondrTokenVerifier } from "./jwks-wondr-token-verifier";

export const wondrTokenVerifier = makeJwksWondrTokenVerifier(config.wondrAuth);
