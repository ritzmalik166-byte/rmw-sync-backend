/**
 * Every feature HR can switch on or off for a person (Feature Access page), in two categories:
 *
 *   employee     pages of the user dashboard. Everyone has them; HR can switch one off.
 *   management   pages of the management dashboard. Nobody has them until HR switches one on, and the dashboard comes with the first one.
 *
 * To add a feature: add one entry here and restart the server. The database rows are created on start (db/ensureAccessSchema.js) and
 * the page shows it. Its link goes in client/lib/userDashboardNav.ts (employee) or client/.../Layout/LeftSideBar.tsx (management).
 *
 *   grants   "feature_val/sub_feature_path" keys the switch turns on. The first one tells whether the feature is on; the others are
 *            the permissions the same page also needs. They must match employee_feature_checker(...) in server/routes.
 *   levels   what HR can choose from. Default: view, edit, full. A page where only one makes sense lists just that one.
 *   needs    features this page cannot work without; they are switched on with it.
 */
export const LEVELS = {
  view: ["read"],
  edit: ["create", "read", "update"],
  full: ["create", "read", "update", "delete"],
};
const ALL = ["view", "edit", "full"];

/** Goes with every management feature: without it the management dashboard cannot open. */
export const DASHBOARD_GRANT = "get-organization-info/home";

const management = [
  { group: "Employees", id: "all-employees", label: "All employees", description: "Employee directory, profiles and assets", grants: ["employee-management/manage-employee", "employee-management/employee-assets-management", "employee-management/previous-company-reference"] },
  { group: "Employees", id: "new-hires", label: "New hires", description: "Add people and finish their joining steps", grants: ["employee-management/employee-onboarding", "employee-management/leave-schedule"], needs: ["all-employees"] },
  { group: "Employees", id: "background-check", label: "Background check", description: "Previous companies and references", grants: ["employee-management/background-verification"] },
  { group: "Employees", id: "leave-requests", label: "Leave requests", description: "Review the leave people apply for", grants: ["employee-management/employee-leave-management"] },
  { group: "Employees", id: "teams", label: "Teams & departments", description: "Departments, managers, teams and exits", grants: ["employee-management/team-management", "employee-management/create-team", "employee-management/team-group", "employee-management/employee-offboarding"] },
  { group: "Employees", id: "roles", label: "Roles & designations", description: "Job roles and titles, and who has them", grants: ["employees-roles-management/manage-roles", "employees-roles-management/create-new-role"] },
  { group: "Tasks", id: "all-tasks", label: "All tasks", description: "Follow and review everyone's work", grants: ["task-management/manage-employees-tasks"] },
  { group: "Tasks", id: "assign-tasks", label: "Assign task", description: "Give work to employees", grants: ["task-management/assign-task-to-employees"], needs: ["all-tasks"], levels: ["full"] },
  { group: "Time & pay", id: "attendance", label: "Attendance", description: "Punches, lates and absences for everyone", grants: ["company-attendance-management/manage-attendances", "company-attendance-management/map-users-with-emp-code"] },
  { group: "Time & pay", id: "punch-locations", label: "Punch locations", description: "Places people may punch in from, and their phones and faces", grants: ["company-attendance-management/punch-locations"], sensitive: true },
  { group: "Time & pay", id: "leave-types", label: "Leave types", description: "Kinds of leave and who gets how many days", grants: ["company-leave-management/manage-leave-types", "company-leave-management/paid-leaves-management", "employee-management/manage-leave-types"] },
  { group: "Time & pay", id: "shifts", label: "Shifts", description: "Working days, hours and who works them", grants: ["company-shift-management/manage-shifts", "company-shift-management/create-new-shift", "company-shift-management/assign-employee", "company-shift-management/un-assign-employee"] },
  { group: "Time & pay", id: "holidays", label: "Holidays", description: "Company holiday calendar", grants: ["company-holiday-management/manage-holidays"] },
  { group: "Time & pay", id: "payroll", label: "Payroll", description: "Salaries and payslips of everyone", grants: ["payroll-management/manage-salary"], sensitive: true },
  { group: "Company", id: "asset-management", label: "Asset Management", description: "Assign, hand over and repair company assets", grants: ["asset-management/manage-assets"], levels: ["full"] },
  { group: "Company", id: "organization", label: "Organization profile", description: "Company profile and addresses", grants: ["manage-organization-information/manage-organization-information"] },
  { group: "Company", id: "office-ips", label: "Office IPs", description: "Networks people may punch in from", grants: ["company-ip-addresses-management/manage-ip-addresses", "company-ip-addresses-management/create-new-ip-address", "company-ip-addresses-management/assign-ip-address-to-employee", "company-ip-addresses-management/unassign-ip-address-from-employee"] },
  { group: "Company", id: "feature-access", label: "Feature Access", description: "Decide who can open which feature", grants: ["employees-features-management/manage-organization-features", "employees-features-management/assign-features-to-the-employee", "employees-features-management/get-employee-accessible-features", "employees-features-management/assign-features-role-wise"], levels: ["view", "edit"], sensitive: true },
  { group: "Company", id: "dashboards", label: "Dashboards", description: "See which dashboard each person opens", grants: ["dashboard-management/manage-assigned-dashboards", "dashboard-management/assign-dashboard-to-employee"], levels: ["view"] },
];

