import express from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import user_membership_checker from "../middlewares/user_membership_checker.js";
import * as c from "../controllers/org.positions.controller.js";

// Who may do what is decided in services/org/positions.js.
const router = express.Router();
router.use(user_validation_middleware, req_sender_auth, user_membership_checker);

router.get("/", c.getPositions);
router.patch("/people", c.assignPeople);
for (const kind of ["role", "designation"]) {
  router.post(`/${kind}s`, c.postItem(kind));
  router.patch(`/${kind}s/:id`, c.patchItem(kind));
  router.delete(`/${kind}s/:id`, c.deleteItem(kind));
}

export default router;
