/**
 * Payroll API.
 *   /api/payroll/me/*      the signed-in employee's own salary and payslips
 *   /api/payroll/manage/*  HR, managers, admins and the owner: structures, monthly runs, settings, any payslip
 */
import { pool } from "../db/connect.js";
import {
  MONTH_NAMES, availableFrom, buildStructure, generateRun, getCurrentStructure, getOrComputePayslip, getRun, getSettings,
  getPayslipHistory, getPayslips, getStructureHistory, isMonthComplete, lastCompletedMonth, listEmployeesWithStructures, listOrgMonths, listPayslipMonths,
  listRunPayslips, parsePeriod, refreshDraftPayslips, saveStructure, setRunStatus, updateSettings,
} from "../services/payroll/payrollService.js";
import { previewStructure } from "../services/payroll/payrollCalculator.js";
import { SALARY_KEY_SECONDS, createSalaryKey } from "../middlewares/salary_lock.js";
import { confirmPassword } from "../services/profileUpdate.js";
import { renderPayslipPdf } from "../services/payroll/payslipPdf.js";
import { zipFiles } from "../utils/zip.js";

const db = () => pool.promise();

function fail(res, err, fallback) {
  const status = err?.status || 500;
  if (status >= 500) console.error(`[payroll] ${fallback}:`, err);
  return res.status(status).json({ success: false, message: status >= 500 ? fallback : err.message });
}

async function logActivity(orgId, actorId, type, overview) {
  try {
    const [[u]] = await db().query("SELECT user_name FROM apt_users WHERE id = ?", [actorId]);
    await db().query(
      "INSERT INTO management_activity_log (org_id, activity_type, activity_overview, performed_by, performed_by_name) VALUES (?, ?, ?, ?, ?)",
      [orgId, type, overview.slice(0, 1000), actorId, u?.user_name || `User #${actorId}`],
    );
  } catch (err) {
    console.error("[payroll] activity log:", err.message);
  }
}

async function requireMember(orgId, userId) {
  const [[row]] = await db().query(
    "SELECT u.id, u.user_name, u.user_image, m.emp_code FROM apt_org_members m JOIN apt_users u ON u.id = m.user_id WHERE m.org_id = ? AND m.user_id = ? LIMIT 1",
    [orgId, userId],
  );
  if (!row) {
    const e = new Error("Employee is not a member of this organization");
    e.status = 404;
    throw e;
  }
  return row;
}

function currentMonthInfo() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  return { year, month, label: `${MONTH_NAMES[month - 1]} ${year}`, payslip_available_from: availableFrom(year, month) };
}

/** Structure + fixed monthly breakup + payslip month list for one employee. */
async function salaryOverview(orgId, userId) {
  const settings = await getSettings(orgId);
  const structure = await getCurrentStructure(orgId, userId);
  const months = await listPayslipMonths(orgId, userId);
  const [stored] = months.length
    ? await db().query(
        `SELECT period_year, period_month, status, net_pay, gross_earned, payable_days, lop_days, sandwich_days
         FROM payroll_payslips WHERE org_id = ? AND user_id = ?`,
        [orgId, userId],
      )
    : [[]];
  const byKey = new Map(stored.map((r) => [`${r.period_year}-${r.period_month}`, r]));
  return {
    structure,
    breakup: structure ? previewStructure(structure, settings) : null,
    rates: {
      pf_employee_rate: settings.pf_employee_rate, pf_employer_rate: settings.pf_employer_rate, eps_rate: settings.eps_rate,
      pf_wage_ceiling: settings.pf_wage_ceiling, edli_rate: settings.edli_rate, pf_admin_rate: settings.pf_admin_rate,
      esi_employee_rate: settings.esi_employee_rate, esi_employer_rate: settings.esi_employer_rate, esi_wage_limit: settings.esi_wage_limit,
      pt_enabled: settings.pt_enabled, tds_enabled: settings.tds_enabled, pt_state: settings.pt_state, pt_monthly_amount: settings.pt_monthly_amount,
      pay_days_basis: settings.pay_days_basis, lates_per_deduction: settings.lates_per_deduction,
      late_deduction_days: settings.late_deduction_days, half_day_lop: settings.half_day_lop,
    },
    current_month: currentMonthInfo(),
    last_completed: lastCompletedMonth(),
    payslips: months.map(({ year, month }) => {
      const s = byKey.get(`${year}-${month}`);
      return {
        year, month, label: `${MONTH_NAMES[month - 1]} ${year}`,
        status: s ? s.status : "not_generated",
        net_pay: s ? Number(s.net_pay) : null,
        gross_earned: s ? Number(s.gross_earned) : null,
        payable_days: s ? Number(s.payable_days) : null,
        lop_days: s ? Number(s.lop_days) : null,
        sandwich_days: s ? Number(s.sandwich_days) : null,
      };
    }),
  };
}

