import * as policy from "../services/policy/sandwichPolicy.js";
import { parsePeriod } from "../services/payroll/payrollService.js";

const handle = (name, fn) => async (req, res) => {
  try {
    return res.json({ success: true, data: await fn(req, req.org_id, Number(req.user.user_id)) });
  } catch (err) {
    if (!err.status) console.error(`[sandwich] ${name}:`, err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Something went wrong. Please try again." });
  }
};

/** Someone who was given the payroll feature for reading only may look, not change. */
const canEdit = (req) => !req.feature_access || req.feature_access.granted_permissions.includes("update");

export const getPolicy = handle("getPolicy", async (req, org) => ({ ...(await policy.getSetup(org)), can_edit: canEdit(req) }));
export const putPolicy = handle("putPolicy", async (req, org, me) => ({ ...(await policy.saveVersion(org, me, req.body)), can_edit: true }));
export const deletePolicy = handle("deletePolicy", async (req, org, me) => ({ ...(await policy.deleteVersion(org, me, req.params.id)), can_edit: true }));
export const getReport = handle("getReport", (req, org) => policy.report(org, parsePeriod(req.query)));
export const postPreview = handle("postPreview", (req, org) => policy.report(org, parsePeriod(req.body), req.body?.rules ?? {}));
