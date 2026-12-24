import jwt from "jsonwebtoken";

/**
 * Second lock on an employee's own salary. A login alone is not enough: the page trades the login password
 * for a short-lived key (POST /api/payroll/me/unlock) and sends it with every salary request.
 * The key has its own secret, so it can never be used as a login token, or the other way round.
 */
export const SALARY_KEY_SECONDS = 15 * 60;
const secret = () => `${process.env.JWT_SECRET}:salary-key`;

export const createSalaryKey = (userId, orgId) =>
  jwt.sign({ user_id: Number(userId), org_id: Number(orgId) }, secret(), { expiresIn: SALARY_KEY_SECONDS });

export default function salary_lock(req, res, next) {
  try {
    const key = jwt.verify(String(req.headers["x-salary-key"] ?? ""), secret());
    if (key.user_id === Number(req.user.user_id) && key.org_id === Number(req.org_id)) {
      res.setHeader("Cache-Control", "no-store");
      return next();
    }
  } catch {
    // missing, expired or not a salary key
  }
  // 423, not 401: the login is still fine, only the salary page is locked
  return res.status(423).json({ success: false, message: "Your salary is locked. Enter your password to open it." });
}
