import express from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import { chooseLateSettlement, readNotifications } from "../controllers/attendance.policy.controller.js";

const router = express.Router();
const auth = [user_validation_middleware, req_sender_auth];
router.post("/notifications/read", ...auth, readNotifications);
router.post("/late-settlements/:id/choice", ...auth, chooseLateSettlement);
export default router;