const SELF = "employee-self-service";
/** `name`: only for rows that did not exist before this page. */
const employee = [
  { group: "Attendance & leave", id: "my-attendance", label: "Attendance", description: "Own punches, hours and corrections", grants: [`${SELF}/attendance-history`, `${SELF}/regularization`, `${SELF}/apply-regularization`, `${SELF}/comp-off`, `${SELF}/apply-comp-off`] },
  { group: "Attendance & leave", id: "my-leaves", label: "My leaves", description: "Apply for leave and follow requests", grants: [`${SELF}/employee-my-leaves`] },
  { group: "Work", id: "my-tasks", label: "Tasks", description: "Work given to them", grants: [`${SELF}/my-tasks`] },
  { group: "Work", id: "my-team", label: "My team", description: "Team members and the team map", grants: [`${SELF}/my-team`] },
  { group: "Work", id: "my-assets", label: "Assets", description: "Own equipment, handovers and repairs", grants: [`${SELF}/employee-asset-handover`] },
  { group: "Work", id: "my-chat", label: "Chat", description: "Messages and groups", grants: [`${SELF}/my-chat`] },
  { group: "Pay & account", id: "my-salary", label: "My salary", description: "Own salary, PF and payslips", grants: [`${SELF}/my-salary`] },
  { group: "Pay & account", id: "my-exit", label: "Exit process", description: "Resign and hand over", grants: [`${SELF}/exit-process`] },
  { group: "Shift based (testing)", id: "my-shift-attendance", label: "Shift attendance", description: "Own attendance calculated by shift", grants: [`${SELF}/my-shift-attendance`] },
  { group: "Shift based (testing)", id: "my-shift-salary", label: "Shift salary", description: "Own salary calculated by shift", grants: [`${SELF}/my-shift-salary`] },
];

export const CATALOG = [
  ...employee.map((s) => ({ needs: [], ...s, category: "employee", levels: ["full"] })),
  ...management.map((s) => ({ levels: ALL, needs: [], ...s, category: "management" })),
];

/**
 * Old rows that open no page of their own, so the page does not offer them.
 * Anything else in the database that is not listed above (such as a feature the super admin created) is shown under "More features".
 */
export const NOT_OFFERED = new Set([
  DASHBOARD_GRANT, `${SELF}/employee-home`, "employee-management/asset-handover",
  "company-attendance-management/my-attendance-history", "company-leave-management/my-leaves",
  "sync-connection/chats", "sync-connection/calls", "sync-connection/groups", "sync-connection/status",
]);
