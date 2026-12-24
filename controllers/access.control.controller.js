import * as access from "../services/access/featureAccess.js";

const handle = (name, fn) => async (req, res) => {
  try {
    return res.json({ success: true, data: await fn(req, req.org_id, Number(req.user.user_id)) });
  } catch (err) {
    if (!err.status) console.error(`${name}:`, err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Something went wrong. Please try again." });
  }
};

export const getAccess = handle("getAccess", (_req, orgId, userId) => access.loadAccess(orgId, userId));
export const getMine = handle("getMyFeatureAccess", (_req, orgId, userId) => access.loadMyAccess(orgId, userId));
export const putPerson = handle("putFeatureAccess", (req, orgId, userId) => access.changeAccess(orgId, userId, req.params.user_id, req.body?.changes));
