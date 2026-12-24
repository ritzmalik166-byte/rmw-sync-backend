import { Router } from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import user_membership_checker from "../middlewares/user_membership_checker.js";
import employee_feature_checker from "../middlewares/employee_feature_checker.js";
import payroll_manager_access from "../middlewares/payroll_manager_access.js";
import salary_lock from "../middlewares/salary_lock.js";
import * as c from "../controllers/shift.attendance.controller.js";

const router = Router();
router.use(user_validation_middleware, req_sender_auth, user_membership_checker);

// Shifts and who is on them (HR, or anyone given the shift feature)
const shifts = (page, permission) => employee_feature_checker("company-shift-management", page, permission);
router.get("/setup", shifts("manage-shifts", "read"), c.getSetup);
router.post("/shifts", shifts("create-new-shift", "create"), c.postShift);
router.put("/shifts/:id", shifts("manage-shifts", "update"), c.putShift);
router.delete("/shifts/:id", shifts("manage-shifts", "delete"), c.removeShift);
router.post("/assignments", shifts("assign-employee", "create"), c.postAssignment);
router.delete("/assignments/:id", shifts("un-assign-employee", "update"), c.removeAssignment);

// The employee's own month. Salary needs the password key, as on the My salary page.
router.get("/me/attendance", c.getMyAttendance);
router.get("/me/salary", salary_lock, c.getMySalary);

// Everyone's month
const attendance = employee_feature_checker("company-attendance-management", "manage-attendances", "read");
router.get("/manage/attendance", attendance, c.getAttendanceList);
router.get("/manage/attendance/:user_id", attendance, c.getEmployeeAttendance);
router.get("/manage/salary", payroll_manager_access("read"), c.getSalaryList);
router.get("/manage/salary/:user_id", payroll_manager_access("read"), c.getEmployeeSalary);

export default router;
