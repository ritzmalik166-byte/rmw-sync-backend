import * as desk from "../../services/tasks/taskDesk.js";

const handle = (name, fn) => async (req, res) => {
  try {
    return res.json({ success: true, data: (await fn(req, req.org_id, req.user.user_id)) ?? null });
  } catch (err) {
    if (!err.status) console.error(`${name}:`, err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Something went wrong. Please try again." });
  }
};

export const getDesk = handle("getDesk", (_req, o, u) => desk.loadDesk(o, u));
export const getDeskTask = handle("getDeskTask", (req, o, u) => desk.loadTask(o, u, req.params.id));
export const getDeskHistory = handle("getDeskHistory", (req, o, u) => desk.loadHistory(o, u, req.query));
export const getDeskPerformance = handle("getDeskPerformance", (req, o, u) => desk.loadPerformance(o, u, req.query));
export const postDeskTasks = handle("postDeskTasks", (req, o, u) => desk.createTasks(o, u, req.body ?? {}));
export const patchDeskTask = handle("patchDeskTask", (req, o, u) => desk.updateTask(o, u, req.params.id, req.body ?? {}));
export const postDeskReview = handle("postDeskReview", (req, o, u) => desk.reviewTask(o, u, req.params.id, req.body ?? {}));
export const removeDeskTask = handle("removeDeskTask", (req, o, u) => desk.deleteTask(o, u, req.params.id));