const pdfName = (slip) => `Payslip_${slip.employee?.emp_code || slip.user_id}_${slip.period_year}-${String(slip.period_month).padStart(2, "0")}.pdf`;

async function sendPayslipPdf(res, slip) {
  const pdf = await renderPayslipPdf(slip);
  const name = pdfName(slip);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
  return res.send(pdf);
}

function requirePeriod(req) {
  const p = parsePeriod(req.query.year ? req.query : req.body);
  if (!p) {
    const e = new Error("year and month are required");
    e.status = 400;
    throw e;
  }
  return p;
}

// ------------------------------------------------------------------ employee (self)

/** Trade the login password for a short-lived key that opens the salary routes. */
export const unlockMySalary = async (req, res) => {
  try {
    const userId = Number(req.user.user_id);
    await confirmPassword(userId, req.body?.password);
    res.setHeader("Cache-Control", "no-store");
    return res.json({ success: true, data: { key: createSalaryKey(userId, req.org_id), seconds: SALARY_KEY_SECONDS } });
  } catch (err) {
    return fail(res, err, "Could not check your password");
  }
};

/** Every completed month's payslip, newest first, without the day-by-day log. */
export const getMySalaryHistory = async (req, res) => {
  try {
    return res.json({ success: true, data: await getPayslipHistory(req.org_id, Number(req.user.user_id)) });
  } catch (err) {
    return fail(res, err, "Could not load salary history");
  }
};

export const getMySalary = async (req, res) => {
  try {
    return res.json({ success: true, data: await salaryOverview(req.org_id, Number(req.user.user_id)) });
  } catch (err) {
    return fail(res, err, "Could not load salary");
  }
};

export const getMyPayslip = async (req, res) => {
  try {
    const { year, month } = requirePeriod(req);
    return res.json({ success: true, data: await getOrComputePayslip(req.org_id, Number(req.user.user_id), year, month) });
  } catch (err) {
    return fail(res, err, "Could not load payslip");
  }
};

export const downloadMyPayslip = async (req, res) => {
  try {
    const { year, month } = requirePeriod(req);
    return await sendPayslipPdf(res, await getOrComputePayslip(req.org_id, Number(req.user.user_id), year, month));
  } catch (err) {
    return fail(res, err, "Could not create payslip PDF");
  }
};

// ------------------------------------------------------------------ management

/** Owner, admin and HR can change salaries; anyone else needs the "update" permission on the feature. */
const canEdit = (req) => !req.feature_access || req.feature_access.granted_permissions.includes("update");

export const listEmployees = async (req, res) => {
  try {
    const [employees, months] = await Promise.all([listEmployeesWithStructures(req.org_id), listOrgMonths(req.org_id)]);
    // the totals are about active people; the page lists the inactive ones on their own tab
    const active = employees.filter((e) => e.working), withStructure = active.filter((e) => e.structure);
    const sum = (k) => withStructure.reduce((a, e) => a + (e.summary?.[k] || 0), 0);
    return res.json({
      success: true,
      data: {
        employees,
        totals: {
          employees: active.length,
          with_structure: withStructure.length,
          monthly_gross: withStructure.reduce((a, e) => a + e.structure.monthly_gross, 0),
          net_take_home: sum("net_take_home"),
          employee_pf: sum("employee_pf"),
          employer_pf: sum("employer_pf"),
          monthly_ctc: sum("monthly_ctc"),
        },
        current_month: currentMonthInfo(),
        last_completed: lastCompletedMonth(),
        months,
        can_edit: canEdit(req),
      },
    });
  } catch (err) {
    return fail(res, err, "Could not load employees");
  }
};

export const getEmployeeSalary = async (req, res) => {
  try {
    const userId = Number(req.query.user_id);
    const member = await requireMember(req.org_id, userId);
    const [overview, history] = await Promise.all([salaryOverview(req.org_id, userId), getStructureHistory(req.org_id, userId)]);
    return res.json({ success: true, data: { employee: { user_id: member.id, user_name: member.user_name, user_image: member.user_image, emp_code: member.emp_code }, ...overview, history, can_edit: canEdit(req) } });
  } catch (err) {
    return fail(res, err, "Could not load employee salary");
  }
};

/** Every completed month's payslip of one employee, newest first. */
export const getEmployeeHistory = async (req, res) => {
  try {
    const userId = Number(req.query.user_id);
    await requireMember(req.org_id, userId);
    return res.json({ success: true, data: await getPayslipHistory(req.org_id, userId) });
  } catch (err) {
    return fail(res, err, "Could not load salary history");
  }
};

