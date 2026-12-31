/**
 * Excel files of employee information (services/org/employeeExport.js loads it): one sheet per person, in one workbook or in a workbook each.
 * The website and the mobile app both download the files made here.
 */
import { MONTH_NAMES } from "../payroll/payrollService.js";
import { zipFiles } from "../../utils/zip.js";

export const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const COLUMNS = 13;
const EMPTY = "Not added";
// the same look as the website's salary files (client/lib/salaryExcel.ts)
const MONEY = '"₹"#,##0.00';
const INK = "FF0B0B4F";
const fill = (argb) => ({ type: "pattern", pattern: "solid", fgColor: { argb } });

function title(ws, text, about) {
  ws.addRow([text]);
  ws.addRow([about]);
  ws.mergeCells(1, 1, 1, COLUMNS);
  ws.mergeCells(2, 1, 2, COLUMNS);
  ws.getRow(1).height = 28;
  ws.getCell(1, 1).font = { bold: true, size: 16, color: { argb: "FFFFFFFF" } };
  ws.getCell(1, 1).fill = fill("FF5A34CB");
  ws.getCell(1, 1).alignment = { vertical: "middle", indent: 1 };
  ws.getCell(2, 1).font = { color: { argb: "FF4A4D78" } };
}

const words = (v) => (v ? v.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) : null);
const day = (v) => ({ day: v });
const money = (v) => ({ money: v });
const monthName = (year, month) => `${MONTH_NAMES[month - 1]} ${year}`;

function put(cell, value, empty = "") {
  cell.alignment = { vertical: "top", horizontal: "left", wrapText: true };
  if (value != null && typeof value === "object") {
    if ("money" in value) {
      cell.value = value.money;
      cell.numFmt = MONEY;
      cell.alignment = { vertical: "top", horizontal: "right" };
    } else if ("day" in value) {
      cell.value = value.day ? new Date(`${value.day}T00:00:00Z`) : empty;
      cell.numFmt = "dd-mmm-yyyy";
    } else if (/^https?:\/\//i.test(value.link)) {
      cell.value = { text: value.link, hyperlink: value.link };
      cell.font = { color: { argb: "FF1D4ED8" }, underline: true };
      cell.alignment = { vertical: "top", horizontal: "left" };
    } else cell.value = value.link || empty;
    return;
  }
  cell.value = value == null || value === "" ? empty : value;
}

function heading(ws, text) {
  ws.addRow([]);
  const row = ws.addRow([text]);
  ws.mergeCells(row.number, 1, row.number, COLUMNS);
  row.height = 20;
  row.getCell(1).font = { bold: true, size: 12, color: { argb: INK } };
  row.getCell(1).fill = fill("FFECE5FF");
  row.getCell(1).alignment = { vertical: "middle", indent: 1 };
}

const note = (ws, text) => { ws.addRow([text]).getCell(1).font = { italic: true, color: { argb: "FF4A4D78" } }; };

/** Label and value, two pairs in a row. */
function facts(ws, name, items) {
  heading(ws, name);
  for (let i = 0; i < items.length; i += 2) {
    const row = ws.addRow([]);
    items.slice(i, i + 2).forEach(([label, value], n) => {
      const c = n * 2 + 1;
      put(row.getCell(c), label);
      row.getCell(c).font = { color: { argb: "FF4A4D78" } };
      row.getCell(c + 1).font = { bold: true, color: { argb: INK } };
      put(row.getCell(c + 1), value, EMPTY);
    });
  }
}

function list(ws, name, columns, rows, none) {
  heading(ws, name);
  if (!rows.length) return note(ws, none);
  const top = ws.addRow(columns);
  top.eachCell((c) => {
    c.font = { bold: true, color: { argb: INK } };
    c.border = { bottom: { style: "thin", color: { argb: "FFB9A9EE" } } };
    c.alignment = { wrapText: true, vertical: "middle" };
  });
  for (const values of rows) {
    const row = ws.addRow([]);
    values.forEach((v, i) => put(row.getCell(i + 1), v));
  }
}

