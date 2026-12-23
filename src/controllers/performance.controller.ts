import type { PerformanceUseCases } from "../use-cases/performance.use-cases";
import { ok, staffIdOf, validateRequest, type Controller } from "./http";
import { PerformanceQuery, toPerformanceResponse, toTeamPerformanceResponse } from "./performance.dto";

export type PerformanceController = Readonly<Record<keyof PerformanceUseCases, Controller>>;

export function makePerformanceController(useCases: PerformanceUseCases): PerformanceController {
  const controller: PerformanceController = {
    async getTeamPerformance(req) {
      const { query } = validateRequest(req, { query: PerformanceQuery });
      return ok(toTeamPerformanceResponse(await useCases.getTeamPerformance({ period: query.period })));
    },

    async getMyPerformance(req) {
      const agentId = staffIdOf(req);
      const { query } = validateRequest(req, { query: PerformanceQuery });
      return ok(toPerformanceResponse(await useCases.getMyPerformance({ agentId, period: query.period })));
    },
  };
  return Object.freeze(controller);
}
