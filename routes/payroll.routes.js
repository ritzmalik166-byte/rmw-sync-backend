import express from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import payroll_manager_access from "../middlewares/payroll_manager_access.js";
import {
  deleteSalaryStructure, downloadEmployeePayslip, downloadMyPayslip, finalizePayroll, getEmployeePayslip, getEmployeeSalary,
  getMyPayslip, getMySalary, getPayrollSettings, getRunSummary, listEmployees, previewSalaryStructure, runPayroll,
  savePayrollSettings, saveSalaryStructure,
} from "../controllers/payroll.controller.js";

const router = express.Router();
const auth = [user_validation_middleware, req_sender_auth];
const read = [...auth, payroll_manager_access("read")];
const write = [...auth, payroll_manager_access("update")];

// Employee self-service
router.get("/me/salary", ...auth, getMySalary);
router.get("/me/payslip", ...auth, getMyPayslip);
router.get("/me/payslip/pdf", ...auth, downloadMyPayslip);

// HR / managers
router.get("/manage/employees", ...read, listEmployees);
router.get("/manage/salary", ...read, getEmployeeSalary);
router.post("/manage/structure/preview", ...read, previewSalaryStructure);
router.put("/manage/structure", ...write, saveSalaryStructure);
router.delete("/manage/structure", ...write, deleteSalaryStructure);
router.get("/manage/run", ...read, getRunSummary);
router.post("/manage/run", ...write, runPayroll);
router.post("/manage/run/status", ...write, finalizePayroll);
router.get("/manage/payslip", ...read, getEmployeePayslip);
router.get("/manage/payslip/pdf", ...read, downloadEmployeePayslip);
router.get("/manage/settings", ...read, getPayrollSettings);
router.put("/manage/settings", ...write, savePayrollSettings);

export default router;
