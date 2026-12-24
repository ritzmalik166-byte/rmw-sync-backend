/**
 * Who decides a leave request. Pure rules, no database.
 *
 *   employee applies -> reporting manager and / or HR.   HR has the final word.
 *   manager applies  -> HR and / or admin.               Admin has the final word.
 *   HR applies       -> the HR department's manager.     Admin can still overrule.
 *   HR manager applies -> admin only.
 *
 * The highest level that has decided wins. A lower level's decision stands until a higher level acts, and once a
 * higher level has acted (decided or forwarded) the levels below it can no longer change anything.
 */
export const LEVEL = { reporting_manager: 1, hr: 2, admin: 3 };
export const REVIEWERS_FOR = {
  employee: ["reporting_manager", "hr"],
  manager: ["hr", "admin"],
  hr: ["reporting_manager"],
  hr_manager: ["admin"],
  admin: ["hr", "admin"],
};
export const FINAL_ROLE = { employee: "hr", manager: "admin", hr: "admin", hr_manager: "admin", admin: "admin" };
const FORWARD_TO = { reporting_manager: "hr", hr: "admin" };
/** HR staff are already with HR's own manager, so the next step up is the admin. */
const forwardTarget = (kind, role) => (kind === "hr" && role === "reporting_manager" ? "admin" : FORWARD_TO[role] ?? null);
export const ACTIONS = ["approved", "rejected", "forwarded"];

const decided = (r) => r.query_status === "approved" || r.query_status === "rejected";
const highest = (rows) => rows.reduce((top, r) => (!top || LEVEL[r.approval_role] > LEVEL[top.approval_role] ? r : top), null);

/** What kind of applicant someone is: a place in the HR department counts like the HR role, and leading a team makes an employee a manager. */
export function applicantKind(roles, leadsTeam, hrPlace = null) {
  const names = roles.map((r) => String(r).trim().toLowerCase());
  if (names.includes("admin")) return "admin";
  if (hrPlace === "manager") return "hr_manager";
  if (names.includes("hr") || hrPlace) return "hr";
  return leadsTeam || names.some((r) => /manager|manger|lead|head/.test(r)) ? "manager" : "employee";
}

/** The review that currently counts, or null while nobody has decided. */
export const currentDecision = (reviews) => highest(reviews.filter(decided));
export const leaveStatusOf = (reviews) => currentDecision(reviews)?.query_status ?? "pending";

/**
 * What this person may do with this request, or null when they can only look.
 * Whoever has the final word can always step in; everyone else must be on the request (sent or forwarded to them).
 */
export function reviewerTurn({ viewerId, viewerRoles, applicantId, kind, reviews }) {
  if (Number(viewerId) === Number(applicantId)) return null;
  const mine = reviews.filter((r) => Number(r.reviewer_id) === Number(viewerId));
  const roles = mine.filter((r) => r.query_status === "pending").map((r) => r.approval_role);
  const final = FINAL_ROLE[kind];
  if (viewerRoles.includes(final) && !mine.some((r) => r.approval_role === final)) roles.push(final);
  const role = roles.sort((a, b) => LEVEL[b] - LEVEL[a])[0];
  if (!role) return null;
  const acted = highest(reviews.filter((r) => r.query_status !== "pending"));
  if (acted && LEVEL[acted.approval_role] >= LEVEL[role]) return null;
  const forwardTo = forwardTarget(kind, role);
  return { role, forward_to: forwardTo, actions: forwardTo ? [...ACTIONS] : ["approved", "rejected"], overrides: currentDecision(reviews)?.query_status ?? null };
}

/** Rejecting, forwarding and reversing somebody's decision all need a remark. */
export const needsRemark = (turn, action) => action !== "approved" || turn.overrides === "rejected";
