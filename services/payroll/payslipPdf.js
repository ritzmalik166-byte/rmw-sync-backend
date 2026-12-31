import fs from "fs";
import PDFDocument from "pdfkit";
import { amountInWords } from "./payrollCalculator.js";
import { logoFor } from "./payslipLogo.js";

// Inter, the portal's own typeface. It ships with the server, so every machine prints the same payslip.
const font = (file) => fs.readFileSync(new URL(`../../assets/fonts/${file}`, import.meta.url));
const FONTS = { R: font("Inter_400Regular.ttf"), M: font("Inter_500Medium.ttf"), S: font("Inter_600SemiBold.ttf"), B: font("Inter_700Bold.ttf") };

const C = { ink: "#111111", muted: "#444444", line: "#8a8a8a", head: "#f0f0f0" };
const L = 36;
const PAD = 7;

const money = (v) => `₹${Number(v || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const days = (v) => (Number.isInteger(Number(v)) ? String(Number(v)) : Number(v).toFixed(2).replace(/0$/, ""));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2024-03-12 10:00:00" -> "12 Mar 2024" */
const date = (v) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v || "");
  return m ? `${Number(m[3])} ${MONTHS[m[2] - 1]} ${m[1]}` : v || "";
};

/**
 * Render a payslip (as returned by payrollService) to a PDF buffer.
 * A plain black and white office form in English: letterhead, ruled tables, numbered notes.
 * It is a company document, so it never carries the State Emblem or a government name.
 */
export function renderPayslipPdf(slip) {
  return new Promise((resolve, reject) => {
    const e = slip.employee || {};
    const org = e.organization || {};
    const doc = new PDFDocument({ size: "A4", margin: 0, info: { Title: `Payslip ${slip.period_label}`, Author: org.name || "Payroll" } });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    for (const [name, data] of Object.entries(FONTS)) doc.registerFont(name, data);

    const W = doc.page.width - L * 2;
    const R = L + W;

    /** One line of text, cut with an ellipsis when it is wider than `w`. Digits of amounts line up in columns. */
    const put = (value, x, y, w, { f = "R", size = 8.5, color = C.ink, align = "left", track = 0 } = {}) => {
      doc.font(f).fontSize(size).fillColor(color)
        .text(String(value), x, y, { width: w, height: size, ellipsis: true, align, characterSpacing: track, features: String(value).startsWith("₹") ? ["tnum"] : [] });
    };
    const line = (x1, y1, x2, y2) => doc.lineWidth(0.6).moveTo(x1, y1).lineTo(x2, y2).stroke(C.line);
    const box = (x, y, w, h, fill) => {
      if (fill) doc.rect(x, y, w, h).fill(fill);
      doc.lineWidth(0.6).rect(x, y, w, h).stroke(C.line);
    };
    const section = (title, note) => {
      box(L, y, W, 18, C.head);
      put(title, L + PAD, y + 4.6, W / 2, { f: "S", size: 9 });
      if (note) put(note, R - 250, y + 5.2, 250 - PAD, { size: 7.5, color: C.muted, align: "right" });
      y += 18;
    };

    // Page border
    const H = doc.page.height;
    doc.lineWidth(0.8).rect(22, 22, doc.page.width - 44, H - 44).stroke(C.ink);

    // Letterhead: logo, company in the middle, slip number
    const side = 128;
    const logo = logoFor(e.emp_code);
    if (logo) doc.image(logo, L, 35, { fit: [side, 48], valign: "center" });
    const midX = L + side + 8;
    const midW = W - (side + 8) * 2;
    doc.font("B").fontSize(15).fillColor(C.ink).text((org.name || "Organization").toUpperCase(), midX, 38, { width: midW, height: 36, ellipsis: true, align: "center", characterSpacing: 0.3 });
    if (org.address) doc.font("R").fontSize(7.5).fillColor(C.muted).text(org.address, midX, doc.y + 2, { width: midW, height: 30, ellipsis: true, align: "center", lineGap: 0.8 });
    const meta = [["Slip No.", slip.payslip_no], ["Status", slip.status === "finalized" ? "Final" : "Provisional"]];
    meta.forEach(([k, v], i) => {
      put(k, R - side, 38 + i * 24, side, { size: 7, color: C.muted, align: "right" });
      put(v, R - side, 47 + i * 24, side, { f: "S", size: 8.5, align: "right" });
    });
    let y = Math.max(88, doc.y) + 5;
    line(L, y, R, y);
    y += 10;

    // Title
    put(`Payslip for ${slip.period_label}`, L, y, W, { f: "S", size: 12, align: "center" });
    y += 24;

    // Employee details: label and value cells. A long value takes a second line, so nothing is lost.
    section("Employee details");
    const details = [
      ["Employee name", e.name], ["Employee code", e.emp_code],
      ["Designation", e.designation], ["Department", e.department],
      ["Date of joining", date(slip.attendance?.join_date)], ["UAN", e.uan],
      ["Bank account", e.bank_name ? `${e.bank_name} ${e.bank_account || ""}`.trim() : null], ["PF wages", money(slip.pf_wages)],
    ];
    const labelW = 86;
    const valueW = W / 2 - labelW;
    for (let i = 0; i < details.length; i += 2) {
      const pair = details.slice(i, i + 2);
      doc.font("S").fontSize(8.5);
      const tall = pair.some(([, v]) => doc.heightOfString(String(v || "—"), { width: valueW - PAD * 2 }) > 14);
      const h = tall ? 30 : 19;
      pair.forEach(([k, v], c) => {
        const x = L + (c * W) / 2;
        box(x, y, labelW, h);
        box(x + labelW, y, valueW, h);
        put(k, x + PAD, y + 5.6, labelW - PAD - 2, { size: 8, color: C.muted });
        doc.font("S").fontSize(8.5).fillColor(C.ink).text(String(v || "—"), x + labelW + PAD, y + 5, { width: valueW - PAD * 2, height: 24, ellipsis: true });
      });
      y += h;
    }
    y += 8;

    // Earnings and deductions in one ruled table
    section("Earnings and deductions", "All amounts in Indian rupees");
    const st = slip.calc?.structure;
    const earnings = [
      ["Basic", st?.basic, slip.earned_basic],
      ["House rent allowance", st?.hra, slip.earned_hra],
      ["Conveyance allowance", st?.conveyance, slip.earned_conveyance, true],
      ["Medical allowance", st?.medical, slip.earned_medical, true],
      ["Special allowance", st?.special_allowance, slip.earned_special],
    ].filter(([, , earned, optional]) => !optional || earned);
    const deductions = [
      ["Provident fund (EPF 12%)", slip.employee_pf],
      ["ESI (0.75%)", slip.esi_employee],
      ["Professional tax", slip.professional_tax, true],
      ["Income tax (TDS)", slip.tds, true],
    ].filter(([, amount, optional]) => !optional || amount);
    const cols = [22, 116, 74, 78, 22, 129, W - 441]; // No., earning, fixed, earned, No., deduction, amount
    const edges = cols.reduce((all, w) => [...all, all.at(-1) + w], [L]);
    const isAmount = (i) => i === 2 || i === 3 || i === 6;
    const row = (cells, top, h, style) => cells.forEach((v, i) => {
      if (v == null || v === "") return;
      const pad = i === 0 || i === 4 ? 2 : PAD - 1;
      put(v, edges[i] + pad, top + (h - 8.5) / 2 - 0.6, cols[i] - pad * 2, { align: isAmount(i) ? "right" : i === 0 || i === 4 ? "center" : "left", ...style });
    });
    const rowH = 17;
    const rows = Math.max(earnings.length, deductions.length);
    const tableTop = y;
    row(["No.", "Earnings", "Fixed", "Earned", "No.", "Deductions", "Amount"], y, rowH, { f: "S", size: 8 });
    y += rowH;
    line(L, y, R, y);
    for (let i = 0; i < rows; i++) {
      const [a, b] = [earnings[i], deductions[i]];
      row([a && i + 1, a?.[0], a && money(a[1]), a && money(a[2]), b && i + 1, b?.[0], b && money(b[1])], y, rowH, { size: 8.5 });
      y += rowH;
      line(L, y, R, y);
    }
    row(["", "Gross earnings", money(slip.fixed_gross), money(slip.gross_earned), "", "Total deductions", money(slip.total_deductions)], y, 20, { f: "B", size: 8.5 });
    line(L, y, R, y);
    y += 20;
    for (const x of edges.slice(1, -1)) line(x, tableTop, x, y);
    box(L, tableTop, W, y - tableTop);

    // Net pay
    const netW = 170;
    box(L, y, W, 36);
    put("Net pay", L + PAD, y + 7, 200, { f: "B", size: 10 });
    put(amountInWords(slip.net_pay), L + PAD, y + 21.5, W - netW - PAD * 2, { size: 8, color: C.muted });
    put(money(slip.net_pay), R - netW, y + 11, netW - PAD + 1, { f: "B", size: 14, align: "right" });
    y += 44;

    /** A ruled grid of small label-over-value cells. */
    const grid = (cells, perRow, format) => {
      const w = W / perRow;
      cells.forEach(([k, v], i) => {
        const x = L + (i % perRow) * w;
        const top = y + Math.floor(i / perRow) * 30;
        box(x, top, w, 30);
        put(k, x + 4, top + 5.5, w - 8, { size: 7.5, color: C.muted, align: "center" });
        put(format(v), x + 4, top + 16.5, w - 8, { f: "S", size: 9, align: "center" });
      });
      y += Math.ceil(cells.length / perRow) * 30 + 8;
    };

    section("Attendance", `Paid for ${days(slip.payable_days)} of ${slip.pay_basis_days} days`);
    const att = [
      ["Days in month", slip.days_in_month], ["Pay basis", slip.pay_basis_days], ["Present", slip.present_days], ["Half days", slip.half_days],
      ["Paid leave", slip.paid_leave_days], ["Weekly offs", slip.weekly_off_days], ["Holidays", slip.holiday_days], ["Absent", slip.absent_days],
      ["Late marks", slip.late_count], ["Late deduction", slip.late_deduction_days], ...(slip.attendance?.sandwiches ? [["Sandwich days", slip.sandwich_days]] : []), ["Loss of pay", slip.lop_days], ["Payable days", slip.payable_days],
    ];
    grid(att, att.length > 12 ? 7 : 6, days);

    section("Employer contributions", "Not deducted from salary");
    const employer = [
      ["Pension, EPS (8.33%)", slip.employer_eps], ["PF, EPF (3.67%)", slip.employer_epf], ["ESI (3.25%)", slip.employer_esi],
      ["Gratuity provision", slip.calc?.gratuity ?? 0], ["Cost to company", slip.ctc_month],
    ];
    grid(employer, employer.length, money);

    // Notes
    const r = slip.calc?.rates || {};
    const limits = slip.calc?.pf_limits ?? [{ ceiling: r.pf_wage_ceiling ?? 25000 }];
    const limitText = limits.length > 1 ? `up to ${money(limits[0].ceiling)} until 16 September and ${money(limits[1].ceiling)} from 17 September` : `up to ${money(limits[0].ceiling)}`;
    const notes = [
      `Earned amount = fixed amount × payable days (${days(slip.payable_days)}) ÷ ${slip.pay_basis_days} days. Loss of pay this month: ${money(slip.lop_amount)}.`,
      `Loss-of-pay days = absent days + ${r.half_day_lop ?? 0.5} per half day + unpaid leave + ${r.late_deduction_days ?? 1} day for every ${r.lates_per_deduction ?? 3} late marks. Approved regularizations count as present; approved paid leave is paid.`,
      `EPF is 12% of PF wages (${money(slip.pf_wages)}): earned basic + special allowance, at least half of the total pay${st?.pf_wage_mode === "actual" ? "" : `, ${limitText}`}. Employer 12% = EPS 8.33% + EPF balance.`,
      slip.calc?.esi_applicable ? `ESI is ${r.esi_employee_rate ?? 0.75}% of wages (${money(slip.calc.esi_wages)}), which are within the ESI limit of ${money(r.esi_wage_limit ?? 21000)} a month.` : `ESI does not apply (full-month wages above ${money(r.esi_wage_limit ?? 21000)}).`,
      slip.tds ? `TDS is a monthly estimate under the new tax regime on projected annual salary (annual tax ${money(slip.calc?.tds_annual?.total)}).` : null,
      slip.sandwich_days ? `Sandwich policy: ${days(slip.sandwich_days)} weekly off / holiday days are unpaid and are part of the loss-of-pay days (${slip.attendance.sandwiches.filter((s) => s.days).map((s) => s.note.toLowerCase().replace(/ on /, ", ")).join("; ")}).` : null,
      slip.attendance?.offs_unpaid ? `Weekly offs / holidays (${days(slip.attendance.offs_unpaid)}) are not paid: no working day was attended or on paid leave this month.` : null,
      slip.attendance?.has_records === false ? "No attendance was recorded for this month." : null,
    ].filter(Boolean);
    put("Notes", L, y, 100, { f: "S", size: 9 });
    y += 16;
    notes.forEach((n, i) => {
      put(`${i + 1}.`, L, y, 12, { size: 7.5, color: C.muted });
      doc.font("R").fontSize(7.5).fillColor(C.muted).text(n, L + 13, y, { width: W - 13, lineGap: 1 });
      y = doc.y + 2;
    });

    // Footer
    const foot = H - 46;
    line(L, foot, R, foot);
    put("This is a computer-generated payslip and does not require a signature.", L, foot + 7, W - 150, { size: 7.5, color: C.muted });
    if (slip.generated_at) put(`Generated on ${date(slip.generated_at)}`, R - 150, foot + 7, 150, { size: 7.5, color: C.muted, align: "right" });
    doc.end();
  });
}
