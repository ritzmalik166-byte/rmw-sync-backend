/**
 * Everything the portal knows about the chosen employees, except attendance, for the information export (All employees page).
 * Salary is only read for people who may see payroll; the others get the rest, with `salary` null.
 */
import { pool } from "../../db/connect.js";
import { httpError } from "../payroll/payrollService.js";
import { PERSON_COLUMNS } from "./people.js";

export const MAX_EXPORT = 600;
/** The biometric machine stores 1900-01-01 for people without a joining date. */
const JOINED_AFTER = "2019-01-01";
const day = (column) => `DATE_FORMAT(${column}, '%Y-%m-%d')`;
const numbers = (row, keys) => ({ ...row, ...Object.fromEntries(keys.map((k) => [k, Number(row[k]) || 0])) });

/** The same people as middlewares/payroll_manager_access.js: owner, admin, HR, or anyone given the Payroll feature. */
export async function maySeeSalaries(orgId, userId) {
  const [rows] = await pool.promise().query(
    `SELECT 1 FROM apt_organizations WHERE id = ? AND owner_id = ?
     UNION ALL
     SELECT 1 FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
      WHERE ur.org_id = ? AND ur.user_id = ? AND LOWER(r.role_name) IN ('admin', 'hr')
     UNION ALL
     SELECT 1 FROM org_employee_feature_access ef
       JOIN apt_features f ON f.id = ef.feature_id AND f.feature_val = 'payroll-management'
       JOIN org_employee_sub_features_access es ON es.employee_id = ef.employee_id AND es.org_id = ef.org_id AND es.feature_id = ef.feature_id
       JOIN apt_sub_features sf ON sf.id = es.sub_feature_id AND sf.sub_feature_path = 'manage-salary'
      WHERE ef.org_id = ? AND ef.employee_id = ? AND ef.access_permission = 1 AND es.access_permission = 1
        AND CONCAT('-', es.feature_access, '-') LIKE '%-read-%'
     LIMIT 1`, [orgId, userId, orgId, userId, orgId, userId]);
  return rows.length > 0;
}

