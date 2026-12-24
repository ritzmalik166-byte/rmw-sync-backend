import express from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import user_membership_checker from "../middlewares/user_membership_checker.js";
import salary_lock from "../middlewares/salary_lock.js";
import payroll_manager_access from "../middlewares/payroll_manager_access.js";
import {
  deleteSalaryStructure, downloadBulkPayslips, downloadEmployeePayslip, downloadMyPayslip, finalizePayroll, getEmployeeHistory, getEmployeePayslip, getEmployeeSalary,
  getMyPayslip, getMySalary, getMySalaryHistory, getPayrollSettings, getRunSummary, listBulkPayslips, listEmployees, previewSalaryStructure, runPayroll,
  savePayrollSettings, saveSalaryStructure, unlockMySalary,
} from "../controllers/payroll.controller.js";

const router = express.Router();
const auth = [user_validation_middleware, req_sender_auth];
const read = [...auth, payroll_manager_access("read")];
const write = [...auth, payroll_manager_access("update")];

const own = [...auth, user_membership_checker, salary_lock];

// Employee self-service: locked until the login password is entered again
router.post("/me/unlock", ...auth, user_membership_checker, unlockMySalary);
router.get("/me/salary", ...own, getMySalary);
router.get("/me/history", ...own, getMySalaryHistory);
router.get("/me/payslip", ...own, getMyPayslip);
router.get("/me/payslip/pdf", ...own, downloadMyPayslip);

// HR / managers
router.get("/manage/employees", ...read, listEmployees);
router.get("/manage/salary", ...read, getEmployeeSalary);
router.get("/manage/history", ...read, getEmployeeHistory);
router.post("/manage/structure/preview", ...read, previewSalaryStructure);
router.put("/manage/structure", ...write, saveSalaryStructure);
router.delete("/manage/structure", ...write, deleteSalaryStructure);
router.get("/manage/run", ...read, getRunSummary);
router.post("/manage/run", ...write, runPayroll);
router.post("/manage/run/status", ...write, finalizePayroll);
router.get("/manage/payslip", ...read, getEmployeePayslip);
router.get("/manage/payslip/pdf", ...read, downloadEmployeePayslip);
router.post("/manage/payslips", ...read, listBulkPayslips);
router.post("/manage/payslips/zip", ...read, downloadBulkPayslips);
router.get("/manage/settings", ...read, getPayrollSettings);
router.put("/manage/settings", ...write, savePayrollSettings);

export default router;
