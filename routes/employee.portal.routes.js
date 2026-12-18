import express from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import {
  getEmployeeDashboard,
  getEmployeeMonthAttendance,
  getEmployeeAttendanceAnalytics,
  getEmployeePunches,
  getEmployeeRules,
  getEmployeeProfile,
} from "../controllers/employee.portal.controller.js";

// Read-only, self-service: each endpoint returns only the signed-in employee's own data.
const router = express.Router();
const auth = [user_validation_middleware, req_sender_auth];

router.get("/dashboard", ...auth, getEmployeeDashboard);
router.get("/attendance", ...auth, getEmployeeMonthAttendance);
router.get("/analytics", ...auth, getEmployeeAttendanceAnalytics);
router.get("/punches", ...auth, getEmployeePunches);
router.get("/rules", ...auth, getEmployeeRules);
router.get("/profile", ...auth, getEmployeeProfile);

export default router;
