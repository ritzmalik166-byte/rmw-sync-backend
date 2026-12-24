/**
 * Assets page: what an employee holds, handovers from and to them, and their tickets (repair, replacement, new item, question).
 * An employee only ever sees and changes their own; HR, admins and the owner see the whole organization;
 * a team lead sees the assets of their team, the tickets sent to them and the requests they made.
 */
import { hasFeatureGrant } from "../helper/feature_grant.js";
import { isAssetManager, listAssetManagers } from "../helper/asset_access.js";
import { ASSET_TYPES } from "../db/ensureAssetSchema.js";
import {
  activePerson, assignItem, closeAssignment, createItem, dt, fail, HELD, kindOf, logActivity, notifyAsset, notifyReceiver, openHandover, readDueAt, registerAssignment, text,
} from "../services/assets/register.js";
import { pool } from "../db/connect.js";
import uploadToCloudinary, { destroyFromCloudinary } from "../config/cloudinary.js";

const db = () => pool.promise();
export const handle = (name, fn) => async (req, res) => {
  try {
    return res.json({ success: true, data: await fn(req) });
  } catch (err) {
    if (!err.status) console.error(`${name}:`, err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Something went wrong. Please try again." });
  }
};

export async function transaction(fn) {
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** { management: owner/admin/hr, senior: owner/admin/hr role used to let HR itself write to an admin } */
async function roleOf(conn, orgId, userId) {
  const [rows] = await conn.query(
    `SELECT LOWER(r.role_name) AS role FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
     WHERE ur.user_id = ? AND ur.org_id = ?`, [userId, orgId]);
  const [[owner]] = await conn.query("SELECT id FROM apt_organizations WHERE id = ? AND owner_id = ?", [orgId, userId]);
  return { management: Boolean(owner) || rows.some((r) => r.role === "admin" || r.role === "hr") || await hasFeatureGrant(orgId, userId, "employee-assets-management", "update", conn) || await isAssetManager(orgId, userId, conn) };
}

/** The people in the departments someone manages and the teams they lead. */
const TEAM_OF = "SELECT tm.user_id FROM org_reporting_lines tm WHERE tm.manager_id = ? AND tm.org_id = ?";

/** Asset managers, reporting managers and HR. Only HR and admins themselves may also write to an admin. */
async function reviewersFor(conn, orgId, userId, management) {
  const assetManagers = await listAssetManagers(conn, orgId);
  const [rows] = await conn.query(
    `SELECT u.id AS reviewer_id, u.user_name AS reviewer_name, u.user_image AS reviewer_image, x.role
     FROM (
       SELECT id AS user_id, 'asset_manager' AS role, 0 AS sort FROM apt_users WHERE id IN (?)
       UNION
       SELECT DISTINCT manager_id AS user_id, 'reporting_manager' AS role, 1 AS sort FROM org_reporting_lines
        WHERE user_id = ? AND org_id = ? AND is_reporting = 1
       UNION
       SELECT DISTINCT ur.user_id, LOWER(r.role_name), 2 FROM apt_user_roles ur
         JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
        WHERE ur.org_id = ? AND LOWER(r.role_name) IN (?)
     ) x
     JOIN apt_users u ON u.id = x.user_id
     JOIN apt_org_members om ON om.user_id = u.id AND om.org_id = ? AND om.is_active = 1
     WHERE u.id <> ? ORDER BY x.sort, u.user_name`,
    [assetManagers.length ? assetManagers : [0], userId, orgId, orgId, management ? ["hr", "admin"] : ["hr"], orgId, userId]);
  const seen = new Set();
  return rows.filter((r) => !seen.has(r.reviewer_id) && seen.add(r.reviewer_id));
}

export const ASSET_SQL = `
  SELECT a.id, a.employee_id, e.user_name AS employee_name, a.asset_name, a.asset_summary, a.asset_type, a.serial_number, a.asset_condition,
         a.asset_image_url, a.asset_status, a.is_returned, ${dt("COALESCE(a.handover_date_time, a.created_at)", "assigned_at")},
         ${dt("a.returned_at")}, g.user_name AS given_by_name, g.user_image AS given_by_image, rt.user_name AS returned_to_name
  FROM employee_assets a
  JOIN apt_users e ON e.id = a.employee_id
  LEFT JOIN apt_users g ON g.id = a.asset_given_by_id
  LEFT JOIN apt_users rt ON rt.id = a.returned_to_id`;

// An asset can also be taken back from the exit screens, which closes whatever was still open for it here.
export const REQUEST_SQL = `
  SELECT r.id, r.asset_id, r.employee_id, e.user_name AS employee_name, a.asset_name, a.asset_type, a.asset_image_url, a.serial_number,
         r.requested_by, b.user_name AS requested_by_name, b.user_image AS requested_by_image, r.receiver_id, rc.user_name AS receiver_name, r.purpose, r.reason, ${dt("r.due_at")},
         IF(r.status IN ('pending','handed_over') AND a.is_returned = 1, 'completed', r.status) AS status,
         r.employee_note, ${dt("r.handed_over_at")}, r.received_condition, r.closing_note, ${dt("r.closed_at")}, ${dt("r.created_at")}
  FROM asset_handover_requests r
  JOIN employee_assets a ON a.id = r.asset_id
  JOIN apt_users e ON e.id = r.employee_id
  JOIN apt_users b ON b.id = r.requested_by
  LEFT JOIN apt_users rc ON rc.id = r.receiver_id`;

export const TICKET_SQL = `
  SELECT t.id, t.asset_id, t.employee_id, e.user_name AS employee_name, a.asset_name, a.asset_type, a.asset_image_url, a.serial_number,
         t.need, t.wanted_type, t.problem, t.urgent, t.description, t.photo_url, t.reviewer_id, v.user_name AS reviewer_name, t.reviewer_role,
         IF(t.status IN ('open','in_progress') AND a.is_returned = 1, 'cancelled', t.status) AS status,
         t.response_note, p.user_name AS responded_by_name, ${dt("t.responded_at")}, n.asset_name AS new_asset_name, ${dt("t.created_at")}
  FROM asset_tickets t
  LEFT JOIN employee_assets a ON a.id = t.asset_id
  JOIN apt_users e ON e.id = t.employee_id
  JOIN apt_users v ON v.id = t.reviewer_id
  LEFT JOIN apt_users p ON p.id = t.responded_by
  LEFT JOIN employee_assets n ON n.id = t.new_asset_id`;

export const EXIT_SQL = `
  SELECT h.id, h.employee_id, e.user_name AS employee_name, h.asset_id, a.asset_name, a.asset_type, a.asset_image_url, h.custom_task_name,
         h.handover_status, h.remarks, ${dt("h.handover_date")}, h.employee_exit_process_id, m.user_name AS manager_name
  FROM handover_query h
  JOIN apt_users e ON e.id = h.employee_id
  JOIN apt_users m ON m.id = h.manager_id
  LEFT JOIN employee_assets a ON a.id = h.asset_id AND a.org_id = h.org_id`;

/** Adds the replies to each ticket. */
export async function withMessages(conn, tickets) {
  if (!tickets.length) return tickets;
  const [rows] = await conn.query(
    `SELECT m.id, m.ticket_id, m.author_id, u.user_name AS author_name, m.message, ${dt("m.created_at")}
     FROM asset_ticket_messages m JOIN apt_users u ON u.id = m.author_id WHERE m.ticket_id IN (?) ORDER BY m.id`, [tickets.map((t) => t.id)]);
  return tickets.map((t) => ({ ...t, messages: rows.filter((m) => m.ticket_id === t.id) }));
}

/** GET /api/employee-assets/portal/overview */
export const getAssetsOverview = handle("getAssetsOverview", async (req) => {
  const orgId = req.org_id, me = Number(req.user.user_id);
  const { management } = await roleOf(db(), orgId, me);
  const [team] = management ? [[]] : await db().query(TEAM_OF, [me, orgId]);
  const mine = (sql, order) => db().query(`${sql} ${order}`, [orgId, me]).then(([rows]) => rows);
  const [assets, requests, receiving, tickets, reviewers, exits] = await Promise.all([
    mine(`${ASSET_SQL} WHERE a.org_id = ? AND a.employee_id = ?`, "ORDER BY a.is_returned, assigned_at DESC, a.id DESC"),
    mine(`${REQUEST_SQL} WHERE r.org_id = ? AND r.employee_id = ?`, "ORDER BY r.id DESC LIMIT 100"),
    mine(`${REQUEST_SQL} WHERE r.org_id = ? AND r.receiver_id = ? AND r.status IN ('pending','handed_over') AND a.is_returned = 0`, "ORDER BY r.due_at LIMIT 100"),
    mine(`${TICKET_SQL} WHERE t.org_id = ? AND t.employee_id = ?`, "ORDER BY t.id DESC LIMIT 100").then((rows) => withMessages(db(), rows)),
    reviewersFor(db(), orgId, me, management),
    mine(`${EXIT_SQL} WHERE h.org_id = ? AND h.manager_id = ?`, "ORDER BY h.id DESC LIMIT 200"),
  ]);
  const base = { me, assets, requests, receiving, tickets, reviewers };
  const [sentToMe] = await db().query("SELECT id FROM asset_tickets WHERE org_id = ? AND reviewer_id = ? LIMIT 1", [orgId, me]);
  if (!management && !team.length && !exits.length && !sentToMe.length) return { ...base, manage: null };

  const teamIds = team.map((t) => t.user_id);
  const [[teamAssets], [allTickets], [allRequests]] = await Promise.all([
    management
      ? db().query(`${ASSET_SQL} WHERE a.org_id = ? AND a.employee_id <> ? AND ${HELD} ORDER BY e.user_name, a.asset_name`, [orgId, me])
      : teamIds.length
        ? db().query(`${ASSET_SQL} WHERE a.org_id = ? AND a.employee_id <> ? AND ${HELD} AND a.employee_id IN (?) ORDER BY e.user_name, a.asset_name`, [orgId, me, teamIds])
        : [[]],
    db().query(`${TICKET_SQL} WHERE t.org_id = ? AND t.employee_id <> ? AND (t.reviewer_id = ? OR ?) ORDER BY t.urgent DESC, t.id DESC LIMIT 300`, [orgId, me, me, management]),
    db().query(`${REQUEST_SQL} WHERE r.org_id = ? AND r.employee_id <> ? AND (r.requested_by = ? OR ?) ORDER BY r.id DESC LIMIT 300`, [orgId, me, me, management]),
  ]);
  return { ...base, manage: { can_request: management || teamIds.length > 0, assets: teamAssets, tickets: await withMessages(db(), allTickets), requests: allRequests, exits } };
});

const ASKED = { repair: "a repair", replacement: "a replacement", new_asset: "something new", question: "an answer" };
const PROBLEMS = ["not_working", "damaged", "slow", "battery", "missing_part", "lost", "other"];

/** POST /api/employee-assets/portal/tickets (multipart, optional `photo`). Repair and replacement: the holder of the asset only */
export const createAssetTicket = handle("createAssetTicket", async (req) => {
  const orgId = req.org_id, me = Number(req.user.user_id), b = req.body ?? {};
  if (!Object.hasOwn(ASKED, b.need ?? "")) throw fail(400, "Choose what you need");
  const broken = b.need === "repair" || b.need === "replacement";
  const problem = broken ? b.problem : "other";
  if (!PROBLEMS.includes(problem)) throw fail(400, "Choose what is wrong");
  const wanted = b.need === "new_asset" ? String(b.wanted_type ?? "") : null;
  if (wanted !== null && !ASSET_TYPES.includes(wanted)) throw fail(400, "Choose what you need");
  const description = text(b.description, 1000, "Description");
  if (req.file && !req.file.mimetype.startsWith("image/")) throw fail(400, "The photo must be a PNG, JPG or WebP image");

  const { management } = await roleOf(db(), orgId, me);
  const reviewer = (await reviewersFor(db(), orgId, me, management)).find((r) => r.reviewer_id === Number(b.reviewer_id));
  if (!reviewer) throw fail(400, "Choose who should get this request");

  // checked before the upload too, so a refused request leaves no file behind
  const check = async (conn, lock) => {
    if (b.need === "new_asset" || (b.need === "question" && !b.asset_id)) return { id: null, asset_name: null };
    const [[asset]] = await conn.query(`SELECT a.id, a.asset_name FROM employee_assets a WHERE a.id = ? AND a.org_id = ? AND a.employee_id = ? AND ${HELD} ${lock}`, [Number(b.asset_id), orgId, me]);
    if (!asset) throw fail(404, "This asset is not assigned to you");
    if (!broken) return asset;
    const [[open]] = await conn.query("SELECT id FROM asset_tickets WHERE asset_id = ? AND need IN ('repair','replacement') AND status IN ('open','in_progress') LIMIT 1", [asset.id]);
    if (open) throw fail(409, "You already have an open request for this asset");
    const [[leaving]] = await conn.query("SELECT id FROM asset_handover_requests WHERE asset_id = ? AND status IN ('pending','handed_over') LIMIT 1", [asset.id]);
    if (leaving) throw fail(409, "This asset is being handed over, so a new request is not possible");
    return asset;
  };
  await check(db(), "");
  const photo = req.file ? await uploadToCloudinary(req.file.buffer, "asset_tickets", "image") : null;
  try {
    return await transaction(async (conn) => {
      const asset = await check(conn, "FOR UPDATE");
      const urgent = b.urgent === "1" || b.urgent === 1 || b.urgent === true || b.urgent === "true";
      const [{ insertId }] = await conn.query(
        `INSERT INTO asset_tickets (org_id, asset_id, employee_id, need, wanted_type, problem, urgent, description, photo_url, reviewer_id, reviewer_role)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [orgId, asset.id, me, b.need, wanted, problem, urgent, description, photo?.secure_url ?? null, reviewer.reviewer_id, reviewer.role]);
      const [[who]] = await conn.query("SELECT user_name FROM apt_users WHERE id = ?", [me]);
      const about = asset.asset_name ?? (wanted ? wanted.replace("_", " ") : null);
      // whoever runs Asset Management hears about every ticket, not only those sent to them
      for (const id of new Set([reviewer.reviewer_id, ...await listAssetManagers(conn, orgId)])) {
        if (id !== me) await notifyAsset(conn, orgId, id, { type: "asset_manage", key: `asset-ticket:${insertId}`, title: `${who.user_name} asked for ${ASKED[b.need]}`, body: [about, description].filter(Boolean).join(": ") });
      }
      await logActivity(conn, me, me, orgId, "CREATE_ASSET_TICKET", { id: insertId, asset_id: asset.id, need: b.need, reviewer_id: reviewer.reviewer_id }, `Asked for ${ASKED[b.need]}${asset.asset_name ? `: ${asset.asset_name}` : ""}`);
      return { id: insertId };
    });
  } catch (err) {
    if (photo) await destroyFromCloudinary(photo.public_id, "image").catch(() => {});
    throw err;
  }
});

/** PATCH /api/employee-assets/portal/tickets/:id { action: reply | cancel | start | resolve | reject, note, company_asset_id or new_asset_name, new_serial_number } */
export const updateAssetTicket = handle("updateAssetTicket", async (req) => {
  const orgId = req.org_id, me = Number(req.user.user_id), b = req.body ?? {};
  if (!["reply", "cancel", "start", "resolve", "reject"].includes(b.action)) throw fail(400, "Unknown action");
  return transaction(async (conn) => {
    const [[t]] = await conn.query("SELECT * FROM asset_tickets WHERE id = ? AND org_id = ? FOR UPDATE", [Number(req.params.id), orgId]);
    if (!t) throw fail(404, "Request not found");
    const { management } = await roleOf(conn, orgId, me);
    const handler = t.employee_id !== me && (t.reviewer_id === me || management);
    const allowed = b.action === "cancel" ? t.employee_id === me : handler || (b.action === "reply" && t.employee_id === me);
    if (!allowed) throw fail(403, "You cannot change this request");
    if (!["open", "in_progress"].includes(t.status)) throw fail(409, "This request is already closed");
    if (b.action === "start" && t.status !== "open") throw fail(409, "Work on this request has already started");
    const [[asset]] = t.asset_id ? await conn.query("SELECT * FROM employee_assets WHERE id = ? FOR UPDATE", [t.asset_id]) : [[null]];
    if (asset?.is_returned) throw fail(409, "This asset has already been returned");
    const key = `asset-ticket:${t.id}`;

    if (b.action === "reply") {
      const message = text(b.note, 1000, "A message");
      await conn.query("INSERT INTO asset_ticket_messages (org_id, ticket_id, author_id, message) VALUES (?, ?, ?, ?)", [orgId, t.id, me, message]);
      const [[who]] = await conn.query("SELECT user_name FROM apt_users WHERE id = ?", [me]);
      const note = { key, title: `${who.user_name} replied`, body: [asset?.asset_name, message].filter(Boolean).join(": ") };
      if (handler) await notifyAsset(conn, orgId, t.employee_id, note);
      else for (const id of new Set([t.reviewer_id, ...await listAssetManagers(conn, orgId)])) if (id !== me) await notifyAsset(conn, orgId, id, { ...note, type: "asset_manage" });
      return { id: t.id, status: t.status };
    }

    if (b.action === "cancel") {
      await conn.query("UPDATE asset_tickets SET status = 'cancelled' WHERE id = ?", [t.id]);
      await conn.query("DELETE FROM portal_notifications WHERE org_id = ? AND user_id <> ? AND dedupe_key = ?", [orgId, me, key]);
      return { id: t.id, status: "cancelled" };
    }

    const answer = b.action === "resolve" && t.need === "question";
    const note = text(b.note, 500, b.action === "reject" ? "A reason" : answer ? "An answer" : "Note", b.action === "reject" || answer);
    const status = { start: "in_progress", resolve: "resolved", reject: "rejected" }[b.action];
    let newId = null, newName = null;
    if (b.action === "resolve" && (t.need === "replacement" || t.need === "new_asset")) {
      // from the company's stock, or something that is added to the register now
      let itemId = Number(b.company_asset_id) || null;
      if (!itemId) {
        const type = asset?.asset_type ?? t.wanted_type;
        itemId = await createItem(conn, orgId, me, {
          asset_kind: kindOf(type), asset_type: type, asset_name: text(b.new_asset_name, 250, "The new asset's name"), serial_number: text(b.new_serial_number, 120, "Serial number", false),
          asset_condition: "new", notes: asset ? `Replacement for ${asset.asset_name}`.slice(0, 600) : null,
        });
      }
      if (asset) {
        await registerAssignment(conn, asset.id);
        await conn.query("UPDATE employee_assets SET asset_status = ?, is_returned = 1, returned_to_id = ?, returned_at = NOW() WHERE id = ?", [t.problem === "lost" ? "lost" : "damaged", me, asset.id]);
        await conn.query("UPDATE asset_handover_requests SET status = 'cancelled', closing_note = 'Replaced by a new asset', closed_by = ?, closed_at = NOW() WHERE asset_id = ? AND status IN ('pending','handed_over')", [me, asset.id]);
        await conn.query("UPDATE asset_tickets SET status = 'cancelled', response_note = 'The asset was replaced' WHERE asset_id = ? AND id <> ? AND status IN ('open','in_progress')", [asset.id, t.id]);
      }
      await activePerson(conn, orgId, t.employee_id);
      newId = await assignItem(conn, orgId, me, itemId, t.employee_id, { notify: false });
      [[{ asset_name: newName }]] = await conn.query("SELECT asset_name FROM employee_assets WHERE id = ?", [newId]);
    }
    await conn.query("UPDATE asset_tickets SET status = ?, response_note = COALESCE(?, response_note), responded_by = ?, responded_at = NOW(), new_asset_id = ? WHERE id = ?", [status, note, me, newId, t.id]);
    const word = { repair: "repair request", replacement: "replacement request", new_asset: "request", question: "question" }[t.need];
    const done = { repair: "Your asset problem is solved", replacement: "Your replacement is ready", new_asset: `${newName} is assigned to you`, question: "Your question is answered" }[t.need];
    const title = { start: `Your ${word} is accepted`, resolve: done, reject: `Your ${word} was declined` }[b.action];
    const about = newName && asset ? `${newName} replaces ${asset.asset_name}.` : asset ? `${asset.asset_name}.` : null;
    await notifyAsset(conn, orgId, t.employee_id, { key, title, body: [about, note].filter(Boolean).join(" ") || "See your Assets page." });
    await logActivity(conn, me, t.employee_id, orgId, "UPDATE_ASSET_TICKET", { id: t.id, status, new_asset_id: newId }, title);
    return { id: t.id, status, new_asset_id: newId };
  });
});

/** POST /api/employee-assets/portal/requests { asset_id, reason, due_at }: HR / admin for anyone, a team lead for their team */
export const createHandoverRequest = handle("createHandoverRequest", async (req) => {
  const orgId = req.org_id, me = Number(req.user.user_id), b = req.body ?? {};
  const reason = text(b.reason, 500, "Reason");
  const dueAt = readDueAt(b.due_at);
  return transaction(async (conn) => {
    const [[asset]] = await conn.query(`SELECT a.id, a.asset_name, a.employee_id FROM employee_assets a WHERE a.id = ? AND a.org_id = ? AND ${HELD} FOR UPDATE`, [Number(b.asset_id), orgId]);
    if (!asset) throw fail(404, "This asset is not in use any more");
    if (asset.employee_id === me) throw fail(400, "You cannot ask yourself for a handover");
    const { management } = await roleOf(conn, orgId, me);
    if (!management) {
      const [team] = await conn.query(`${TEAM_OF} AND tm.user_id = ? LIMIT 1`, [me, orgId, asset.employee_id]);
      if (!team.length) throw fail(403, "You can only ask your own team for a handover");
    }
    return { id: await openHandover(conn, orgId, me, asset, { reason, dueAt }) };
  });
});

/** PATCH /api/employee-assets/portal/requests/:id { action, note, condition, receiver_id, purpose }
 *  hand_over: the employee · receive: management or the colleague taking over · cancel, assign: management */
export const updateHandoverRequest = handle("updateHandoverRequest", async (req) => {
  const orgId = req.org_id, me = Number(req.user.user_id), b = req.body ?? {};
  if (!["hand_over", "receive", "cancel", "assign"].includes(b.action)) throw fail(400, "Unknown action");
  const note = text(b.note, 500, "Note", false);
  return transaction(async (conn) => {
    const [[r]] = await conn.query("SELECT * FROM asset_handover_requests WHERE id = ? AND org_id = ? FOR UPDATE", [Number(req.params.id), orgId]);
    if (!r) throw fail(404, "Request not found");
    const { management } = await roleOf(conn, orgId, me);
    const allowed = b.action === "hand_over" ? r.employee_id === me
      : b.action === "assign" ? management
        : r.employee_id !== me && (r.requested_by === me || management || (b.action === "receive" && r.receiver_id === me));
    if (!allowed) throw fail(403, "You cannot change this request");
    if (!["pending", "handed_over"].includes(r.status)) throw fail(409, "This request is already closed");
    const [[asset]] = await conn.query("SELECT * FROM employee_assets WHERE id = ? FOR UPDATE", [r.asset_id]);
    if (asset.is_returned) throw fail(409, "This asset has already been returned");
    const [[who]] = await conn.query("SELECT user_name FROM apt_users WHERE id = ?", [me]);
    const key = `asset-handover:${r.id}`;

    if (b.action === "hand_over") {
      if (r.status !== "pending") throw fail(409, "You have already handed this over");
      await conn.query("UPDATE asset_handover_requests SET status = 'handed_over', employee_note = ?, handed_over_at = NOW() WHERE id = ?", [note, r.id]);
      const handed = { title: `${who.user_name} handed over ${asset.asset_name}`, body: note ?? "Please confirm that you have received it." };
      if (r.receiver_id) await notifyAsset(conn, orgId, r.receiver_id, { key: `asset-receive:${r.id}`, ...handed });
      if (r.requested_by !== r.receiver_id) await notifyAsset(conn, orgId, r.requested_by, { type: "asset_manage", key, ...handed, ...(r.receiver_id ? { body: note ?? "Waiting for the colleague taking it over to confirm." } : {}) });
      return { id: r.id, status: "handed_over" };
    }
    const dropReceiver = () => conn.query("DELETE FROM portal_notifications WHERE org_id = ? AND dedupe_key = ?", [orgId, `asset-receive:${r.id}`]);
    if (b.action === "assign") {
      const purpose = b.purpose === "transfer" ? "transfer" : "return";
      const receiver = b.receiver_id ? await activePerson(conn, orgId, b.receiver_id) : null;
      if (receiver?.id === r.employee_id) throw fail(400, "The person taking over must be someone else");
      if (purpose === "transfer" && !receiver) throw fail(400, "Choose who takes the asset over");
      await dropReceiver();
      await conn.query("UPDATE asset_handover_requests SET receiver_id = ?, purpose = ? WHERE id = ?", [receiver?.id ?? null, purpose, r.id]);
      if (receiver) await notifyReceiver(conn, orgId, receiver.id, r.id, asset, purpose, r.reason);
      if (r.status === "pending") await notifyAsset(conn, orgId, r.employee_id, { key, title: `Please hand over ${asset.asset_name}${receiver ? ` to ${receiver.name}` : ""}`, body: r.reason });
      await logActivity(conn, me, r.employee_id, orgId, "ASSIGN_ASSET_HANDOVER", { id: r.id, receiver_id: receiver?.id ?? null, purpose }, `Handover of ${asset.asset_name} given to ${receiver?.name ?? "the asset team"}`);
      return { id: r.id, status: r.status };
    }
    if (b.action === "cancel") {
      await dropReceiver();
      await conn.query("UPDATE asset_handover_requests SET status = 'cancelled', closing_note = ?, closed_by = ?, closed_at = NOW() WHERE id = ?", [note, me, r.id]);
      await notifyAsset(conn, orgId, r.employee_id, { key, title: `You can keep ${asset.asset_name}`, body: note ?? "The handover request was cancelled." });
      return { id: r.id, status: "cancelled" };
    }
    if (!["good", "damaged", "missing"].includes(b.condition)) throw fail(400, "Choose the condition you received it in");
    // a damaged or missing asset does not go to the colleague; it goes to repair or is recorded as lost
    const moves = r.purpose === "transfer" && b.condition === "good";
    if (moves) await activePerson(conn, orgId, r.receiver_id, "The colleague taking over is not active any more. Choose someone else");
    const itemId = await registerAssignment(conn, asset.id) ?? asset.company_asset_id;
    await closeAssignment(conn, asset.id, b.condition, moves ? r.receiver_id : me);
    const newId = moves ? await assignItem(conn, orgId, r.requested_by, itemId, r.receiver_id, { notify: r.receiver_id !== me }) : null;
    await dropReceiver();
    await conn.query("UPDATE asset_handover_requests SET status = 'completed', received_condition = ?, closing_note = ?, closed_by = ?, closed_at = NOW(), new_asset_id = ? WHERE id = ?", [b.condition, note, me, newId, r.id]);
    if (r.requested_by !== me) await notifyAsset(conn, orgId, r.requested_by, { type: "asset_manage", key, title: `${who.user_name} took over ${asset.asset_name}`, body: note ?? `Recorded as ${b.condition === "good" ? "in good condition" : b.condition}.` });
    await notifyAsset(conn, orgId, r.employee_id, { key, title: `Handover complete: ${asset.asset_name}`, body: [`${who.user_name} recorded it as ${{ good: "received in good condition", damaged: "received damaged", missing: "missing" }[b.condition]}.`, note].filter(Boolean).join(" ") });
    await logActivity(conn, me, r.employee_id, orgId, "COMPLETE_ASSET_HANDOVER", { id: r.id, asset_id: asset.id, condition: b.condition }, `Received ${asset.asset_name}`);
    return { id: r.id, status: "completed" };
  });
});
