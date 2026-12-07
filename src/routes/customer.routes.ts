import { Router, type RequestHandler } from "express";
import type { CustomerController } from "../controllers/customer.controller";
import { makeCallback } from "./make-callback";

type Deps = {
  controller: CustomerController;
  /** Must allow only logged-in staff (AGENT/ADMIN): customer data is personal data. */
  guard: RequestHandler;
};

/** Customer CRUD and call-history endpoints for staff. Mounted at /api/customers. */
export function makeCustomerRoutes({ controller, guard }: Deps): Router {
  const router = Router();
  router.use(guard);

  router.post("/", makeCallback(controller.createCustomer));
  router.get("/", makeCallback(controller.listCustomers)); // ?q=nadia&page=1&pageSize=20
  router.get("/:cif/calls", makeCallback(controller.listCustomerCalls)); // ?from=&to=&page=1&pageSize=20
  router.get("/:cif", makeCallback(controller.getCustomer));
  router.patch("/:cif", makeCallback(controller.updateCustomer));
  router.delete("/:cif", makeCallback(controller.deleteCustomer));

  return router;
}
