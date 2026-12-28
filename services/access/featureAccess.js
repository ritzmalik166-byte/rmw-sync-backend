/**
 * Who can open which feature, and the dashboard that follows from it (config/accessCatalog.js lists the features).
 *
 *   - employee features are on unless HR switched them off
 *   - management features are off until HR switches them on
 *   - the dashboard is never chosen by hand: one management feature is enough for the management dashboard, none means the employee dashboard.
 *     The owner, admins and people with the manager role always have the management dashboard.
 *
 * Who may change it: the owner, admins and HR; and anyone given "Feature Access", but only up to what they have themselves.
 */
import { pool } from "../../db/connect.js";
import { CATALOG, DASHBOARD_GRANT, LEVELS, NOT_OFFERED } from "../../config/accessCatalog.js";
import { isWorking, workingSql } from "../org/activity.js";
import { PERSON_COLUMNS, PERSON_FROM, toPerson } from "../org/people.js";

export const fail = (status, message) => Object.assign(new Error(message), { status });
const RANK = { view: 1, edit: 2, full: 3 };
const KNOWN = new Set(CATALOG.flatMap((s) => s.grants));

const levelOf = (actions) => {
  const a = String(actions ?? "").split("-");
  if (a.includes("delete")) return "full";
  if (a.includes("create") || a.includes("update")) return "edit";
  return a.includes("read") ? "view" : null;
};
const isManagerRole = (roles) => roles.includes("manager");
const alwaysManages = (p) => p.is_owner || p.roles.includes("admin") || isManagerRole(p.roles);

/** The features this organization has, with the database ids of their permissions. */
async function catalogOf(orgId, conn) {
  const [rows] = await conn.query(
    `SELECT f.id AS feature_id, f.feature_val, f.feature_name, s.id AS sub_id, s.sub_feature_path, s.sub_feature_name
       FROM apt_org_sub_features_access o
       JOIN apt_sub_features s ON s.id = o.sub_feature_id
       JOIN apt_features f ON f.id = s.parent_feature_id
       JOIN apt_org_feature_access a ON a.org_id = o.org_id AND a.feature_id = f.id
      WHERE o.org_id = ? ORDER BY f.id, s.id`, [orgId]);
  const ids = new Map(rows.map((r) => [`${r.feature_val}/${r.sub_feature_path}`, { feature_id: r.feature_id, sub_id: r.sub_id }]));
  const more = rows.filter((r) => { const k = `${r.feature_val}/${r.sub_feature_path}`; return !KNOWN.has(k) && !NOT_OFFERED.has(k); })
    .map((r) => ({
      id: `extra-${r.sub_id}`, group: "More features", label: r.sub_feature_name, description: r.feature_name, needs: [],
      grants: [`${r.feature_val}/${r.sub_feature_path}`],
      ...(r.feature_val === "employee-self-service" ? { category: "employee", levels: ["full"] } : { category: "management", levels: ["view", "edit", "full"] }),
    }));
  return { ids, services: [...CATALOG, ...more].filter((s) => ids.has(s.grants[0])) };
}

/** Map of person -> Map of sub-feature id -> { on, access }. A permission whose parent feature is off counts as off. */
async function grantsOf(orgId, conn, userId = null) {
  const [rows] = await conn.query(
    `SELECT s.employee_id, s.sub_feature_id, s.feature_access, s.access_permission AS own, COALESCE(f.access_permission, 0) AS parent
       FROM org_employee_sub_features_access s
       LEFT JOIN org_employee_feature_access f ON f.employee_id = s.employee_id AND f.org_id = s.org_id AND f.feature_id = s.feature_id
      WHERE s.org_id = ? ${userId ? "AND s.employee_id = ?" : ""}`, userId ? [orgId, userId] : [orgId]);
  const people = new Map();
  for (const r of rows) {
    if (!people.has(r.employee_id)) people.set(r.employee_id, new Map());
    people.get(r.employee_id).set(r.sub_feature_id, { own: r.own === 1, on: r.own === 1 && r.parent === 1, access: r.feature_access });
  }
  return people;
}

/** { serviceId: level | null } for one person. */
function stateOf(person, grants, { ids, services }) {
  const full = person.is_owner || person.roles.includes("admin");
  return Object.fromEntries(services.map((s) => {
    const row = grants?.get(ids.get(s.grants[0]).sub_id);
    if (s.category === "employee") return [s.id, !row || row.own ? "full" : null];
    if (full) return [s.id, s.levels.at(-1)];
    const level = row?.on ? levelOf(row.access) : null;
    // a page that offers fewer choices shows the nearest one below; less than its lowest does not open it
    return [s.id, level && (s.levels.filter((l) => RANK[l] <= RANK[level]).at(-1) ?? null)];
  }));
}

const managementOn = (state, services) => services.filter((s) => s.category === "management" && state[s.id]);
const dashboardOf = (person, state, services) => (alwaysManages(person) || managementOn(state, services).length ? "management" : "employee");

