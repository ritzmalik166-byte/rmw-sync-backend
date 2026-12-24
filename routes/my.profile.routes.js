import express from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import user_membership_checker from "../middlewares/user_membership_checker.js";
import upload from "../middlewares/multer.js";
import { getMyProfile, patchMyProfile, postEmailCode, postMyPhoto } from "../controllers/my.profile.controller.js";

// An employee's own contact details, password and photo.
const router = express.Router();
const auth = [user_validation_middleware, req_sender_auth, user_membership_checker];

const photo = (req, res, next) => upload.single("file")(req, res, (err) => {
  if (!err) return next();
  return res.status(400).json({ success: false, message: err.code === "LIMIT_FILE_SIZE" ? "The photo must be 5 MB or smaller." : "Choose a JPG, PNG or WebP photo." });
});

router.get("/", ...auth, getMyProfile);
router.patch("/", ...auth, patchMyProfile);
router.post("/code", ...auth, postEmailCode);
router.post("/photo", ...auth, photo, postMyPhoto);

export default router;
