import db from "../db/connect.js";
import * as positions from "../services/org/positions.js";

// The older role endpoints. They follow the same rules as the Roles & designations page (services/org/positions.js).
const viaPositions = (status, message, fn) => async (req, res) => {
  try {
    const result = await fn(req.body ?? {}, req.org_id, req.user.user_id);
    return res.status(status).json({ message, ...(result?.id ? { roleId: result.id } : {}) });
  } catch (error) {
    if (!error.status) console.error("Error changing roles: ", error);
    return res.status(error.status || 500).json({ message: error.status ? error.message : "Error changing roles" });
  }
};

export const create_user_role_controller = viaPositions(201, "Role created successfully", (b, org, user) => positions.create(org, user, "role", { name: b.role_name }));
export const update_user_role_controller = viaPositions(200, "Role updated successfully", (b, org, user) => positions.rename(org, user, "role", b.role_id, { name: b.role_name }));
export const delete_user_role_controller = viaPositions(200, "Role deleted successfully", (b, org, user) => positions.remove(org, user, "role", b.role_id));
export const assign_user_role_controller = viaPositions(200, "New role assigned to user successfully", (b, org, user) => positions.assign(org, user, { user_ids: [b.user_id], role_id: b.new_role_id }));

// :: Tested and Working Fine ::
export const get_all_user_roles_controller = async (req, res) => {
  try {
    const organization_id = req.body.organization_id ?? req.query.organization_id;
    if (!organization_id) {
      return res.status(400).json({ message: "Organization id is required" });
    }
    const user = req.user;
    if (!user) {
      return res.status(401).json({ message: "Unauthorized" });
    }
    
    const [roles] = await db.promise().query(
      `SELECT * FROM apt_roles
       WHERE org_id = ?
         AND LOWER(TRIM(role_name)) != ?`,
      [organization_id, "admin"],
    );
    return res
      .status(200)
      .json({ message: "User roles fetched successfully", data: roles });
  } catch (error) {
    console.log("Error getting all user roles: ", error);
    return res.status(500).json({ message: "Error getting all user roles" });
  }
};
