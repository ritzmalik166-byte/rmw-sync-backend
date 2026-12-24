import { pool } from "./connect.js";
import { CATALOG } from "../config/accessCatalog.js";

/**
 * Feature Access. Safe to run on every start (only adds what is missing).
 *   - a permission in config/accessCatalog.js that the database does not know yet is created, for every organization that has its parent feature
 *   - people who already have a management feature get the management dashboard; nobody loses one here
 */
export async function ensureAccessSchema() {
  const db = pool.promise();
  const [features] = await db.query("SELECT id, feature_val FROM apt_features");
  const [subs] = await db.query("SELECT s.id, f.feature_val, s.sub_feature_path FROM apt_sub_features s JOIN apt_features f ON f.id = s.parent_feature_id");
  const featureId = new Map(features.map((f) => [f.feature_val, f.id]));
  const subId = new Map(subs.map((s) => [`${s.feature_val}/${s.sub_feature_path}`, s.id]));

  for (const service of CATALOG) {
    for (const key of service.grants) {
      if (subId.has(key)) continue;
      const [feature, path] = key.split("/");
      if (!featureId.has(feature)) {
        const [made] = await db.query("INSERT INTO apt_features (feature_name, feature_val) VALUES (?, ?)", [service.group, feature]);
        featureId.set(feature, made.insertId);
        await db.query("INSERT INTO apt_org_feature_access (org_id, feature_id) SELECT id, ? FROM apt_organizations", [made.insertId]);
      }
      const parent = featureId.get(feature);
      const [made] = await db.query("INSERT INTO apt_sub_features (sub_feature_name, parent_feature_id, sub_feature_path) VALUES (?, ?, ?)", [service.label, parent, path]);
      subId.set(key, made.insertId);
      await db.query(
        "INSERT IGNORE INTO apt_org_sub_features_access (org_id, sub_feature_id, parent_feature_id) SELECT org_id, ?, feature_id FROM apt_org_feature_access WHERE feature_id = ?",
        [made.insertId, parent]);
    }
  }

  const firstGrants = CATALOG.filter((s) => s.category === "management").map((s) => subId.get(s.grants[0]));
  await db.query(
    `INSERT INTO dashboard_management (employee_id, org_id, dashboard_type)
     SELECT DISTINCT a.employee_id, a.org_id, 'management' FROM org_employee_sub_features_access a
       JOIN org_employee_feature_access f ON f.employee_id = a.employee_id AND f.org_id = a.org_id AND f.feature_id = a.feature_id
      WHERE a.access_permission = 1 AND f.access_permission = 1 AND a.feature_access LIKE '%read%' AND a.sub_feature_id IN (?)
     ON DUPLICATE KEY UPDATE dashboard_type = 'management'`, [firstGrants]);
}
