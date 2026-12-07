import { Router } from "express";
import type { CustomerController } from "../controllers/customer.controller";
import type { Policies } from "../policies/policies";
import { makeCallback } from "./make-callback";

type Deps = {
  controller: CustomerController;
  policies: Pick<Policies, "requireStaff">;
};

/** Customer CRUD and call-history endpoints for staff (personal data). Mounted at /api/customers. */
export function makeCustomerRoutes({ controller, policies }: Deps): Router {
  const router = Router();
  const readers = policies.requireStaff("AGENT", "SUPERVISOR", "ADMIN");
  const admin = policies.requireStaff("ADMIN");

  router.post("/", admin, makeCallback(controller.createCustomer));
  router.get("/", readers, makeCallback(controller.listCustomers)); // ?q=nadia&page=1&pageSize=20
  router.get("/:cif/calls", readers, makeCallback(controller.listCustomerCalls)); // ?from=&to=&page=1&pageSize=20
  router.get("/:cif", readers, makeCallback(controller.getCustomer));
  router.patch("/:cif", admin, makeCallback(controller.updateCustomer));
  router.delete("/:cif", admin, makeCallback(controller.deleteCustomer));

  return router;
}
