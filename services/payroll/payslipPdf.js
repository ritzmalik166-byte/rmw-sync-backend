import fs from "fs";
import PDFDocument from "pdfkit";
import { amountInWords } from "./payrollCalculator.js";

// Use a TTF with the ₹ glyph when the machine has one; the built-in Helvetica has none.
const FONT_CANDIDATES = [
  ["C:/Windows/Fonts/arial.ttf", "C:/Windows/Fonts/arialbd.ttf"],
  ["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"],
];
const FONTS = FONT_CANDIDATES.find(([r, b]) => fs.existsSync(r) && fs.existsSync(b)) || null;

const inr = (v, symbol) =>
  `${symbol}${Number(v || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const days = (v) => (Number.isInteger(Number(v)) ? String(Number(v)) : Number(v).toFixed(2).replace(/0$/, ""));

/** Render a payslip (as returned by payrollService) to a PDF buffer. */
export function renderPayslipPdf(slip) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 40, info: { Title: `Payslip ${slip.period_label}`, Author: slip.employee?.organization?.name || "Payroll" } });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    if (FONTS) {
      doc.registerFont("R", FONTS[0]);
      doc.registerFont("B", FONTS[1]);
    } else {
      doc.registerFont("R", "Helvetica");
      doc.registerFont("B", "Helvetica-Bold");
    }
    const sym = FONTS ? "₹" : "Rs. ";
    const money = (v) => inr(v, sym);
    const e = slip.employee || {};
    const org = e.organization || {};
    const L = 40;
    const W = doc.page.width - 80;
    const ink = "#0f172a";
    const muted = "#64748b";
    const line = "#cbd5e1";
    const brand = "#008CD3";

    // Header
    doc.rect(L, 40, W, 64).fill("#f1f5f9");
    doc.fillColor(ink).font("B").fontSize(16).text(org.name || "Organization", L + 14, 52, { width: W - 200 });
    doc.font("R").fontSize(8.5).fillColor(muted).text(org.address || "", L + 14, 74, { width: W - 200 });
    doc.font("B").fontSize(12).fillColor(brand).text("SALARY SLIP", L + W - 190, 52, { width: 176, align: "right" });
    doc.font("R").fontSize(9).fillColor(ink).text(`For ${slip.period_label}`, L + W - 190, 70, { width: 176, align: "right" });
    doc.fontSize(8).fillColor(muted).text(`${slip.payslip_no}${slip.status === "finalized" ? "" : "  ·  PROVISIONAL"}`, L + W - 190, 84, { width: 176, align: "right" });

    // Employee details (2 columns)
    let y = 118;
    const details = [
      ["Employee name", e.name], ["Employee code", e.emp_code],
      ["Designation", e.designation], ["Department", e.department],
      ["Date of joining", slip.attendance?.join_date], ["UAN", e.uan],
      ["Bank", e.bank_name ? `${e.bank_name} ${e.bank_account || ""}` : null], ["PF wages", money(slip.pf_wages)],
    ];
    doc.lineWidth(0.6).strokeColor(line);
    for (let i = 0; i < details.length; i += 2) {
      for (let c = 0; c < 2; c++) {
        const [k, v] = details[i + c];
        const x = L + c * (W / 2);
        doc.font("R").fontSize(8.5).fillColor(muted).text(k, x + 8, y + 5, { width: 95 });
        doc.font("B").fontSize(9).fillColor(ink).text(v || "—", x + 105, y + 5, { width: W / 2 - 115 });
      }
      y += 19;
    }
    doc.rect(L, 118, W, y - 118).stroke();

    // Attendance strip
    y += 10;
    const att = [
      ["Days in month", slip.days_in_month], ["Pay basis", slip.pay_basis_days], ["Present", slip.present_days],
      ["Half days", slip.half_days], ["Paid leave", slip.paid_leave_days], ["Weekly off", slip.weekly_off_days],
      ["Holidays", slip.holiday_days], ["Absent", slip.absent_days], ["Late marks", slip.late_count],
      ["Late deduction", slip.late_deduction_days], ["LOP days", slip.lop_days], ["Payable days", slip.payable_days],
    ];
    const cw = W / 6;
    att.forEach(([k, v], i) => {
      const x = L + (i % 6) * cw;
      const yy = y + Math.floor(i / 6) * 34;
      doc.rect(x, yy, cw, 34).stroke();
      doc.font("R").fontSize(7.5).fillColor(muted).text(k.toUpperCase(), x + 6, yy + 6, { width: cw - 12 });
      doc.font("B").fontSize(11).fillColor(k === "Payable days" ? brand : ink).text(days(v), x + 6, yy + 17, { width: cw - 12 });
    });
    y += 78;

    // Earnings | Deductions table
    const half = W / 2;
    const earnings = [
      ["Basic", slip.calc?.structure?.basic, slip.earned_basic],
      ["House rent allowance", slip.calc?.structure?.hra, slip.earned_hra],
      ["Conveyance allowance", slip.calc?.structure?.conveyance, slip.earned_conveyance, true],
      ["Medical allowance", slip.calc?.structure?.medical, slip.earned_medical, true],
      ["Special allowance", slip.calc?.structure?.special_allowance, slip.earned_special],
    ].filter(([, , earned, optional]) => !optional || earned);
    const deductions = [
      ["Provident fund (EPF 12%)", slip.employee_pf],
      ["ESI (0.75%)", slip.esi_employee],
      ["Professional tax", slip.professional_tax, true],
      ["Income tax (TDS)", slip.tds, true],
    ].filter(([, amount, optional]) => !optional || amount);
    doc.rect(L, y, W, 20).fill("#e2e8f0");
    doc.fillColor(ink).font("B").fontSize(8.5);
    doc.text("EARNINGS", L + 8, y + 6);
    doc.text("FIXED", L + half - 150, y + 6, { width: 65, align: "right" });
    doc.text("EARNED", L + half - 78, y + 6, { width: 70, align: "right" });
    doc.text("DEDUCTIONS", L + half + 8, y + 6);
    doc.text("AMOUNT", L + W - 88, y + 6, { width: 80, align: "right" });
    y += 20;
    const rows = Math.max(earnings.length, deductions.length);
    for (let i = 0; i < rows; i++) {
      const yy = y + i * 18;
      doc.font("R").fontSize(9).fillColor(ink);
      if (earnings[i]) {
        doc.text(earnings[i][0], L + 8, yy + 5);
        doc.fillColor(muted).text(money(earnings[i][1]), L + half - 150, yy + 5, { width: 65, align: "right" });
        doc.fillColor(ink).text(money(earnings[i][2]), L + half - 78, yy + 5, { width: 70, align: "right" });
      }
      if (deductions[i]) {
        doc.fillColor(ink).text(deductions[i][0], L + half + 8, yy + 5);
        doc.text(money(deductions[i][1]), L + W - 88, yy + 5, { width: 80, align: "right" });
      }
    }
    y += rows * 18;
    doc.rect(L, y, W, 20).fill("#f8fafc");
    doc.fillColor(ink).font("B").fontSize(9);
    doc.text("Gross earnings", L + 8, y + 6);
    doc.text(money(slip.fixed_gross), L + half - 150, y + 6, { width: 65, align: "right" });
    doc.text(money(slip.gross_earned), L + half - 78, y + 6, { width: 70, align: "right" });
    doc.text("Total deductions", L + half + 8, y + 6);
    doc.text(money(slip.total_deductions), L + W - 88, y + 6, { width: 80, align: "right" });
    y += 20;
    doc.rect(L, y - 20 - rows * 18 - 20, W, rows * 18 + 40).stroke();
    doc.moveTo(L + half, y - 20 - rows * 18 - 20).lineTo(L + half, y).stroke();

    // Net pay
    y += 10;
    doc.rect(L, y, W, 44).fill("#e0f2fe");
    doc.fillColor(ink).font("B").fontSize(10).text("NET PAY (take home)", L + 12, y + 8);
    doc.font("R").fontSize(8.5).fillColor(muted).text(amountInWords(slip.net_pay), L + 12, y + 25, { width: W - 200 });
    doc.font("B").fontSize(18).fillColor(brand).text(money(slip.net_pay), L + W - 200, y + 12, { width: 188, align: "right" });
    y += 56;

    // Employer contributions
    doc.font("B").fontSize(9).fillColor(ink).text("Employer contributions (not deducted from salary)", L, y);
    y += 14;
    const employer = [
      ["EPS (8.33%, pension)", slip.employer_eps], ["EPF (3.67%)", slip.employer_epf], ["ESI (3.25%)", slip.employer_esi],
      ["Gratuity provision", slip.calc?.gratuity ?? 0], ["Cost to company", slip.ctc_month],
    ];
    employer.forEach(([k, v], i) => {
      const x = L + (i % 3) * (W / 3);
      const yy = y + Math.floor(i / 3) * 18;
      doc.font("R").fontSize(8.5).fillColor(muted).text(k, x, yy + 4, { width: W / 3 - 80 });
      doc.font("B").fontSize(9).fillColor(ink).text(money(v), x + W / 3 - 90, yy + 4, { width: 80, align: "right" });
    });
    y += 44;

    // Notes
    const r = slip.calc?.rates || {};
    const limits = slip.calc?.pf_limits ?? [{ ceiling: r.pf_wage_ceiling ?? 25000 }];
    const limitText = limits.length > 1 ? `up to ${money(limits[0].ceiling)} until 16 September and ${money(limits[1].ceiling)} from 17 September` : `up to ${money(limits[0].ceiling)}`;
    const notes = [
      `Earned amount = fixed amount × payable days (${days(slip.payable_days)}) ÷ ${slip.pay_basis_days} days. Loss of pay this month: ${money(slip.lop_amount)}.`,
      `Loss-of-pay days = absent days + ${r.half_day_lop ?? 0.5} per half day + unpaid leave + ${r.late_deduction_days ?? 1} day for every ${r.lates_per_deduction ?? 3} late marks. Approved regularizations count as present; approved paid leave is paid.`,
      `EPF is 12% of PF wages (${money(slip.pf_wages)}): earned basic + special allowance, at least half of the total pay${slip.calc?.structure?.pf_wage_mode === "actual" ? "" : `, ${limitText}`}. Employer 12% = EPS 8.33% + EPF balance.`,
      slip.calc?.esi_applicable ? `ESI is ${r.esi_employee_rate ?? 0.75}% of wages (${money(slip.calc.esi_wages)}), which are within the ESI limit of ${money(r.esi_wage_limit ?? 21000)} a month.` : `ESI does not apply (full-month wages above ${money(r.esi_wage_limit ?? 21000)}).`,
      slip.tds ? `TDS is a monthly estimate under the new tax regime on projected annual salary (annual tax ${money(slip.calc?.tds_annual?.total)}).` : null,
      slip.attendance?.offs_unpaid ? `Weekly offs / holidays (${days(slip.attendance.offs_unpaid)}) are not paid: no working day was attended or on paid leave this month.` : null,
      slip.attendance?.has_records === false ? "No attendance was recorded for this month." : null,
    ].filter(Boolean);
    doc.font("R").fontSize(7.5).fillColor(muted);
    for (const n of notes) {
      doc.text(`•  ${n}`, L, y, { width: W });
      y = doc.y + 3;
    }
    doc.fontSize(7.5).fillColor(muted).text(
      `This is a computer-generated payslip and does not require a signature. Generated ${slip.generated_at || ""}.`,
      L, doc.page.height - 60, { width: W, align: "center" },
    );
    doc.end();
  });
}
