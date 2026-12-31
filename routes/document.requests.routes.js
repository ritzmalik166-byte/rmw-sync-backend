import express from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import user_membership_checker from "../middlewares/user_membership_checker.js";
import employee_feature_checker from "../middlewares/employee_feature_checker.js";
import upload from "../middlewares/multer.js";
import * as c from "../controllers/document.requests.controller.js";

// Documents that management asks for with a last date, and that employees upload themselves.
const router = express.Router();
const may = (permission) => employee_feature_checker("employee-management", "manage-employee", permission);
const files = (req, res, next) => upload.any()(req, res, (err) => {
  if (!err) return next();
  return res.status(400).json({ success: false, message: err.code === "LIMIT_FILE_SIZE" ? "Each file must be 5 MB or smaller." : "Use a JPG, PNG, WebP or PDF file." });
});

router.use(user_validation_middleware, req_sender_auth, user_membership_checker);

// the signed-in person's own requests
router.get("/mine", c.getMine);
router.post("/items/:id/upload", files, c.postUpload);

// management
router.get("/types", c.getTypes);
router.get("/", may("read"), c.getAll);
router.post("/", may("create"), c.postRequest);
router.patch("/:id", may("update"), c.patchRequest);
router.post("/:id/cancel", may("update"), c.postCancel);
router.post("/items/:id/send-back", may("update"), c.postSendBack);

export default router;
