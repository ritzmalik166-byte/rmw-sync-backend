import * as setup from "../services/shift/shiftSetup.js";
import * as reports from "../services/shift/shiftReports.js";

const handle = (name, fn) => async (req, res) => {
  try {
    return res.json({ success: true, data: (await fn(req, req.org_id, Number(req.user.user_id))) ?? null });
  } catch (err) {
    if (!err.status) console.error(`[shift] ${name}:`, err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Something went wrong. Please try again." });
  }
};
/** Every change answers with the whole new setup, so the page never shows a guess. */
const changed = (name, fn) => handle(name, async (req, orgId, userId) => {
  await fn(req, orgId, userId);
  return setup.getSetup(orgId);
});

export const getSetup = handle("getSetup", (_req, orgId) => setup.getSetup(orgId));
export const postShift = changed("postShift", (req, o, u) => setup.createShift(o, u, req.body ?? {}));
export const putShift = changed("putShift", (req, o, u) => setup.updateShift(o, u, req.params.id, req.body ?? {}));
export const removeShift = changed("removeShift", (req, o, u) => setup.deleteShift(o, u, req.params.id));
export const postAssignment = changed("postAssignment", (req, o, u) => setup.assignShift(o, u, req.body ?? {}));
export const removeAssignment = changed("removeAssignment", (req, o, u) => setup.removeAssignment(o, u, req.params.id));

export const getMyAttendance = handle("getMyAttendance", (req, o, u) => reports.attendanceOf(o, u, req.query));
export const getMySalary = handle("getMySalary", (req, o, u) => reports.salaryOf(o, u, req.query));
export const getAttendanceList = handle("getAttendanceList", (req, o) => reports.attendanceList(o, req.query));
export const getEmployeeAttendance = handle("getEmployeeAttendance", (req, o) => reports.attendanceOf(o, req.params.user_id, req.query));
export const getSalaryList = handle("getSalaryList", (req, o) => reports.salaryList(o, req.query));
export const getEmployeeSalary = handle("getEmployeeSalary", (req, o) => reports.salaryOf(o, req.params.user_id, req.query));
