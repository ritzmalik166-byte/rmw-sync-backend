import express from "express";
import  user_validation_middleware   from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import user_membership_checker from "../middlewares/user_membership_checker.js";
const router = express.Router();
/** These did not check where somebody is. Punching from the app or the website is /api/punch now. */
export const moved = (req, res) => res.status(410).json({ success: false, message: "Punch in and out from the punch card on your home page." });

router.post("/check-in", user_validation_middleware, req_sender_auth, user_membership_checker, moved);
router.post("/check-out", user_validation_middleware, req_sender_auth, user_membership_checker, moved);
export default router;