export const previewSalaryStructure = async (req, res) => {
  try {
    const settings = await getSettings(req.org_id);
    const { structure, preview } = buildStructure(req.body || {}, settings);
    return res.json({ success: true, data: { structure, breakup: preview } });
  } catch (err) {
    return fail(res, err, "Could not preview structure");
  }
};

export const saveSalaryStructure = async (req, res) => {
  try {
    const userId = Number(req.body?.user_id);
    const member = await requireMember(req.org_id, userId);
    const actor = Number(req.user.user_id);
    const result = await saveStructure(req.org_id, userId, req.body, actor);
    await logActivity(req.org_id, actor, "SAVE_SALARY_STRUCTURE",
      `Salary structure for ${member.user_name} from ${result.structure.effective_from}: gross ${result.structure.monthly_gross}, basic ${result.structure.basic}, PF ${result.preview.deductions.employee_pf}, net ${result.preview.net_take_home}`);
    await refreshDraftPayslips(req.org_id, userId, result.structure.effective_from)
      .catch((err) => console.error("[payroll] refresh after salary change:", err.message)); // the salary is saved; slips recalculate when opened
    return res.json({ success: true, message: "Salary structure saved", data: result });
  } catch (err) {
    return fail(res, err, "Could not save salary structure");
  }
};

export const deleteSalaryStructure = async (req, res) => {
  try {
    const id = Number(req.query.id ?? req.body?.id);
    const [[row]] = await db().query("SELECT id, user_id, DATE_FORMAT(effective_from, '%Y-%m-%d') eff FROM payroll_salary_structures WHERE id = ? AND org_id = ?", [id, req.org_id]);
    if (!row) return res.status(404).json({ success: false, message: "Structure not found" });
    const [[used]] = await db().query("SELECT COUNT(*) n FROM payroll_payslips WHERE structure_id = ? AND status = 'finalized'", [id]);
    if (Number(used.n)) return res.status(409).json({ success: false, message: "This structure is used by finalized payslips and cannot be deleted." });
    await db().query("UPDATE payroll_payslips SET structure_id = NULL WHERE structure_id = ?", [id]);
    await db().query("DELETE FROM payroll_salary_structures WHERE id = ?", [id]);
    await logActivity(req.org_id, Number(req.user.user_id), "DELETE_SALARY_STRUCTURE", `Deleted salary revision ${row.eff} of user #${row.user_id}`);
    await refreshDraftPayslips(req.org_id, row.user_id, row.eff).catch((err) => console.error("[payroll] refresh after salary change:", err.message));
    return res.json({ success: true, message: "Revision deleted" });
  } catch (err) {
    return fail(res, err, "Could not delete structure");
  }
};

export const getRunSummary = async (req, res) => {
  try {
    const { year, month } = requirePeriod(req);
    const complete = isMonthComplete(year, month);
    const [run, payslips] = complete ? await Promise.all([getRun(req.org_id, year, month), listRunPayslips(req.org_id, year, month)]) : [null, []];
    const [[{ n: eligible }]] = await db().query(
      `SELECT COUNT(DISTINCT m.user_id) n FROM apt_org_members m
       JOIN payroll_salary_structures s ON s.user_id = m.user_id AND s.org_id = m.org_id AND s.effective_from <= LAST_DAY(?)
       WHERE m.org_id = ? AND m.is_active = 1`,
      [`${year}-${String(month).padStart(2, "0")}-01`, req.org_id],
    );
    return res.json({
      success: true,
      data: {
        year, month, label: `${MONTH_NAMES[month - 1]} ${year}`, complete, available_from: availableFrom(year, month),
        eligible_employees: Number(eligible) || 0, run, payslips, last_completed: lastCompletedMonth(),
      },
    });
  } catch (err) {
    return fail(res, err, "Could not load payroll run");
  }
};

export const runPayroll = async (req, res) => {
  try {
    const { year, month } = requirePeriod(req);
    const actor = Number(req.user.user_id);
    const result = await generateRun(req.org_id, year, month, actor);
    await logActivity(req.org_id, actor, "RUN_PAYROLL", `Ran payroll for ${MONTH_NAMES[month - 1]} ${year}: ${result.generated} payslips, net ${result.run.total_net}`);
    return res.json({ success: true, message: `Payroll calculated for ${result.generated} employees`, data: result });
  } catch (err) {
    return fail(res, err, "Could not run payroll");
  }
};

