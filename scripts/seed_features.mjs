/**
 * Seeds the feature / sub-feature catalog from the portal routes
 * (client/app/(portal)/dashboard and user-dashboard) and grants every
 * feature to an organization and its owner (admin).
 *
 *   node scripts/seed_features.mjs                       -> Ritz Media World
 *   node scripts/seed_features.mjs "Other Org Name"
 *
 * feature_val / sub_feature_path values MUST match the keys used by
 * client/components/portal-dashboard/Layout/LeftSideBar.tsx and by
 * employee_feature_checker(...) / user_feature_access_checker(...) in server/routes.
 * Safe to re-run.
 */
import "dotenv/config";
import mysql from "mysql2/promise";

const ORG_NAME = process.argv[2] || "Ritz Media World";
const FULL_ACCESS = "create-read-update-delete";

export const FEATURE_CATALOG = [
  // ---------------- Management dashboard: /dashboard/[org_id]/... ----------------
  {
    name: "Organization Overview",
    val: "get-organization-info",
    subs: [["Home", "home"]],
  },
  {
    name: "Employee Management",
    val: "employee-management",
    subs: [
      ["Manage Employees", "manage-employee"],
      ["New Hires", "employee-onboarding"],
      ["Leave Schedule", "leave-schedule"],
      ["Previous Company Reference", "previous-company-reference"],
      ["Background Verification", "background-verification"],
      ["Manage Employee Leaves", "employee-leave-management"],
      ["Team Creation", "create-team"],
      ["Team Management", "team-management"],
      ["Team Group", "team-group"],
      ["Employee Assets Management", "employee-assets-management"],
      ["Asset Handover", "asset-handover"],
      ["Employees Exit Management", "employee-offboarding"],
      ["Employee Leave Types", "manage-leave-types"],
    ],
  },
  {
    name: "Organization Roles",
    val: "employees-roles-management",
    subs: [
      ["Manage Roles", "manage-roles"],
      ["Create New Role", "create-new-role"],
    ],
  },
  {
    name: "Company Features Access Management",
    val: "employees-features-management",
    subs: [
      ["Manage Organization Features", "manage-organization-features"],
      ["Assign Features To Employee", "assign-features-to-the-employee"],
      ["Assign Features Role Wise", "assign-features-role-wise"],
      ["Get Employee Accessible Features", "get-employee-accessible-features"],
    ],
  },
  {
    name: "Dashboard Management",
    val: "dashboard-management",
    subs: [
      ["Assign Dashboard To Employee", "assign-dashboard-to-employee"],
      ["Manage Assigned Dashboards", "manage-assigned-dashboards"],
    ],
  },
  {
    name: "Company IP Addresses Management",
    val: "company-ip-addresses-management",
    subs: [
      ["Create New IP Address", "create-new-ip-address"],
      ["Manage IP Addresses", "manage-ip-addresses"],
      ["Assign IP Address To Employee", "assign-ip-address-to-employee"],
      ["Unassign IP Address From Employee", "unassign-ip-address-from-employee"],
    ],
  },
  {
    name: "Company Shift Management",
    val: "company-shift-management",
    subs: [
      ["Manage Shifts", "manage-shifts"],
      ["Create New Shift", "create-new-shift"],
      ["Assign Employee To Shift", "assign-employee"],
      ["Unassign Employee From Shift", "un-assign-employee"],
    ],
  },
  {
    name: "Company Holiday Management",
    val: "company-holiday-management",
    subs: [["Manage Holidays", "manage-holidays"]],
  },
  {
    name: "Company Attendance Management",
    val: "company-attendance-management",
    subs: [
      ["Manage Attendances", "manage-attendances"],
      ["Map Users With Emp Code", "map-users-with-emp-code"],
      ["My Attendance History", "my-attendance-history"],
    ],
  },
  {
    name: "Company Leave Management",
    val: "company-leave-management",
    subs: [
      ["Manage Leave Types", "manage-leave-types"],
      ["Paid Leaves Management", "paid-leaves-management"],
      ["My Leaves", "my-leaves"],
    ],
  },
  {
    name: "Payroll Management",
    val: "payroll-management",
    subs: [["Manage Salary", "manage-salary"]],
  },
  {
    name: "Task Management",
    val: "task-management",
    subs: [
      ["Manage Employees Tasks", "manage-employees-tasks"],
      ["Assign Task To Employees", "assign-task-to-employees"],
    ],
  },
  {
    name: "Asset Management",
    val: "asset-management",
    subs: [["Manage Assets", "manage-assets"]],
  },
  {
    name: "Manage Organization Information",
    val: "manage-organization-information",
    subs: [["Manage Organization Information", "manage-organization-information"]],
  },
  {
    name: "Sync Connection",
    val: "sync-connection",
    subs: [
      ["Chats", "chats"],
      ["Calls", "calls"],
      ["Groups", "groups"],
      ["Status", "status"],
    ],
  },

  // ---------------- Employee dashboard: /user-dashboard/[org_id]/... ----------------
  {
    name: "Employee Self Service",
    val: "employee-self-service",
    subs: [
      ["Employee Home", "employee-home"],
      ["Attendance History", "attendance-history"],
      ["My Leaves", "employee-my-leaves"],
      ["Comp Off", "comp-off"],
      ["Apply Comp Off", "apply-comp-off"],
      ["Regularization", "regularization"],
      ["Apply Regularization", "apply-regularization"],
      ["My Tasks", "my-tasks"],
      ["My Team", "my-team"],
      ["My Asset Handover", "employee-asset-handover"],
      ["Exit Process", "exit-process"],
    ],
  },
];

