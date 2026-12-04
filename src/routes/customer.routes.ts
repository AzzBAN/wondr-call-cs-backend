import { Router, type RequestHandler } from "express";
import type { CustomerController } from "../controllers/customer.controller";
import { makeCallback } from "./make-callback";

type Deps = {
  controller: CustomerController;
  /** Must allow only logged-in staff (AGENT/ADMIN): customer data is personal data. */
  guard: RequestHandler;
};

/** Read-only customer endpoints for the dashboard. Mounted at /api/customers. */
export function makeCustomerRoutes({ controller, guard }: Deps): Router {
  const router = Router();
  router.use(guard);

  router.get("/", makeCallback(controller.listCustomers)); // ?q=nadia&page=1&pageSize=20
  router.get("/:cif", makeCallback(controller.getCustomer));

  return router;
}