function addEmployeeSheet(wb, e, name) {
  const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 2 }], pageSetup: { paperSize: 9, orientation: "landscape", fitToPage: true, fitToHeight: 0 } });
  ws.columns = Array.from({ length: COLUMNS }, (_, i) => ({ width: i < 4 ? 27 : 18 }));
  const today = new Date().toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });
  title(ws, e.name, [e.emp_code, e.designation, e.department, `Exported on ${today}`].filter(Boolean).join("  |  "));

  facts(ws, "Personal information", [
    ["Full name", e.name], ["Employee code", e.emp_code], ["Email", e.email], ["Phone", e.phone],
    ["Gender", e.gender], ["Blood group", e.blood_group], ...(e.machine_phone ? [["Other phone", e.machine_phone]] : []),
    ["Photo", e.photo ? { link: e.photo } : null],
  ]);
  facts(ws, "Employment", [
    ["Department", e.department], ["Designation", e.designation], ["Role in the portal", words(e.role)], ["Team", e.teams.join(", ")],
    ["Reports to", e.managers.join(", ")], ["Employment type", e.employment_type], ["Date of joining", day(e.joined_on)], ["Added to the portal", day(e.added_on)],
    ["Work location", e.location], ["Referred by", e.referred_by], ["Can sign in", e.can_sign_in ? "Yes" : "No, switched off"],
    ...(e.relieved_on ? [["Date of leaving", day(e.relieved_on)]] : []),
  ]);
  list(ws, "Address", ["Type", "House number", "Street", "Village", "City", "District", "State", "Country", "PIN code"],
    e.addresses.map((a) => [words(a.address_type), a.house_number, a.street, a.village_name, a.city, a.district, a.state, a.country, a.zip_code]), "No address added");
  facts(ws, "Emergency contact", [["Name", e.emergency?.emergency_contact_name], ["Phone", e.emergency?.emergency_number], ["Relation", words(e.emergency?.relation_blood_line)]]);
  facts(ws, "Bank and PF", [
    ["Account holder", e.bank?.account_holder_name], ["Account number", e.bank?.account_number], ["Bank", e.bank?.bank_name],
    ["Branch", e.bank?.bank_branch], ["IFSC code", e.bank?.ifsc_code], ["UAN", e.bank?.uan_number],
  ]);
  list(ws, "Previous companies",
    ["Company", "Designation", "Company email", "Contact person", "Contact's role", "Phone", "Second phone", "Contact's email", "Employee code", "From", "To", "Verification", "Verification notes"],
    e.previous_companies.map((c) => [
      c.previous_company_name, c.designation, c.company_email, c.person_name, c.person_role === "hr" ? "HR" : words(c.person_role), c.person_contact_number1, c.person_contact_number2, c.person_contact_email,
      c.employee_code, day(c.started_on), day(c.ended_on), [words(c.verification_status), c.verification_by_name && `by ${c.verification_by_name}`].filter(Boolean).join(" "), c.verification_notes,
    ]), "No previous company added");
  list(ws, "Documents", ["Document", "Type", "Uploaded on", "Link"], e.documents.map((d) => [d.document_name, words(d.document_type), day(d.uploaded_on), { link: d.doc_url }]), "No documents uploaded");

  if (e.salary) {
    const { changes, months } = e.salary;
    list(ws, "Salary history", ["Applies from", "Monthly salary", "Change", "Note", "Basic", "House rent allowance", "Conveyance", "Medical", "Special allowance", "Monthly CTC"],
      changes.map((s, i) => [
        day(s.effective_from), money(s.monthly_gross), changes[i + 1] ? money(s.monthly_gross - changes[i + 1].monthly_gross) : "First salary", s.remarks,
        money(s.basic), money(s.hra), money(s.conveyance), money(s.medical), money(s.special_allowance), money(s.monthly_ctc),
      ]), "No salary set");
    list(ws, "Salary paid by month", ["Month", "Fixed salary", "Earned salary", "Take-home", "PF (employee share)", "ESI", "Professional tax", "Income tax (TDS)", "Total deductions", "CTC for the month", "Status"],
      months.map((m) => [
        monthName(m.period_year, m.period_month), money(m.fixed_gross), money(m.gross_earned), money(m.net_pay), money(m.employee_pf), money(m.esi_employee),
        money(m.professional_tax), money(m.tds), money(m.total_deductions), money(m.ctc_month), m.status === "finalized" ? "Final" : "Provisional",
      ]), "No month calculated yet");
  }
  list(ws, "Company assets", ["Item", "Type", "Serial number", "Condition", "Status", "Given on", "Returned on"],
    e.assets.map((a) => [a.asset_name, words(a.asset_type), a.serial_number, words(a.asset_condition), words(a.asset_status), day(a.given_on), day(a.returned_on)]), "No assets given");
  if (e.exits.length) {
    list(ws, "Leaving the company", ["Kind", "Status", "Last working day", "Exit date", "Reason"],
      e.exits.map((x) => [words(x.action_type), words(x.application_status), day(x.last_working_day), day(x.exit_date), x.action_reason]), "");
  }
}

/** Excel sheet names: up to 31 characters, unique, without []:*?/\. Adds the name to `used`. */
function sheetName(e, used) {
  const base = `${e.emp_code ?? e.user_id} ${e.name}`.replace(/[[\]:*?/\\']/g, " ").replace(/\s+/g, " ").trim();
  let name = base.slice(0, 31).trim();
  if (used.has(name.toLowerCase())) name = `${base.slice(0, 20).trim()} ${e.user_id}`;
  used.add(name.toLowerCase());
  return name;
}

async function workbook(people) {
  // loaded on first use, so the server starts without it
  const { default: ExcelJS } = await import("exceljs");
  const wb = new ExcelJS.Workbook();
  const used = new Set();
  for (const e of people) addEmployeeSheet(wb, e, sheetName(e, used));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * "single": one Excel file with a tab for each person. "separate": an Excel file for each person, together in a ZIP.
 * One person is always a plain Excel file.
 */
export async function makeInformationFile(people, mode) {
  const d = new Date(), stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const used = new Set();
  const fileName = (e) => sheetName(e, used).replace(/[<>|"\u0000-\u001f]/g, "").replace(/\s+/g, "_");
  if (people.length === 1 || mode === "single") {
    // only plain letters: this name goes in a header
    const name = people.length === 1 ? `Employee_${fileName(people[0]).replace(/[^\w.-]/g, "")}_${stamp}.xlsx` : `Employee_information_${stamp}.xlsx`;
    return { name, type: XLSX, data: await workbook(people) };
  }
  const files = [];
  for (const e of people) files.push({ name: `${fileName(e)}.xlsx`, data: await workbook([e]) });
  return { name: `Employee_information_${stamp}.zip`, type: "application/zip", data: zipFiles(files) };
}
