/**
 * Roles and designations: the lists themselves, and who holds which.
 *
 *   Role         decides what a person can open. Everyone has exactly one.
 *   Designation  only the job title (Digital Head, SEO Executive). A person has one or none, and it never gives access.
 *
 *   Owner, admin and HR                     everything
 *   People given "Manage Roles"             what their create / update / delete permission says, but never HR or admin access
 *
 * Inactive people (activity.js) are not listed and cannot be given anything; only their number is told when something they hold is deleted.
 * The code checks the built-in roles by name, so those cannot be renamed or deleted.
 */
import { pool } from "../../db/connect.js";
import { getSocketIo } from "../../sockets/io.instance.js";
import { workingSql } from "./activity.js";
import { PERSON_COLUMNS, PERSON_FROM, toPerson } from "./people.js";
import { fail } from "./structure.js";

export const BUILT_IN_ROLES = ["admin", "hr", "manager", "employee"];
/** Names that mean something to the code. Nobody may create these by hand. */
const RESERVED = ["admin", "super_admin", "super admin", "owner"];
/** Only the owner, an admin or HR may create or hand out these. */
const POWERFUL = ["admin", "hr"];
const OPENS_DASHBOARD = ["hr", "manager", "manger", "management"];

const clean = (v) => String(v ?? "").trim().replace(/\s+/g, " ");
const lower = (v) => clean(v).toLowerCase();
const toId = (value, label) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw fail(400, `${label} is not valid`);
  return n;
};

/** Read from the database, not the login token, so a removed permission stops working at once. */
export async function getAccess(orgId, userId, conn = pool.promise()) {
  const [[me]] = await conn.query(
    `SELECT u.id, u.user_name AS name, o.owner_id = u.id AS is_owner,
       (SELECT GROUP_CONCAT(LOWER(r.role_name)) FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
         WHERE ur.user_id = u.id AND ur.org_id = om.org_id) AS roles
     FROM apt_org_members om JOIN apt_users u ON u.id = om.user_id JOIN apt_organizations o ON o.id = om.org_id
     WHERE om.org_id = ? AND om.user_id = ? AND om.is_active = 1`, [orgId, userId]);
  if (!me) throw fail(403, "You are not an active member of this organization");
  const roles = String(me.roles ?? "").split(",");
  const full = Boolean(me.is_owner) || roles.includes("admin") || roles.includes("hr");
  const granted = new Set();
  if (!full) {
    const [rows] = await conn.query(
      `SELECT s.sub_feature_path AS page, a.feature_access AS access FROM org_employee_sub_features_access a
       JOIN apt_sub_features s ON s.id = a.sub_feature_id JOIN apt_features p ON p.id = a.feature_id
       JOIN org_employee_feature_access f ON f.employee_id = a.employee_id AND f.org_id = a.org_id AND f.feature_id = a.feature_id
       WHERE a.employee_id = ? AND a.org_id = ? AND a.access_permission = 1 AND f.access_permission = 1
         AND p.feature_val = 'employees-roles-management' AND s.sub_feature_path IN ('manage-roles', 'create-new-role')`, [userId, orgId]);
    for (const r of rows) for (const p of String(r.access ?? "").split("-")) if (r.page === "manage-roles" || p === "create") granted.add(p);
  }
  const can = (p) => full || granted.has(p);
  return { user_id: me.id, name: me.name, full, read: can("read"), create: can("create"), update: can("update"), delete: can("delete") };
}

/** How many people hold it who are not in the list: inactive ones, and those who left. */
const hidden = (kind) => `(SELECT COUNT(DISTINCT h.user_id) FROM ${KINDS[kind].link} h LEFT JOIN apt_org_members hm ON hm.user_id = h.user_id AND hm.org_id = h.org_id AND hm.is_active = 1
  WHERE h.${KINDS[kind].key} = r.id AND h.org_id = r.org_id AND (hm.id IS NULL OR NOT ${workingSql("h.user_id", "h.org_id")})) AS hidden_holders`;

