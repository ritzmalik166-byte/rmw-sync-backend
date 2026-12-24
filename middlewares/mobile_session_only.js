/** For routes that only make sense for the mobile app. Runs after user_validation_middleware, which has checked the session. */
export default function mobile_session_only(req, res, next) {
  if (req.user?.client === "mobile" && req.user.sid) return next();
  return res.status(403).json({ success: false, message: "Sign in from the mobile app to do this." });
}
