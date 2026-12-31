/** Documents asked from employees with a deadline: who is asked, what they uploaded, and who is told. */
import { pool } from "../../db/connect.js";
import { checkNumber, typeOf } from "./types.js";

const db = () => pool.promise();
export const fail = (status, message) => Object.assign(new Error(message), { status });
const ZONE = "Asia/Kolkata";
const when = (d) => new Date(d).toLocaleString("en-IN", { timeZone: ZONE, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const text = (v, max) => String(v ?? "").trim().slice(0, max) || null;
const MAX_PEOPLE = 600;
const YEAR = 366 * 86_400_000;

async function inTransaction(work) {
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (e) {
    await conn.rollback().catch(() => undefined);
    throw e;
  } finally { conn.release(); }
}

function dueDate(value) {
  const due = new Date(value ?? "");
  if (Number.isNaN(due.getTime())) throw fail(400, "Choose the last date and time.");
  if (due.getTime() < Date.now() + 60_000) throw fail(400, "The last date must be in the future.");
  if (due.getTime() > Date.now() + YEAR) throw fail(400, "The last date can be at most one year from now.");
  due.setMilliseconds(0);
  return due;
}

// ---------------------------------------------------------------- who is told

/** Everybody who can open the document requests: the owner, admins, HR, and people with "All employees". The same people the routes let in. */
async function managers(orgId, conn) {
  const [rows] = await conn.query(
    `SELECT om.user_id FROM apt_org_members om JOIN apt_organizations o ON o.id = om.org_id
      WHERE om.org_id = ? AND om.is_active = 1 AND (
        o.owner_id = om.user_id
        OR EXISTS (SELECT 1 FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id AND r.org_id = ur.org_id
                    WHERE ur.user_id = om.user_id AND ur.org_id = om.org_id AND LOWER(r.role_name) IN ('admin', 'hr'))
        OR EXISTS (SELECT 1 FROM org_employee_feature_access f JOIN apt_features af ON af.id = f.feature_id
                    JOIN org_employee_sub_features_access s ON s.employee_id = f.employee_id AND s.feature_id = f.feature_id AND s.org_id = f.org_id
                    JOIN apt_sub_features sf ON sf.id = s.sub_feature_id
                    WHERE f.employee_id = om.user_id AND f.org_id = om.org_id AND f.access_permission = 1 AND s.access_permission = 1
                      AND af.feature_val = 'employee-management' AND sf.sub_feature_path = 'manage-employee' AND s.feature_access LIKE '%read%'))`, [orgId]);
  return rows.map((r) => Number(r.user_id));
}

/** One line in the bell. The same `key` never reaches a person twice. */
async function tell(conn, orgId, userIds, type, title, body, key) {
  for (const id of new Set(userIds)) {
    await conn.query("INSERT IGNORE INTO portal_notifications (org_id, user_id, type, title, body, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)",
      [orgId, id, type, title.slice(0, 200), body.slice(0, 600), key]);
  }
}
const tellManagers = async (conn, orgId, except, ...message) => tell(conn, orgId, (await managers(orgId, conn)).filter((id) => id !== Number(except)), "document_manage", ...message);

const log = (conn, actor, user, orgId, action, value, reason) => conn.query(
  "INSERT INTO apt_user_activity_logs (performed_by, affected_user_id, action_type, old_value, new_value, action_reason, org_id) VALUES (?, ?, ?, NULL, ?, ?, ?)",
  [actor, user, action, JSON.stringify(value), reason, orgId]);

// ---------------------------------------------------------------- reading

const SELECT = `SELECT r.id, r.user_id, r.note, r.due_at, r.status, r.created_at, r.done_at,
    u.user_name, u.user_image, u.user_phone, om.emp_code, om.is_active, b.user_name AS requested_by_name
  FROM document_requests r JOIN apt_users u ON u.id = r.user_id
  LEFT JOIN apt_org_members om ON om.user_id = r.user_id AND om.org_id = r.org_id
  LEFT JOIN apt_users b ON b.id = r.requested_by`;

async function withItems(rows) {
  if (!rows.length) return [];
  const [items] = await db().query(
    `SELECT id, request_id, doc_type, label, status, document_number, name_on_document, details, reason, uploaded_at
       FROM document_request_items WHERE request_id IN (?) ORDER BY id`, [rows.map((r) => r.id)]);
  const [files] = items.length ? await db().query(
    `SELECT f.item_id, f.field, d.doc_url, d.document_name FROM document_request_files f JOIN user_docs d ON d.id = f.user_doc_id WHERE f.item_id IN (?)`, [items.map((i) => i.id)]) : [[]];
  return rows.map((r) => ({
    ...r,
    items: items.filter((i) => i.request_id === r.id).map((i) => {
      const type = typeOf(i.doc_type);
      return {
        ...i, late: Boolean(i.uploaded_at && i.uploaded_at > r.due_at), fields: type?.files ?? [], number: type?.number ?? null,
        files: files.filter((f) => f.item_id === i.id).map((f) => ({ field: f.field, label: type?.files.find((x) => x.field === f.field)?.label ?? "File", url: f.doc_url, name: f.document_name })),
      };
    }),
  }));
}

/** The person's own requests that still need something. */
export async function listMine(orgId, userId) {
  const [rows] = await db().query(`${SELECT} WHERE r.org_id = ? AND r.user_id = ? AND r.status = 'open' ORDER BY r.due_at, r.id`, [orgId, userId]);
  return withItems(rows);
}
/** For management: everything open, and the newest 200 finished ones. */
export async function listAll(orgId) {
  const [open] = await db().query(`${SELECT} WHERE r.org_id = ? AND r.status = 'open' ORDER BY r.due_at, r.id`, [orgId]);
  const [closed] = await db().query(`${SELECT} WHERE r.org_id = ? AND r.status <> 'open' ORDER BY r.id DESC LIMIT 200`, [orgId]);
  return withItems([...open, ...closed]);
}

// ---------------------------------------------------------------- management

/** Asks each person for these documents. Documents that are already asked for, and with `skipExisting` those on file, are left out. */
export async function createRequests({ orgId, actorId, userIds, documents, otherLabel, dueAt, note, skipExisting }) {
  const ids = [...new Set((Array.isArray(userIds) ? userIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) throw fail(400, "Choose at least one employee.");
  if (ids.length > MAX_PEOPLE) throw fail(400, `Choose up to ${MAX_PEOPLE} employees at a time.`);
  const types = [...new Set(Array.isArray(documents) ? documents : [])].map(typeOf);
  if (!types.length || types.some((t) => !t)) throw fail(400, "Choose at least one document.");
  const other = text(otherLabel, 100);
  if (types.some((t) => t.id === "other") && !other) throw fail(400, "Write the name of the other document.");
  const due = dueDate(dueAt);

  return inTransaction(async (conn) => {
    // the lock keeps two people from asking for the same document at the same moment
    const [people] = await conn.query("SELECT om.user_id, u.user_name FROM apt_org_members om JOIN apt_users u ON u.id = om.user_id WHERE om.org_id = ? AND om.is_active = 1 AND om.user_id IN (?) ORDER BY om.user_id FOR UPDATE", [orgId, ids]);
    if (people.length !== ids.length) throw fail(404, "Some of these people are not active in your organization.");
    const [asked] = await conn.query("SELECT r.user_id, i.doc_type FROM document_requests r JOIN document_request_items i ON i.request_id = r.id WHERE r.org_id = ? AND r.status = 'open' AND i.status <> 'uploaded' AND r.user_id IN (?)", [orgId, ids]);
    const [onFile] = skipExisting ? await conn.query("SELECT DISTINCT user_id, document_type FROM user_docs WHERE org_id = ? AND user_id IN (?)", [orgId, ids]) : [[]];
    const waiting = new Set(asked.map((a) => `${a.user_id}:${a.doc_type}`)), has = new Set(onFile.map((f) => `${f.user_id}:${f.document_type}`));
    const created = [], skipped = [];
    for (const p of people) {
      const wanted = types.filter((t) => !waiting.has(`${p.user_id}:${t.id}`) && !(skipExisting && t.id !== "other" && t.files.every((f) => has.has(`${p.user_id}:${f.field}`))));
      if (!wanted.length) { skipped.push(p.user_name); continue; }
      const [{ insertId }] = await conn.query("INSERT INTO document_requests (org_id, user_id, requested_by, note, due_at) VALUES (?, ?, ?, ?, ?)", [orgId, p.user_id, actorId, text(note, 500), due]);
      const names = wanted.map((t) => (t.id === "other" ? other : t.label));
      await conn.query("INSERT INTO document_request_items (request_id, doc_type, label) VALUES ?", [wanted.map((t, i) => [insertId, t.id, names[i]])]);
      await tell(conn, orgId, [p.user_id], "document", `Upload your documents by ${when(due)}`, `Needed: ${names.join(", ")}. Upload them from your home page.`, `doc:${insertId}:asked`);
      await log(conn, actorId, p.user_id, orgId, "REQUEST_EMPLOYEE_DOCUMENTS", { request_id: insertId, documents: names, due_at: due }, "Asked the employee to upload documents");
      created.push(insertId);
    }
    if (!created.length) throw fail(409, "Nothing to ask for: these documents are already on file or already asked for.");
    return { created: created.length, skipped };
  });
}

async function lockRequest(conn, orgId, id) {
  const [[r]] = await conn.query("SELECT r.*, u.user_name FROM document_requests r JOIN apt_users u ON u.id = r.user_id WHERE r.id = ? AND r.org_id = ? FOR UPDATE", [Number(id) || 0, orgId]);
  if (!r) throw fail(404, "This request was not found.");
  return r;
}

export const extendRequest = ({ orgId, actorId, id, dueAt }) => inTransaction(async (conn) => {
  const due = dueDate(dueAt), r = await lockRequest(conn, orgId, id);
  if (r.status !== "open") throw fail(409, "This request is already closed.");
  await conn.query("UPDATE document_requests SET due_at = ?, overdue_told_at = NULL WHERE id = ?", [due, r.id]);
  await tell(conn, orgId, [r.user_id], "document", `New last date: ${when(due)}`, "The time to upload your documents was changed. Upload them from your home page.", `doc:${r.id}:due:${Date.now()}`);
  await log(conn, actorId, r.user_id, orgId, "EXTEND_DOCUMENT_REQUEST", { request_id: r.id, from: r.due_at, to: due }, "Changed the last date for documents");
});

export const cancelRequest = ({ orgId, actorId, id }) => inTransaction(async (conn) => {
  const r = await lockRequest(conn, orgId, id);
  if (r.status !== "open") throw fail(409, "This request is already closed.");
  await conn.query("UPDATE document_requests SET status = 'cancelled' WHERE id = ?", [r.id]);
  await tell(conn, orgId, [r.user_id], "document", "Document request cancelled", "You do not need to upload the remaining documents.", `doc:${r.id}:cancelled`);
  await log(conn, actorId, r.user_id, orgId, "CANCEL_DOCUMENT_REQUEST", { request_id: r.id }, "Cancelled a document request");
});

/** The file is unclear or wrong: the employee has to upload it again. Needs a new date when the old one has passed. */
export const sendBack = ({ orgId, actorId, itemId, reason, dueAt }) => inTransaction(async (conn) => {
  const why = text(reason, 300);
  if (!why) throw fail(400, "Write what is wrong, so they know what to change.");
  const [[item]] = await conn.query("SELECT i.id, i.request_id, i.label FROM document_request_items i JOIN document_requests r ON r.id = i.request_id WHERE i.id = ? AND r.org_id = ?", [Number(itemId) || 0, orgId]);
  if (!item) throw fail(404, "This document was not found.");
  const r = await lockRequest(conn, orgId, item.request_id);
  if (r.status === "cancelled") throw fail(409, "This request was cancelled.");
  const due = dueAt ? dueDate(dueAt) : r.due_at;
  if (due.getTime() <= Date.now()) throw fail(400, "The last date has passed. Choose a new one.");
  const [{ affectedRows }] = await conn.query("UPDATE document_request_items SET status = 'sent_back', reason = ? WHERE id = ? AND status = 'uploaded'", [why, item.id]);
  if (!affectedRows) throw fail(409, "This document is not uploaded yet.");
  await conn.query("UPDATE document_requests SET status = 'open', done_at = NULL, due_at = ?, overdue_told_at = NULL WHERE id = ?", [due, r.id]);
  await tell(conn, orgId, [r.user_id], "document", `Please upload your ${item.label} again`, `${why} Last date: ${when(due)}.`, `doc:${r.id}:back:${item.id}:${Date.now()}`);
  await log(conn, actorId, r.user_id, orgId, "SEND_BACK_DOCUMENT", { request_id: r.id, document: item.label, reason: why }, "Asked for a document again");
});

// ---------------------------------------------------------------- the employee

/** The item the person is about to upload, or an error when there is nothing to upload. */
export async function openItem(orgId, userId, itemId, conn = db(), lock = "") {
  const [[item]] = await conn.query(
    `SELECT i.*, r.org_id, r.user_id, r.due_at, r.status AS request_status, u.user_name FROM document_request_items i
       JOIN document_requests r ON r.id = i.request_id JOIN apt_users u ON u.id = r.user_id
      WHERE i.id = ? AND r.org_id = ? AND r.user_id = ? ${lock}`, [Number(itemId) || 0, orgId, userId]);
  if (!item) throw fail(404, "This document was not found.");
  if (item.request_status !== "open") throw fail(409, "This request is already closed.");
  if (item.status === "uploaded") throw fail(409, "You have already uploaded this document.");
  return item;
}

export function checkDetails(docType, body) {
  const { number, error } = checkNumber(docType, body?.document_number);
  if (error) throw fail(400, error);
  const name = text(body?.name_on_document, 150);
  if (typeOf(docType)?.number && !name) throw fail(400, "Write the name exactly as it is on the document.");
  return { number, name, details: text(body?.details, 500) };
}

/** Saves the uploaded files and details. Answers with the older files that were replaced, to be removed from the file store. */
export const saveUpload = ({ orgId, userId, itemId, details, files }) => inTransaction(async (conn) => {
  const item = await openItem(orgId, userId, itemId, conn, "FOR UPDATE");
  const [old] = await conn.query("SELECT d.id, d.public_id, d.resource_type FROM document_request_files f JOIN user_docs d ON d.id = f.user_doc_id WHERE f.item_id = ?", [item.id]);
  if (old.length) await conn.query("DELETE FROM user_docs WHERE id IN (?)", [old.map((o) => o.id)]);
  for (const f of files) {
    const [{ insertId }] = await conn.query("INSERT INTO user_docs (user_id, org_id, document_name, document_type, doc_url, public_id, resource_type) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [userId, orgId, String(f.name ?? "").slice(0, 255), f.field, f.url, f.public_id, f.resource_type]);
    await conn.query("INSERT INTO document_request_files (item_id, field, user_doc_id) VALUES (?, ?, ?)", [item.id, f.field, insertId]);
  }
  await conn.query("UPDATE document_request_items SET status = 'uploaded', reason = NULL, document_number = ?, name_on_document = ?, details = ?, uploaded_at = ? WHERE id = ?", [details.number, details.name, details.details, new Date(), item.id]);
  const [[{ left }]] = await conn.query("SELECT COUNT(*) AS `left` FROM document_request_items WHERE request_id = ? AND status <> 'uploaded'", [item.request_id]);
  if (!left) await conn.query("UPDATE document_requests SET status = 'done', done_at = ? WHERE id = ?", [new Date(), item.request_id]);
  const late = item.due_at.getTime() < Date.now() ? " It came after the last date." : "";
  // the number stays out of the message and the log: it is only on the request itself
  await tellManagers(conn, orgId, userId, `${item.user_name} uploaded: ${item.label}`, `${left ? `${left} more to upload.` : "All documents are in."}${late} Open it to check the file.`, `doc:${item.request_id}:up:${item.id}:${Date.now()}`);
  await log(conn, userId, userId, orgId, "UPLOAD_REQUESTED_DOCUMENT", { request_id: item.request_id, document: item.label, files: files.length }, "Uploaded a requested document");
  return { left, replaced: old };
});

// ---------------------------------------------------------------- deadlines

/** Tells management and the employee once for every deadline that passed. */
export async function alertOverdue(now = new Date()) {
  const [due] = await db().query(
    `SELECT r.id FROM document_requests r JOIN apt_org_members om ON om.user_id = r.user_id AND om.org_id = r.org_id AND om.is_active = 1
      WHERE r.status = 'open' AND r.due_at <= ? AND r.overdue_told_at IS NULL LIMIT 200`, [now]);
  for (const { id } of due) {
    await inTransaction(async (conn) => {
      const [[r]] = await conn.query("SELECT r.*, u.user_name FROM document_requests r JOIN apt_users u ON u.id = r.user_id WHERE r.id = ? AND r.status = 'open' AND r.due_at <= ? AND r.overdue_told_at IS NULL FOR UPDATE", [id, now]);
      if (!r) return; // extended, finished or told by another server meanwhile
      const [items] = await conn.query("SELECT label FROM document_request_items WHERE request_id = ? AND status <> 'uploaded' ORDER BY id", [id]);
      const names = items.map((i) => i.label).join(", "), key = `doc:${id}:late:${r.due_at.getTime()}`;
      await tellManagers(conn, r.org_id, r.user_id, `${r.user_name} missed the last date for documents`, `Still missing: ${names}. You can give more time, call or send a message.`, key);
      await tell(conn, r.org_id, [r.user_id], "document", "The last date for your documents has passed", `Still missing: ${names}. Please upload them now.`, key);
      await conn.query("UPDATE document_requests SET overdue_told_at = ? WHERE id = ?", [now, id]);
    }).catch((e) => console.error(`[documents] request ${id}:`, e.message));
  }
  return due.length;
}
