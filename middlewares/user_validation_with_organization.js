import db from "../db/connect.js";

const user_validation_with_organization = async (req, res, next) => {
  try {
    const user_id = req.user?.user_id;

    if (!user_id) {
      return res.status(401).json({
        message: "Unauthorized",
        success: false,
      });
    }

    // Get Organization ID From apt_org_members
    const [rows] = await db
      .promise()
      .query(
        `SELECT org_id FROM apt_org_members WHERE user_id = ? AND is_active = 1 ORDER BY org_id ASC LIMIT 1`,
        [user_id],
      );

    if (rows.length === 0 || !rows[0].org_id) {
      return res.status(401).json({
        message: "Unauthorized",
        success: false,
      });
    }
    const org_id = rows[0].org_id;

    // Check If The Organization Exists
    const [organization] = await db
      .promise()
      .query(`SELECT * FROM apt_organizations WHERE id = ?`, [org_id]);

    if (organization.length === 0) {
      return res.status(404).json({
        message: "Organization Not Found",
        success: false,
      });
    }

    req.org_id = org_id;
    req.organization = organization[0];
    next();
  } catch (error) {
    console.log(
      "Internal Server Errors In User Validation With Organization Middleware",
      error,
    );
    return res.status(500).json({
      message: "Internal Server Errors",
      error: error.message,
      success: false,
    });
  }
};

export default user_validation_with_organization;
