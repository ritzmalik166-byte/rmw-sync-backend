import db from "../db/connect.js";

/**
 * Allows the request only when the authenticated user (req.user, set by
 * user_validation_middleware) is flagged as platform super admin in apt_users.
 */
const super_admin_only = async (req, res, next) => {
  try {
    const user_id = Number(req.user?.user_id);
    if (!user_id) {
      return res.status(401).json({ message: "Unauthorized", success: false });
    }

    const [rows] = await db
      .promise()
      .query("SELECT is_super_admin FROM apt_users WHERE id = ?", [user_id]);

    if (rows.length === 0 || !Number(rows[0].is_super_admin)) {
      return res
        .status(403)
        .json({ message: "Super admin access required", success: false });
    }

    next();
  } catch (error) {
    console.error("Error in super_admin_only middleware:", error);
    return res
      .status(500)
      .json({ message: "Error authorizing super admin", success: false });
  }
};

export default super_admin_only;
