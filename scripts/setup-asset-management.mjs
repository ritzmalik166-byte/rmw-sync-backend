/**
 * Adds the "Asset Management" feature to an organization and gives it to the owner and the people named.
 * Run once; afterwards the owner changes who has it under Settings > Feature Access.
 *
 *   node scripts/setup-asset-management.mjs <org_id> <user_id> [<user_id> ...]
 */
import { pool } from "../db/connect.js";

const [orgId, ...userIds] = process.argv.slice(2).map(Number);
if (!orgId || !userIds.length || userIds.some((n) => !Number.isInteger(n) || n < 1)) {
  console.error("Usage: node scripts/setup-asset-management.mjs <org_id> <user_id> [<user_id> ...]");
  process.exit(1);
}
const conn = await pool.promise().getConnection();
try {
  await conn.beginTransaction();
  const [[org]] = await conn.query("SELECT owner_id FROM apt_organizations WHERE id = ?", [orgId]);
  if (!org) throw new Error("Organization not found");
  const [members] = await conn.query(
    "SELECT u.id, u.user_name FROM apt_org_members m JOIN apt_users u ON u.id = m.user_id WHERE m.org_id = ? AND m.is_active = 1 AND u.id IN (?)", [orgId, userIds]);
  if (members.length !== new Set(userIds).size) throw new Error("Some of these people are not active in this organization");

  await conn.query("INSERT INTO apt_features (feature_name, feature_val) VALUES ('Asset Management', 'asset-management') ON DUPLICATE KEY UPDATE feature_name = VALUES(feature_name)");
  const [[{ id: feature }]] = await conn.query("SELECT id FROM apt_features WHERE feature_val = 'asset-management'");
  let [[sub]] = await conn.query("SELECT id FROM apt_sub_features WHERE parent_feature_id = ? AND sub_feature_path = 'manage-assets'", [feature]);
  if (!sub) [{ insertId: sub }] = await conn.query("INSERT INTO apt_sub_features (sub_feature_name, parent_feature_id, sub_feature_path) VALUES ('Manage Assets', ?, 'manage-assets')", [feature]);
  const subId = sub.id ?? sub;

  const [[onOrg]] = await conn.query("SELECT id FROM apt_org_feature_access WHERE org_id = ? AND feature_id = ?", [orgId, feature]);
  if (!onOrg) await conn.query("INSERT INTO apt_org_feature_access (org_id, feature_id) VALUES (?, ?)", [orgId, feature]);
  await conn.query("INSERT IGNORE INTO apt_org_sub_features_access (org_id, sub_feature_id, parent_feature_id) VALUES (?, ?, ?)", [orgId, subId, feature]);
  await conn.query("INSERT IGNORE INTO apt_role_features (role_id, feature_id, org_id) SELECT id, ?, org_id FROM apt_roles WHERE org_id = ? AND role_name = 'admin'", [feature, orgId]);

  for (const id of new Set([org.owner_id, ...userIds])) {
    await conn.query(
      "INSERT INTO org_employee_feature_access (employee_id, org_id, feature_id, access_permission) VALUES (?, ?, ?, 1) ON DUPLICATE KEY UPDATE access_permission = 1", [id, orgId, feature]);
    await conn.query(
      `INSERT INTO org_employee_sub_features_access (employee_id, org_id, feature_id, sub_feature_id, access_permission, feature_access) VALUES (?, ?, ?, ?, 1, 'create-read-update-delete')
       ON DUPLICATE KEY UPDATE access_permission = 1, feature_access = VALUES(feature_access)`, [id, orgId, feature, subId]);
  }
  await conn.commit();
  console.log(`Asset Management is on for: the owner, ${members.map((m) => m.user_name).join(", ")}`);
} catch (err) {
  await conn.rollback();
  console.error("Setup failed:", err.message);
  process.exitCode = 1;
} finally {
  conn.release();
}
process.exit();
