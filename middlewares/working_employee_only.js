import { isWorking } from "../services/org/activity.js";

/** For changes to features, roles and dashboards: the employee named in the request (`field` of the body) has to be an active one. */
const working_employee_only = (field) => async (req, res, next) => {
  try {
    const { org_id, organization_id, [field]: employee } = req.body ?? {};
    if (await isWorking(req.org_id ?? org_id ?? organization_id, employee)) return next();
    return res.status(403).json({ success: false, message: "This employee is inactive, so their access cannot be changed." });
  } catch (err) {
    console.error("working_employee_only:", err);
    return res.status(500).json({ success: false, message: "Could not check this employee" });
  }
};
export default working_employee_only;
