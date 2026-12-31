import express from "express";
import multer from "multer";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import user_membership_checker from "../middlewares/user_membership_checker.js";
import employee_feature_checker from "../middlewares/employee_feature_checker.js";
import * as c from "../controllers/punch.controller.js";

// Punch in and out from the app or the website, inside the places management chose. The checks are in services/punch/punch.js.
const router = express.Router();
const may = (permission) => employee_feature_checker("company-attendance-management", "punch-locations", permission);
const pictures = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1.5 * 1024 * 1024, files: 3, fields: 20, fieldSize: 20 * 1024 } });
const frames = (req, res, next) => pictures.array("frames", 3)(req, res, (err) => (err ? res.status(400).json({ success: false, message: "The pictures could not be read. Please try again." }) : next()));

router.use(user_validation_middleware, req_sender_auth, user_membership_checker);

// the signed-in person
router.get("/me", c.getMine);
router.post("/question", c.postQuestion);
router.post("/device", c.postDevice);
router.post("/fingerprint", c.postFingerprint);
router.post("/face", frames, c.postFace);
router.delete("/face", c.deleteFace);
router.post("/", frames, c.postPunch);

// management
router.get("/manage", may("read"), c.getOverview);
router.get("/manage/log", may("read"), c.getLog);
router.post("/manage/places", may("create"), c.postPlace);
router.put("/manage/places/:id", may("update"), c.putPlace);
router.delete("/manage/places/:id", may("delete"), c.deletePlace);
router.post("/manage/network", may("create"), c.postNetwork);
router.post("/manage/devices/:id/decision", may("update"), c.postDeviceDecision);
router.delete("/manage/devices/:id", may("update"), c.deleteDevice);
router.get("/manage/faces/:id/photo", may("read"), c.getFacePhoto);
router.post("/manage/faces/:id/decision", may("update"), c.postFaceDecision);
router.delete("/manage/faces/:id", may("update"), c.deletePersonFace);

export default router;