export async function loadPositions(orgId, userId) {
  const db = pool.promise();
  const me = await getAccess(orgId, userId);
  if (!me.read) throw fail(403, "You do not have permission to see roles and designations");
  const [[people], [roles], [designations]] = await Promise.all([
    db.query(
      `SELECT ${PERSON_COLUMNS}, om.emp_code,
         (SELECT ur.role_id FROM apt_user_roles ur WHERE ur.user_id = u.id AND ur.org_id = om.org_id ORDER BY ur.id LIMIT 1) AS role_id,
         (SELECT ud.designation_id FROM apt_user_designations ud WHERE ud.user_id = u.id AND ud.org_id = om.org_id) AS designation_id
       ${PERSON_FROM} AND ${workingSql("u.id", "om.org_id")} ORDER BY u.user_name`, [orgId]),
    db.query(`SELECT r.id, r.role_name AS name, ${hidden("role")} FROM apt_roles r WHERE r.org_id = ? ORDER BY r.id`, [orgId]),
    db.query(`SELECT r.id, r.designation_name AS name, ${hidden("designation")} FROM apt_designations r WHERE r.org_id = ? ORDER BY r.designation_name`, [orgId]),
  ]);
  return {
    me, people: people.map(toPerson), designations,
    roles: roles.map((r) => ({
      ...r, built_in: BUILT_IN_ROLES.includes(lower(r.name)), opens_dashboard: OPENS_DASHBOARD.includes(lower(r.name)) || lower(r.name) === "admin",
      can_give: lower(r.name) !== "admin" && (me.full || !POWERFUL.includes(lower(r.name))),
    })),
  };
}

// ---------------------------------------------------------------- changing

