// Builds the real core banking gateway from config. Use cases receive it through use-cases/index.ts.
import { config } from "../../config";
import { HttpCoreBankingClient } from "./http-core-banking.client";

export const coreBanking = new HttpCoreBankingClient(config.coreBanking);