const withRoles = (row) => ({ ...toPerson(row), roles: String(row.role_name ?? "").toLowerCase().split(",").map((r) => r.trim()).filter(Boolean) });
async function personOf(orgId, userId, conn) {
  const [[row]] = await conn.query(`SELECT ${PERSON_COLUMNS} ${PERSON_FROM} AND u.id = ?`, [orgId, userId]);
  return row ? withRoles(row) : null;
}

/** The signed-in person, and what they may do on the Feature Access page. */
async function actorOf(orgId, userId, conn, catalog) {
  const person = await personOf(orgId, userId, conn);
  if (!person) throw fail(403, "You are not an active member of this organization");
  const state = stateOf(person, (await grantsOf(orgId, conn, userId)).get(person.user_id), catalog);
  const full = person.is_owner || person.roles.includes("admin") || person.roles.includes("hr");
  return { user_id: person.user_id, name: person.user_name, full, state, can_view: full || Boolean(state["feature-access"] || state.dashboards), can_edit: full || state["feature-access"] === "edit" };
}

/** Why the actor may not change this person, or null. */
function lockOf(actor, person) {
  if (person.is_owner) return "The owner always has everything.";
  if (person.roles.includes("admin")) return "Admins always have everything.";
  if (person.user_id === actor.user_id) return "You cannot change your own access. Ask another admin or HR.";
  if (!actor.can_edit) return "You can look at this, but not change it.";
  if (!actor.full && person.roles.includes("hr")) return "Only an admin or HR can change someone in HR.";
  return null;
}

const present = (actor, person, grants, catalog) => {
  const services = stateOf(person, grants, catalog);
  return {
    user_id: person.user_id, user_name: person.user_name, user_image: person.user_image, designation: person.designation, department_name: person.department_name,
    role_name: person.role_name, services, dashboard: dashboardOf(person, services, catalog.services), always_management: alwaysManages(person), locked: lockOf(actor, person),
  };
};

/** Everything the page shows. */
export async function loadAccess(orgId, userId) {
  const conn = pool.promise();
  const catalog = await catalogOf(orgId, conn);
  const actor = await actorOf(orgId, userId, conn, catalog);
  if (!actor.can_view) throw fail(403, "You do not have access to Feature Access");
  const [[rows], grants] = await Promise.all([conn.query(`SELECT ${PERSON_COLUMNS} ${PERSON_FROM} AND ${workingSql("u.id", "om.org_id")} ORDER BY u.user_name, u.id`, [orgId]), grantsOf(orgId, conn)]);
  return {
    me: { user_id: actor.user_id, can_edit: actor.can_edit, /** null: may give everything */ may_give: actor.full ? null : actor.state },
    services: catalog.services.map(({ id, category, group, label, description, levels, needs, sensitive }) => ({ id, category, group, label, description, levels, needs: needs.filter((n) => catalog.services.some((s) => s.id === n)), sensitive: Boolean(sensitive) })),
    people: rows.map(withRoles).map((p) => present(actor, p, grants.get(p.user_id), catalog)),
  };
}

/** For the menus of the signed-in person: their dashboard, the employee features that are switched off for them, and (for the mobile app) the level of each management feature. */
export async function loadMyAccess(orgId, userId) {
  const conn = pool.promise();
  const catalog = await catalogOf(orgId, conn);
  const person = await personOf(orgId, userId, conn);
  if (!person) throw fail(403, "You are not an active member of this organization");
  const state = stateOf(person, (await grantsOf(orgId, conn, userId)).get(person.user_id), catalog);
  // the route guard lets the owner, admins and HR do everything inside a feature they have
  const full = person.is_owner || person.roles.includes("admin") || person.roles.includes("hr");
  const features = Object.fromEntries(managementOn(state, catalog.services).map((s) => [s.id, full ? s.levels.at(-1) : state[s.id]]));
  return { features, is_admin: person.is_owner || person.roles.includes("admin"), dashboard: dashboardOf(person, state, catalog.services), off: catalog.services.filter((s) => s.category === "employee" && !state[s.id] && !(s.id === "my-assets" && state["asset-management"])).map((s) => s.id) }; // both use one page
}

/** Adds what the changes bring with them: a page's needs go on with it, and a page goes off when something it needs does. */
export function settle(before, changes, services) {
  const byId = new Map(services.map((s) => [s.id, s]));
  const next = { ...before, ...changes };
  for (let again = true; again;) {
    again = false;
    for (const s of services) {
      if (!next[s.id]) continue;
      for (const id of s.needs) {
        if (next[id] || !byId.has(id)) continue;
        // switched off by this very change: the page that needs it goes too. Otherwise it is switched on.
        if (id in changes) next[s.id] = null;
        else next[id] = byId.get(id).levels.find((l) => RANK[l] >= RANK[next[s.id]]) ?? byId.get(id).levels.at(-1);
        again = true;
        break;
      }
    }
  }
  return next;
}

