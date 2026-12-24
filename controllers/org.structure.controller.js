import * as structure from "../services/org/structure.js";

const handle = (name, fn) => async (req, res) => {
  try {
    return res.json({ success: true, data: (await fn(req, req.org_id, req.user.user_id)) ?? null });
  } catch (err) {
    if (!err.status) console.error(`${name}:`, err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Something went wrong. Please try again." });
  }
};
const snapshot = async (orgId, userId) => {
  const [me, data] = await Promise.all([structure.getAccess(orgId, userId), structure.loadStructure(orgId)]);
  return { me, ...data };
};
/** Every change answers with the whole new structure, so the page never shows a guess. */
const changed = (name, fn) => handle(name, async (req, orgId, userId) => {
  const result = await fn(req, orgId, userId);
  return { ...(await snapshot(orgId, userId)), created_id: result?.id ?? null };
});

export const getStructure = handle("getStructure", (_req, orgId, userId) => snapshot(orgId, userId));
export const getMyAccess = handle("getMyAccess", (_req, orgId, userId) => structure.getAccess(orgId, userId));
export const getActivity = handle("getStructureActivity", (req, orgId, userId) => structure.loadActivity(orgId, userId, req.query));

export const postDepartment = changed("postDepartment", (req, o, u) => structure.createDepartment(o, u, req.body ?? {}));
export const patchDepartment = changed("patchDepartment", (req, o, u) => structure.updateDepartment(o, u, req.params.id, req.body ?? {}));
export const removeDepartment = changed("removeDepartment", (req, o, u) => structure.deleteDepartment(o, u, req.params.id));
export const postDepartmentMembers = changed("postDepartmentMembers", (req, o, u) => structure.addToDepartment(o, u, req.params.id, req.body?.user_ids));
export const removeDepartmentMember = changed("removeDepartmentMember", (req, o, u) => structure.removeFromDepartment(o, u, req.params.id, req.params.user_id));

export const postTeam = changed("postTeam", (req, o, u) => structure.createTeam(o, u, req.body ?? {}));
export const patchTeam = changed("patchTeam", (req, o, u) => structure.updateTeam(o, u, req.params.id, req.body ?? {}));
export const removeTeam = changed("removeTeam", (req, o, u) => structure.deleteTeam(o, u, req.params.id));
export const postTeamMembers = changed("postTeamMembers", (req, o, u) => structure.addToTeam(o, u, req.params.id, req.body?.user_ids));
export const removeTeamMember = changed("removeTeamMember", (req, o, u) => structure.removeFromTeam(o, u, req.params.id, req.params.user_id));
