import { loadEmployeeInformation, logExport, maySeeSalaries, parseIds } from "../services/org/employeeExport.js";
import { makeInformationFile } from "../services/org/employeeWorkbook.js";

/** POST /api/employees/export-information { user_ids, mode: "separate" | "single" }: an Excel file, or a ZIP of them. */
export const exportEmployeeInformation = async (req, res) => {
  try {
    const ids = parseIds(req.body?.user_ids);
    const withSalary = await maySeeSalaries(req.org_id, req.user.user_id);
    const people = await loadEmployeeInformation(req.org_id, ids, { withSalary });
    const file = await makeInformationFile(people, req.body?.mode === "single" ? "single" : "separate");
    await logExport(req.org_id, req.user.user_id, people);
    res.setHeader("Content-Type", file.type);
    res.setHeader("Content-Disposition", `attachment; filename="${file.name}"`);
    res.setHeader("X-Salary-Included", withSalary ? "1" : "0");
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-Salary-Included");
    res.setHeader("Cache-Control", "no-store");
    return res.send(file.data);
  } catch (err) {
    if (!err.status) console.error("exportEmployeeInformation:", err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Could not prepare the employee information" });
  }
};