export const finalizePayroll = async (req, res) => {
  try {
    const { year, month } = requirePeriod(req);
    const reopen = req.body?.action === "reopen";
    const actor = Number(req.user.user_id);
    const run = await setRunStatus(req.org_id, year, month, reopen ? "draft" : "finalized", actor);
    await logActivity(req.org_id, actor, reopen ? "REOPEN_PAYROLL" : "FINALIZE_PAYROLL", `${reopen ? "Reopened" : "Finalized"} payroll for ${MONTH_NAMES[month - 1]} ${year}`);
    return res.json({ success: true, message: reopen ? "Payroll reopened" : "Payroll finalized", data: run });
  } catch (err) {
    return fail(res, err, "Could not update payroll status");
  }
};

export const getEmployeePayslip = async (req, res) => {
  try {
    const { year, month } = requirePeriod(req);
    const userId = Number(req.query.user_id);
    await requireMember(req.org_id, userId);
    return res.json({ success: true, data: await getOrComputePayslip(req.org_id, userId, year, month) });
  } catch (err) {
    return fail(res, err, "Could not load payslip");
  }
};

export const downloadEmployeePayslip = async (req, res) => {
  try {
    const { year, month } = requirePeriod(req);
    const userId = Number(req.query.user_id);
    await requireMember(req.org_id, userId);
    return await sendPayslipPdf(res, await getOrComputePayslip(req.org_id, userId, year, month));
  } catch (err) {
    return fail(res, err, "Could not create payslip PDF");
  }
};

const MAX_BULK = 600;

/** Payslips for the people and months in the request body. */
async function bulkPayslips(req) {
  const bad = (message) => Object.assign(new Error(message), { status: 400 });
  const list = (v) => (Array.isArray(v) ? v : []);
  const userIds = [...new Set(list(req.body?.user_ids).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
  const months = list(req.body?.months).map(parsePeriod);
  if (!userIds.length || !months.length || months.includes(null)) throw bad("Choose at least one employee and one month");
  if (userIds.length * months.length > MAX_BULK) throw bad(`Choose up to ${MAX_BULK} payslips at a time`);
  const [members] = await db().query("SELECT DISTINCT user_id FROM apt_org_members WHERE org_id = ? AND user_id IN (?)", [req.org_id, userIds]);
  const known = new Set(members.map((m) => m.user_id));
  const slips = await getPayslips(req.org_id, userIds.filter((id) => known.has(id)), months);
  if (!slips.length) throw Object.assign(new Error("There are no payslips for this choice. Set a salary first."), { status: 404 });
  return slips;
}

export const listBulkPayslips = async (req, res) => {
  try {
    const slips = await bulkPayslips(req);
    for (const s of slips) if (s.attendance) delete s.attendance.days;
    return res.json({ success: true, data: slips });
  } catch (err) {
    return fail(res, err, "Could not load payslips");
  }
};

/** One PDF per payslip, together in a ZIP file. */
export const downloadBulkPayslips = async (req, res) => {
  try {
    const slips = await bulkPayslips(req);
    const files = [];
    for (const slip of slips) {
      const person = String(slip.employee?.name ?? "").replace(/[^\p{L}\p{M}\p{N} .-]/gu, "").trim().replace(/ +/g, "_");
      // the user id keeps two people with the same code and name apart
      let name = pdfName(slip).replace(".pdf", person ? `_${person}.pdf` : ".pdf");
      if (files.some((f) => f.name === name)) name = name.replace(".pdf", `_${slip.user_id}.pdf`);
      files.push({ name, data: await renderPayslipPdf(slip) });
    }
    const label = (s) => `${s.period_year}-${String(s.period_month).padStart(2, "0")}`;
    const spans = slips.map(label).sort();
    const one = new Set(slips.map((s) => s.user_id)).size === 1 ? `_${String(slips[0].employee?.emp_code || slips[0].user_id).replace(/[^A-Za-z0-9-]/g, "")}` : "";
    const span = spans[0] === spans.at(-1) ? spans[0] : `${spans[0]}_to_${spans.at(-1)}`;
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="Payslips${one}_${span}.zip"`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    return res.send(zipFiles(files));
  } catch (err) {
    return fail(res, err, "Could not create the payslip PDFs");
  }
};

export const getPayrollSettings = async (req, res) => {
  try {
    return res.json({ success: true, data: await getSettings(req.org_id) });
  } catch (err) {
    return fail(res, err, "Could not load payroll settings");
  }
};

export const savePayrollSettings = async (req, res) => {
  try {
    const actor = Number(req.user.user_id);
    const settings = await updateSettings(req.org_id, req.body || {}, actor);
    await logActivity(req.org_id, actor, "UPDATE_PAYROLL_SETTINGS", `Updated payroll settings: ${Object.keys(req.body || {}).filter((k) => k !== "org_id").join(", ")}`);
    return res.json({ success: true, message: "Payroll settings saved", data: settings });
  } catch (err) {
    return fail(res, err, "Could not save payroll settings");
  }
};
