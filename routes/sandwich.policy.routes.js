import express from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import payroll_manager_access from "../middlewares/payroll_manager_access.js";
import { deletePolicy, getPolicy, getReport, postPreview, putPolicy } from "../controllers/sandwich.policy.controller.js";

// Owner, admin and HR, or anyone given the payroll feature. Employees see the rules on their Rules & policy page.
const router = express.Router();
const auth = [user_validation_middleware, req_sender_auth];
const read = [...auth, payroll_manager_access("read")];
const write = [...auth, payroll_manager_access("update")];

router.get("/", ...read, getPolicy);
router.put("/", ...write, putPolicy);
router.delete("/versions/:id", ...write, deletePolicy);
router.get("/report", ...read, getReport);
router.post("/preview", ...read, postPreview);

export default router;