/** Changes one person's features and sets their dashboard to match. `changes`: { serviceId: "view" | "edit" | "full" | null }. */
export async function changeAccess(orgId, actorId, targetId, changes) {
  const target = Number(targetId);
  if (!Number.isInteger(target) || target < 1) throw fail(400, "Choose an employee");
  if (!changes || typeof changes !== "object" || Array.isArray(changes) || !Object.keys(changes).length) throw fail(400, "There is nothing to change");

  const conn = await pool.promise().getConnection();
  try {
    await conn.beginTransaction();
    // one change at a time per person
    await conn.query("SELECT user_id FROM apt_org_members WHERE org_id = ? AND user_id = ? FOR UPDATE", [orgId, target]);
    const catalog = await catalogOf(orgId, conn);
    const { ids, services } = catalog;
    const actor = await actorOf(orgId, actorId, conn, catalog);
    if (!actor.can_edit) throw fail(403, "You cannot change who can open which feature");
    const person = await personOf(orgId, target, conn);
    if (!person) throw fail(404, "This person is not an active member of your organization");
    if (!(await isWorking(orgId, target, conn))) throw fail(403, "This person is inactive, so their access cannot be changed");
    const locked = lockOf(actor, person);
    if (locked) throw fail(403, locked);

    const byId = new Map(services.map((s) => [s.id, s]));
    for (const [id, level] of Object.entries(changes)) {
      if (!byId.has(id)) throw fail(400, "One of these features does not exist any more. Refresh the page.");
      if (level !== null && !byId.get(id).levels.includes(level)) throw fail(400, `${byId.get(id).label} cannot be given that way`);
    }
    const before = stateOf(person, (await grantsOf(orgId, conn, target)).get(target), catalog);
    const after = settle(before, changes, services);
    const changed = services.filter((s) => after[s.id] !== before[s.id]);

    if (!actor.full) {
      const above = changed.find((s) => s.category === "management" && after[s.id] && RANK[after[s.id]] > (RANK[actor.state[s.id]] ?? 0));
      if (above) throw fail(403, `You can only give access you have yourself. You do not have this for ${above.label}.`);
    }

    // a permission can belong to more than one page: it stays as long as one of them is on
    const wanted = new Map();
    for (const key of new Set(changed.flatMap((s) => s.grants))) {
      if (!ids.has(key)) continue;
      const best = services.filter((s) => after[s.id] && s.grants.includes(key)).map((s) => after[s.id]).sort((a, b) => RANK[b] - RANK[a])[0];
      wanted.set(key, best ? LEVELS[best].join("-") : null);
    }
    const dashboard = dashboardOf(person, after, services);
    const management = dashboard === "management";
    if (ids.has(DASHBOARD_GRANT)) wanted.set(DASHBOARD_GRANT, management ? "read" : null);

    for (const [key, access] of wanted) {
      const { feature_id, sub_id } = ids.get(key);
      await conn.query(
        `INSERT INTO org_employee_sub_features_access (employee_id, org_id, feature_id, sub_feature_id, access_permission, feature_access) VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE org_id = VALUES(org_id), feature_id = VALUES(feature_id),
           feature_access = IF(? AND access_permission = 1 AND feature_access LIKE '%read%', feature_access, VALUES(feature_access)), access_permission = VALUES(access_permission)`,
        // someone who already has more on the dashboard home keeps it
        [target, orgId, feature_id, sub_id, access ? 1 : 0, access ?? "", key === DASHBOARD_GRANT && Boolean(access)]);
    }
    // the parent feature is on while one of its permissions is
    const parents = [...new Set([...wanted.keys()].map((k) => ids.get(k).feature_id))];
    if (parents.length) {
      const offered = [...ids].filter(([key]) => !NOT_OFFERED.has(key) || key === DASHBOARD_GRANT).map(([, v]) => v.sub_id);
      const [open] = await conn.query(
        "SELECT DISTINCT feature_id FROM org_employee_sub_features_access WHERE employee_id = ? AND org_id = ? AND access_permission = 1 AND feature_id IN (?) AND sub_feature_id IN (?)",
        [target, orgId, parents, offered]);
      const on = new Set(open.map((r) => r.feature_id));
      await conn.query(
        `INSERT INTO org_employee_feature_access (employee_id, org_id, feature_id, access_permission) VALUES ?
         ON DUPLICATE KEY UPDATE org_id = VALUES(org_id), access_permission = VALUES(access_permission)`,
        [parents.map((id) => [target, orgId, id, on.has(id) ? 1 : 0])]);
    }
    await conn.query(
      "INSERT INTO dashboard_management (employee_id, org_id, dashboard_type) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE dashboard_type = VALUES(dashboard_type)",
      [target, orgId, dashboard]);

    if (changed.length) {
      const words = changed.map((s) => `${s.label}: ${after[s.id] ? (s.levels.length > 1 ? after[s.id] : "on") : "off"}`).join(", ");
      await conn.query(
        "INSERT INTO management_activity_log (org_id, activity_type, activity_overview, performed_by, performed_by_name) VALUES (?, 'CHANGE_FEATURE_ACCESS', ?, ?, ?)",
        [orgId, `${person.user_name} (${target}) - ${words}. Dashboard: ${dashboard}`, actor.user_id, actor.name]);
    }
    const saved = present(actor, person, (await grantsOf(orgId, conn, target)).get(target), catalog);
    await conn.commit();
    return saved;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}
