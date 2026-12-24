import * as positions from "../services/org/positions.js";

const handle = (name, fn) => async (req, res) => {
  try {
    return res.json({ success: true, data: await fn(req, req.org_id, req.user.user_id) });
  } catch (err) {
    if (!err.status) console.error(`${name}:`, err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Something went wrong. Please try again." });
  }
};
/** Every change answers with the new lists, so the page never shows a guess. */
const changed = (name, fn) => handle(name, async (req, orgId, userId) => {
  const result = await fn(req, orgId, userId);
  return { ...(await positions.loadPositions(orgId, userId)), created_id: result?.id ?? null };
});

export const getPositions = handle("getPositions", (_req, o, u) => positions.loadPositions(o, u));
export const postItem = (kind) => changed(`create ${kind}`, (req, o, u) => positions.create(o, u, kind, req.body));
export const patchItem = (kind) => changed(`rename ${kind}`, (req, o, u) => positions.rename(o, u, kind, req.params.id, req.body));
export const deleteItem = (kind) => changed(`delete ${kind}`, (req, o, u) => positions.remove(o, u, kind, req.params.id, req.body));
export const assignPeople = changed("assignPeople", (req, o, u) => positions.assign(o, u, req.body));
