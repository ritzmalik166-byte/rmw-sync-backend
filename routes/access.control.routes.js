import { Router } from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import user_membership_checker from "../middlewares/user_membership_checker.js";
import { getAccess, getMine, putPerson } from "../controllers/access.control.controller.js";

const router = Router();
router.use(user_validation_middleware, req_sender_auth, user_membership_checker);

// Who may look or change is decided in services/access/featureAccess.js
router.get("/", getAccess);
router.get("/me", getMine);
router.put("/people/:user_id", putPerson);

export default router;
