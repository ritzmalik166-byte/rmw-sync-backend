import express from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import portal_subject_resolver from "../middlewares/portal_subject_resolver.js";
import {
  getEmployeeDashboard,
  getEmployeeMonthAttendance,
  getEmployeeAttendanceAnalytics,
  getEmployeePunches,
  getEmployeeRules,
  getEmployeeProfile,
  getEmployeeLeaveRequests,
} from "../controllers/employee.portal.controller.js";
import user_membership_checker from "../middlewares/user_membership_checker.js";
import { getColleague, getTaskAssigners, getTeamMap } from "../controllers/colleague.controller.js";
import { getLateSettlements, getNotifications } from "../controllers/attendance.policy.controller.js";

// Read-only. Returns the signed-in employee's own data; owner/admin/hr may pass ?user_id= for a colleague.
const router = express.Router();
const auth = [user_validation_middleware, req_sender_auth, portal_subject_resolver];

router.get("/dashboard", ...auth, getEmployeeDashboard);
router.get("/attendance", ...auth, getEmployeeMonthAttendance);
router.get("/analytics", ...auth, getEmployeeAttendanceAnalytics);
router.get("/punches", ...auth, getEmployeePunches);
router.get("/rules", ...auth, getEmployeeRules);
router.get("/profile", ...auth, getEmployeeProfile);
router.get("/leave-requests", ...auth, getEmployeeLeaveRequests);
router.get("/notifications", ...auth, getNotifications);
router.get("/late-settlements", ...auth, getLateSettlements);

// Basics about other people in the same organization, open to every active member.
const member = [user_validation_middleware, req_sender_auth, user_membership_checker];
router.get("/colleague", ...member, getColleague);
router.get("/task-assigners", ...member, getTaskAssigners);
router.get("/team-map", ...member, getTeamMap);

export default router;
