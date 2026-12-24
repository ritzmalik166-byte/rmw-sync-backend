import { Router } from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import mobile_session_only from "../middlewares/mobile_session_only.js";
import { listSessions, refresh, revoke, signIn, signOut, verifySignIn } from "../services/mobileSession.js";
import { sendLoginOtp } from "../services/loginOtp.js";

const router = Router();
const own = [user_validation_middleware, mobile_session_only];

const answer = (work) => async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    res.status(200).json({ success: true, data: await work(req) });
  } catch (error) {
    if (!error.status) console.error("[mobile-auth]", error);
    res.status(error.status ?? 500).json({ success: false, code: error.code && error.status ? error.code : undefined, message: error.status ? error.message : "Something went wrong. Please try again." });
  }
};

router.post("/login", answer((req) => signIn(req.body ?? {}, req.ip)));
router.post("/login/send-otp", answer((req) => sendLoginOtp(req.body, "mobile")));
router.post("/login/verify-otp", answer((req) => verifySignIn(req.body ?? {})));
router.post("/refresh", answer((req) => refresh(req.body?.refresh_token)));
router.post("/logout", answer((req) => signOut(req.body?.refresh_token)));
router.get("/sessions", ...own, answer((req) => listSessions(req.user.user_id, req.user.sid)));
router.delete("/sessions/:id", ...own, answer((req) => revoke(req.user.user_id, String(req.params.id), "signed_out_remotely")));

export default router;