/** One change in one transaction, together with its log. */
async function change(orgId, userId, permission, fn) {
  const conn = await pool.promise().getConnection();
  let result;
  try {
    await conn.beginTransaction();
    await conn.query("SELECT id FROM apt_organizations WHERE id = ? FOR UPDATE", [orgId]); // one change at a time per organization
    const actor = await getAccess(orgId, userId, conn);
    if (!actor[permission]) throw fail(403, `You do not have permission to ${permission} roles and designations`);
    const log = (action, text, { affected = null, before = null, after = null } = {}) => conn.query(
      "INSERT INTO apt_user_activity_logs (performed_by, affected_user_id, org_id, action_type, old_value, new_value, action_reason) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [actor.user_id, affected, orgId, action, before && JSON.stringify(before), after && JSON.stringify(after), text]);
    result = await fn({ conn, orgId, actor, log });
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    if (err.code === "ER_DUP_ENTRY") throw fail(409, "That name is already used. Choose another one.");
    throw err;
  } finally {
    conn.release();
  }
  getSocketIo()?.to(`org:${orgId}`).emit("org_structure_updated", { by: Number(userId) });
  return result;
}

const KINDS = {
  role: { table: "apt_roles", column: "role_name", link: "apt_user_roles", key: "role_id", max: 60, label: "Role" },
  designation: { table: "apt_designations", column: "designation_name", link: "apt_user_designations", key: "designation_id", max: 100, label: "Designation" },
};

function checkName(ctx, kind, value) {
  const { label, max } = KINDS[kind];
  const name = kind === "role" ? lower(value) : clean(value); // roles are compared by name in the code, always lower case
  if (name.length < 2) throw fail(400, `${label} name must have at least 2 characters`);
  if (name.length > max) throw fail(400, `${label} name can have at most ${max} characters`);
  if (!/[\p{L}\p{N}]/u.test(name) || /[<>]/.test(name)) throw fail(400, `${label} name is not valid`);
  if (kind === "role") {
    if (RESERVED.includes(name)) throw fail(400, `“${name}” is reserved. Choose another name.`);
    if (!ctx.actor.full && (POWERFUL.includes(name) || OPENS_DASHBOARD.includes(name))) throw fail(403, "Only HR or an admin can use this role name");
  }
  return name;
}

async function find(ctx, kind, id) {
  const k = KINDS[kind];
  const [[row]] = await ctx.conn.query(`SELECT id, ${k.column} AS name FROM ${k.table} WHERE id = ? AND org_id = ?`, [toId(id, k.label), ctx.orgId]);
  if (!row) throw fail(404, `This ${kind} no longer exists`);
  return row;
}

async function findPeople(ctx, list) {
  if (!Array.isArray(list)) throw fail(400, "Choose at least one person");
  const ids = [...new Set(list.map((i) => toId(i, "Person")))];
  if (!ids.length) throw fail(400, "Choose at least one person");
  const [rows] = await ctx.conn.query(
    `SELECT u.id, u.user_name, o.owner_id = u.id AS is_owner,
       (SELECT GROUP_CONCAT(LOWER(r.role_name)) FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id WHERE ur.user_id = u.id AND ur.org_id = om.org_id) AS roles,
       (SELECT d.designation_name FROM apt_user_designations ud JOIN apt_designations d ON d.id = ud.designation_id WHERE ud.user_id = u.id AND ud.org_id = om.org_id) AS designation
     FROM apt_org_members om JOIN apt_users u ON u.id = om.user_id JOIN apt_organizations o ON o.id = om.org_id
     WHERE om.org_id = ? AND om.is_active = 1 AND ${workingSql("u.id", "om.org_id")} AND u.id IN (?)`, [ctx.orgId, ids]);
  if (rows.length !== ids.length) throw fail(400, "One of these people is not active in your organization");
  return rows;
}

async function giveRole(ctx, people, role) {
  const name = lower(role.name);
  if (name === "admin") throw fail(403, "The admin role cannot be given to anyone");
  if (!ctx.actor.full && POWERFUL.includes(name)) throw fail(403, "Only HR or an admin can give the HR role");
  for (const p of people) {
    const now = String(p.roles ?? "").split(",").filter(Boolean);
    if (now.length === 1 && now[0] === name) continue;
    if (p.is_owner || now.includes("admin")) throw fail(403, `The role of ${p.user_name} cannot be changed`);
    if (p.id === ctx.actor.user_id) throw fail(403, "You cannot change your own role. Ask another admin or HR.");
    if (!ctx.actor.full && now.includes("hr")) throw fail(403, `Only HR or an admin can change the role of ${p.user_name}`);
    // the same row is kept, because other pages remember its id
    const [rows] = await ctx.conn.query("SELECT id FROM apt_user_roles WHERE user_id = ? AND org_id = ? ORDER BY id", [p.id, ctx.orgId]);
    if (rows.length > 1) await ctx.conn.query("DELETE FROM apt_user_roles WHERE id IN (?)", [rows.slice(1).map((r) => r.id)]);
    if (rows.length) await ctx.conn.query("UPDATE apt_user_roles SET role_id = ? WHERE id = ?", [role.id, rows[0].id]);
    else await ctx.conn.query("INSERT INTO apt_user_roles (user_id, role_id, org_id) VALUES (?, ?, ?)", [p.id, role.id, ctx.orgId]);
    await ctx.log("CHANGE_ROLE", `Changed the role of ${p.user_name} to ${role.name}`, { affected: p.id, before: { role: now.join(", ") || null }, after: { role: role.name } });
  }
}

async function giveDesignation(ctx, people, designation) {
  for (const p of people) {
    if ((p.designation ?? null) === (designation?.name ?? null)) continue;
    if (designation) {
      await ctx.conn.query(
        `INSERT INTO apt_user_designations (user_id, org_id, designation_id) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE designation_id = VALUES(designation_id), assigned_at = CURRENT_TIMESTAMP`, [p.id, ctx.orgId, designation.id]);
    } else await ctx.conn.query("DELETE FROM apt_user_designations WHERE user_id = ? AND org_id = ?", [p.id, ctx.orgId]);
    await ctx.log("CHANGE_DESIGNATION", designation ? `Made ${p.user_name} ${designation.name}` : `Removed the designation of ${p.user_name}`,
      { affected: p.id, before: { designation: p.designation ?? null }, after: { designation: designation?.name ?? null } });
  }
}
const give = (ctx, kind, people, item) => (kind === "role" ? giveRole : giveDesignation)(ctx, people, item);

/** Creates it and, if people are named, gives it to them straight away. */
export const create = (orgId, userId, kind, { name: raw, user_ids } = {}) => change(orgId, userId, "create", async (ctx) => {
  const k = KINDS[kind], name = checkName(ctx, kind, raw);
  const [{ insertId }] = await ctx.conn.query(`INSERT INTO ${k.table} (org_id, ${k.column}) VALUES (?, ?)`, [orgId, name]);
  await ctx.log(`CREATE_${kind.toUpperCase()}`, `Created the ${kind} ${name}`, { after: { id: insertId, name } });
  if (user_ids?.length) {
    if (!ctx.actor.update) throw fail(403, "You do not have permission to change people's roles and designations");
    await give(ctx, kind, await findPeople(ctx, user_ids), { id: insertId, name });
  }
  return { id: insertId };
});

export const rename = (orgId, userId, kind, id, { name: raw } = {}) => change(orgId, userId, "update", async (ctx) => {
  const k = KINDS[kind], item = await find(ctx, kind, id);
  if (kind === "role" && BUILT_IN_ROLES.includes(lower(item.name))) throw fail(403, "Built-in roles cannot be renamed. Use a designation for the job title.");
  const name = checkName(ctx, kind, raw);
  if (name === item.name) return;
  await ctx.conn.query(`UPDATE ${k.table} SET ${k.column} = ? WHERE id = ?`, [name, item.id]);
  await ctx.log(`RENAME_${kind.toUpperCase()}`, `Renamed the ${kind} ${item.name} to ${name}`, { before: { id: item.id, name: item.name }, after: { id: item.id, name } });
});

/** People who hold it move to `move_to`. For a role that is required: without one a person could no longer sign in. */
export const remove = (orgId, userId, kind, id, { move_to } = {}) => change(orgId, userId, "delete", async (ctx) => {
  const k = KINDS[kind], item = await find(ctx, kind, id);
  if (kind === "role" && BUILT_IN_ROLES.includes(lower(item.name))) throw fail(403, "Built-in roles cannot be deleted");
  // inactive people and members who left count too: deleting the role would silently delete theirs
  const [holders] = await ctx.conn.query(`SELECT user_id FROM ${k.link} WHERE ${k.key} = ? AND org_id = ?`, [item.id, orgId]);
  if (holders.length && move_to) {
    const target = await find(ctx, kind, move_to);
    if (target.id === item.id) throw fail(400, `Choose a different ${kind}`);
    const [active] = await ctx.conn.query(`SELECT om.user_id FROM apt_org_members om WHERE om.org_id = ? AND om.is_active = 1 AND ${workingSql("om.user_id", "om.org_id")} AND om.user_id IN (?)`, [orgId, holders.map((h) => h.user_id)]);
    if (active.length) await give(ctx, kind, await findPeople(ctx, active.map((a) => a.user_id)), target);
    if (kind === "role" && (lower(target.name) === "admin" || (!ctx.actor.full && POWERFUL.includes(lower(target.name))))) throw fail(403, "Choose a different role");
    await ctx.conn.query(`UPDATE ${k.link} SET ${k.key} = ? WHERE ${k.key} = ? AND org_id = ?`, [target.id, item.id, orgId]);
  } else if (holders.length && kind === "role") {
    throw fail(409, `${holders.length} ${holders.length === 1 ? "person has" : "people have"} this role. Choose the role they should get instead.`);
  }
  try {
    await ctx.conn.query(`DELETE FROM ${k.table} WHERE id = ?`, [item.id]);
  } catch (err) {
    if (err.code === "ER_ROW_IS_REFERENCED_2") throw fail(409, "This role was used to approve leave, so it has to stay in the records. You can rename it instead.");
    throw err;
  }
  await ctx.log(`DELETE_${kind.toUpperCase()}`, `Deleted the ${kind} ${item.name}`, { before: { id: item.id, name: item.name } });
});

/** Gives people a role, a designation or both. `designation_id: null` takes the designation away. */
export const assign = (orgId, userId, { user_ids, role_id, designation_id } = {}) => change(orgId, userId, "update", async (ctx) => {
  if (role_id === undefined && designation_id === undefined) throw fail(400, "Choose a role or a designation");
  const people = await findPeople(ctx, user_ids);
  if (role_id !== undefined) await giveRole(ctx, people, await find(ctx, "role", role_id));
  if (designation_id !== undefined) await giveDesignation(ctx, people, designation_id === null ? null : await find(ctx, "designation", designation_id));
});