async function main() {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME,
  });

  try {
    await conn.beginTransaction();

    const [[org]] = await conn.query(
      "SELECT id, owner_id FROM apt_organizations WHERE org_name = ?",
      [ORG_NAME],
    );
    if (!org) throw new Error(`Organization "${ORG_NAME}" not found`);

    const [[adminRole]] = await conn.query(
      "SELECT id FROM apt_roles WHERE role_name = 'admin' AND org_id = ?",
      [org.id],
    );
    if (!adminRole) throw new Error(`Admin role for "${ORG_NAME}" not found`);

    let featureCount = 0;
    let subCount = 0;

    for (const feature of FEATURE_CATALOG) {
      // 1. Catalog: feature
      await conn.query(
        `INSERT INTO apt_features (feature_name, feature_val) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE feature_name = VALUES(feature_name)`,
        [feature.name, feature.val],
      );
      const [[{ id: featureId }]] = await conn.query(
        "SELECT id FROM apt_features WHERE feature_val = ?",
        [feature.val],
      );
      featureCount++;

      // 2. Organization -> feature
      const [orgFeat] = await conn.query(
        "SELECT id FROM apt_org_feature_access WHERE org_id = ? AND feature_id = ?",
        [org.id, featureId],
      );
      if (!orgFeat.length) {
        await conn.query(
          "INSERT INTO apt_org_feature_access (org_id, feature_id) VALUES (?, ?)",
          [org.id, featureId],
        );
      }

      // 3. Admin role -> feature
      await conn.query(
        "INSERT IGNORE INTO apt_role_features (role_id, feature_id, org_id) VALUES (?, ?, ?)",
        [adminRole.id, featureId, org.id],
      );

      // 4. Admin (owner) -> feature
      await conn.query(
        `INSERT INTO org_employee_feature_access (employee_id, org_id, feature_id, access_permission)
         VALUES (?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE access_permission = 1, org_id = VALUES(org_id)`,
        [org.owner_id, org.id, featureId],
      );

      for (const [subName, subPath] of feature.subs) {
        // 5. Catalog: sub-feature (unique per parent + path)
        const [existingSub] = await conn.query(
          "SELECT id FROM apt_sub_features WHERE parent_feature_id = ? AND sub_feature_path = ?",
          [featureId, subPath],
        );
        let subId;
        if (existingSub.length) {
          subId = existingSub[0].id;
          await conn.query("UPDATE apt_sub_features SET sub_feature_name = ? WHERE id = ?", [
            subName,
            subId,
          ]);
        } else {
          const [res] = await conn.query(
            "INSERT INTO apt_sub_features (sub_feature_name, parent_feature_id, sub_feature_path) VALUES (?, ?, ?)",
            [subName, featureId, subPath],
          );
          subId = res.insertId;
        }
        subCount++;

        // 6. Organization -> sub-feature
        await conn.query(
          `INSERT IGNORE INTO apt_org_sub_features_access (org_id, sub_feature_id, parent_feature_id)
           VALUES (?, ?, ?)`,
          [org.id, subId, featureId],
        );

        // 7. Admin (owner) -> sub-feature with full CRUD
        await conn.query(
          `INSERT INTO org_employee_sub_features_access
             (employee_id, org_id, feature_id, sub_feature_id, access_permission, feature_access)
           VALUES (?, ?, ?, ?, 1, ?)
           ON DUPLICATE KEY UPDATE access_permission = 1, feature_access = VALUES(feature_access)`,
          [org.owner_id, org.id, featureId, subId, FULL_ACCESS],
        );
      }
    }

    // 8. Owner gets the management dashboard
    await conn.query(
      `INSERT INTO dashboard_management (employee_id, org_id, dashboard_type)
       VALUES (?, ?, 'management')
       ON DUPLICATE KEY UPDATE dashboard_type = 'management'`,
      [org.owner_id, org.id],
    );

    await conn.commit();
    console.log(
      `Seeded ${featureCount} features / ${subCount} sub-features and granted all to "${ORG_NAME}" (org ${org.id}) and its admin (user ${org.owner_id}).`,
    );
  } catch (err) {
    await conn.rollback();
    console.error("Feature seed failed:", err.message);
    process.exitCode = 1;
  } finally {
    await conn.end();
  }
}

main();