export function parseIds(value) {
  const ids = [...new Set((Array.isArray(value) ? value : []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) throw httpError(400, "Choose at least one employee");
  if (ids.length > MAX_EXPORT) throw httpError(400, `Choose up to ${MAX_EXPORT} employees at a time`);
  return ids;
}

export async function loadEmployeeInformation(orgId, userIds, { withSalary }) {
  const conn = pool.promise();
  const many = async (sql, params = [orgId, userIds]) => {
    const [rows] = await conn.query(sql, params);
    const byUser = new Map();
    for (const { owner, ...row } of rows) byUser.set(owner, [...(byUser.get(owner) ?? []), row]);
    return (id) => byUser.get(id) ?? [];
  };

  const [people] = await conn.query(
    `SELECT ${PERSON_COLUMNS}, u.user_phone, om.emp_code, om.is_active, ${day("om.created_at")} AS added_on
       FROM apt_org_members om JOIN apt_users u ON u.id = om.user_id JOIN apt_organizations o ON o.id = om.org_id
      WHERE om.org_id = ? AND om.user_id IN (?) ORDER BY u.user_name, u.id`, [orgId, userIds]);
  if (!people.length) throw httpError(404, "These employees are not in your organization");

  const [machine, teams, managers, addresses, emergency, bank, companies, documents, references, assets, exits, structures, payslips] = await Promise.all([
    many(`SELECT portal_user_id AS owner, device_code, gender, blood_group, employment_type, location, status, contact_no,
                 IF(date_of_joining > '${JOINED_AFTER}', ${day("date_of_joining")}, NULL) AS joined_on,
                 IF(date_of_relieving > '${JOINED_AFTER}' AND YEAR(date_of_relieving) < 2100, ${day("date_of_relieving")}, NULL) AS relieved_on
            FROM essl_employees WHERE portal_user_id IN (?) ORDER BY essl_employee_id DESC`, [userIds]),
    many(`SELECT tm.user_id AS owner, t.team_name FROM team_members tm JOIN org_teams t ON t.id = tm.team_id AND t.org_id = tm.org_id
           WHERE tm.org_id = ? AND tm.user_id IN (?) AND tm.leave_date IS NULL AND t.archived_at IS NULL ORDER BY t.team_name`),
    many(`SELECT DISTINCT l.user_id AS owner, u.user_name FROM org_reporting_lines l JOIN apt_users u ON u.id = l.manager_id
           WHERE l.org_id = ? AND l.user_id IN (?) AND l.is_reporting = 1 ORDER BY u.user_name`),
    many(`SELECT user_id AS owner, address_type, house_number, street, is_from_village, village_name, city, district, state, country, zip_code
            FROM user_address WHERE (org_id = ? OR org_id IS NULL) AND user_id IN (?) ORDER BY address_type, id DESC`),
    many("SELECT user_id AS owner, emergency_contact_name, emergency_number, relation_blood_line FROM user_external_info WHERE org_id = ? AND user_id IN (?)"),
    many("SELECT user_id AS owner, account_holder_name, account_number, bank_name, bank_branch, ifsc_code, uan_number FROM employees_bank_info WHERE org_id = ? AND user_id IN (?)"),
    many(`SELECT employee_id AS owner, previous_company_name, company_email, employee_code, designation, ${day("employment_start_date")} AS started_on,
                 ${day("employment_end_date")} AS ended_on, person_name, person_role, person_contact_number1, person_contact_number2, person_contact_email,
                 verification_status, verification_notes, verification_by_name, ${day("verified_at")} AS verified_on
            FROM previous_company_references WHERE org_id = ? AND employee_id IN (?) ORDER BY employment_start_date DESC, id DESC`),
    many(`SELECT user_id AS owner, document_name, document_type, doc_url, ${day("created_at")} AS uploaded_on FROM user_docs WHERE org_id = ? AND user_id IN (?) ORDER BY id`),
    many(`SELECT er.employee_id AS owner, COALESCE(NULLIF(er.referred_by_name, ''), u.user_name) AS referred_by
            FROM employee_references er LEFT JOIN apt_users u ON u.id = er.referred_by_id WHERE er.org_id = ? AND er.employee_id IN (?)`),
    many(`SELECT employee_id AS owner, asset_name, asset_type, serial_number, asset_condition, asset_status, ${day("COALESCE(handover_date_time, created_at)")} AS given_on,
                 ${day("returned_at")} AS returned_on FROM employee_assets WHERE org_id = ? AND employee_id IN (?) ORDER BY id`),
    many(`SELECT employee_id AS owner, action_type, action_reason, application_status, ${day("last_working_day")} AS last_working_day, ${day("exit_date")} AS exit_date
            FROM employee_exit_process WHERE org_id = ? AND employee_id IN (?) ORDER BY id DESC`),
    withSalary ? many(`SELECT user_id AS owner, ${day("effective_from")} AS effective_from, monthly_gross, basic, hra, conveyance, medical, special_allowance, monthly_ctc, remarks
            FROM payroll_salary_structures WHERE org_id = ? AND user_id IN (?) ORDER BY effective_from DESC, id DESC`) : null,
    withSalary ? many(`SELECT user_id AS owner, period_year, period_month, status, fixed_gross, gross_earned, employee_pf, esi_employee, professional_tax, tds, total_deductions, net_pay, ctc_month
            FROM payroll_payslips WHERE org_id = ? AND user_id IN (?) ORDER BY period_year DESC, period_month DESC`) : null,
  ]);

  return people.map((p) => {
    const id = p.user_id, m = machine(id)[0] ?? {};
    return {
      user_id: id, name: p.user_name, email: p.user_email, phone: p.user_phone, photo: p.user_image,
      emp_code: p.emp_code || m.device_code || null, role: p.role_name, designation: p.designation, department: p.department_name,
      teams: teams(id).map((t) => t.team_name), managers: managers(id).map((x) => x.user_name),
      can_sign_in: Boolean(p.is_active), added_on: p.added_on,
      gender: m.gender ?? null, blood_group: m.blood_group ?? null, employment_type: m.employment_type ?? null, location: m.location ?? null,
      machine_phone: m.contact_no ?? null, joined_on: m.joined_on ?? null, relieved_on: m.relieved_on ?? null,
      referred_by: references(id)[0]?.referred_by ?? null,
      addresses: addresses(id), emergency: emergency(id)[0] ?? null, bank: bank(id)[0] ?? null,
      previous_companies: companies(id), documents: documents(id), assets: assets(id), exits: exits(id),
      salary: withSalary ? {
        changes: structures(id).map((s) => numbers(s, ["monthly_gross", "basic", "hra", "conveyance", "medical", "special_allowance", "monthly_ctc"])),
        months: payslips(id).map((s) => numbers(s, ["fixed_gross", "gross_earned", "employee_pf", "esi_employee", "professional_tax", "tds", "total_deductions", "net_pay", "ctc_month"])),
      } : null,
    };
  });
}

/** Salaries and bank details leave the portal here, so who took them is written down. */
export async function logExport(orgId, actorId, people) {
  const conn = pool.promise();
  const [[actor]] = await conn.query("SELECT user_name FROM apt_users WHERE id = ?", [actorId]);
  const names = people.slice(0, 20).map((p) => `${p.name} (${p.user_id})`).join(", ");
  await conn.query(
    "INSERT INTO management_activity_log (org_id, activity_type, activity_overview, performed_by, performed_by_name) VALUES (?, 'EXPORT_EMPLOYEE_INFORMATION', ?, ?, ?)",
    [orgId, `${people.length} exported${people[0].salary ? " with salary" : ""}: ${names}${people.length > 20 ? ` and ${people.length - 20} more` : ""}`, actorId, actor?.user_name ?? null]);
}
