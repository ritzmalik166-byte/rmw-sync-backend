/**
 * Scheduling meetings.
 *   - anyone whose dashboard is the management dashboard may schedule one; that person owns it
 *   - everybody else only sees the meetings they are invited to
 *   - the password is given to the owner and, through the notices, to the members; the list itself never carries it for members
 */
import crypto from "crypto";
import { pool } from "../../db/connect.js";
import { fail, loadMyAccess } from "../access/featureAccess.js";
import { PERSON_COLUMNS, PERSON_FROM } from "../org/people.js";
import * as media from "./media.js";
import { meetingLink, notify, tellMeetingsChanged } from "./notify.js";

/** Members may come in this long before the start; the owner at any time. */
export const EARLY_MIN = 10;
export const REMINDERS = [10, 5, 1];
const MAX_MEMBERS = 300;
/** Who can be invited: people who punched in on at least this many days of this month. Also counts for the owner and admins of the company. */
export const INVITE = { from: "2026-11-01", to: "2026-11-30", days: 10 };
const invitableSql = (user, org) => `(SELECT COUNT(DISTINCT iv.attendance_date) FROM attendance iv WHERE iv.user_id = ${user} AND iv.org_id = ${org} AND iv.check_in IS NOT NULL
  AND iv.attendance_date BETWEEN '${INVITE.from}' AND '${INVITE.to}') >= ${INVITE.days}`;
const db = () => pool.promise();

// no 0/O, 1/l/I: people read these out loud
const LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";
const random = (n) => Array.from({ length: n }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join("");

export const mayCreate = async (orgId, userId) => (await loadMyAccess(orgId, userId)).dashboard === "management";
const creatorOnly = async (orgId, userId) => { if (!(await mayCreate(orgId, userId))) throw fail(403, "Only people with the management dashboard can schedule meetings"); };

const MEETING = `SELECT m.*, u.user_name AS owner_name, u.user_image AS owner_image FROM meetings m JOIN apt_users u ON u.id = m.owner_id`;

export async function meetingById(orgId, id, conn = db()) {
  const [[m]] = await conn.query(`${MEETING} WHERE m.org_id = ? AND m.id = ?`, [orgId, Number(id) || 0]);
  if (!m) throw fail(404, "This meeting does not exist");
  return m;
}
export async function meetingByCode(orgId, code, conn = db()) {
  const [[m]] = await conn.query(`${MEETING} WHERE m.org_id = ? AND m.code = ?`, [orgId, String(code ?? "").trim().toLowerCase().slice(0, 12)]);
  if (!m) throw fail(404, "This meeting does not exist. Check the link.");
  return m;
}
const owned = async (orgId, userId, id) => {
  const m = await meetingById(orgId, id);
  if (m.owner_id !== Number(userId)) throw fail(403, "Only the owner of this meeting can do that");
  return m;
};

// ---------------------------------------------------------------- reading

const present = (m, userId) => ({
  id: m.id, code: m.code, title: m.title, agenda: m.agenda, starts_at: m.starts_at, duration_min: m.duration_min, status: m.status,
  owner_id: m.owner_id, owner_name: m.owner_name, owner_image: m.owner_image, is_owner: m.owner_id === Number(userId), member_count: Number(m.member_count ?? 0),
  ...(m.owner_id === Number(userId) ? { password: m.password } : {}),
});

/** My meetings: everything that is still to come or running, and what was in the last 30 days. */
export async function listMeetings(orgId, userId) {
  const [rows] = await db().query(
    `SELECT m.*, u.user_name AS owner_name, u.user_image AS owner_image, (SELECT COUNT(*) FROM meeting_members c WHERE c.meeting_id = m.id) AS member_count
       FROM meetings m JOIN meeting_members mm ON mm.meeting_id = m.id AND mm.user_id = ? JOIN apt_users u ON u.id = m.owner_id
      WHERE m.org_id = ? AND (m.status IN ('scheduled', 'live') OR m.starts_at >= ?) ORDER BY m.starts_at LIMIT 300`,
    [userId, orgId, new Date(Date.now() - 30 * 86_400_000)]);
  // `now`: phones and PCs with a wrong clock still count down correctly
  return { now: new Date(), can_create: await mayCreate(orgId, userId), early_min: EARLY_MIN, meetings: rows.map((m) => present(m, userId)) };
}

/** People who can be invited. */
export async function listPeople(orgId, userId) {
  await creatorOnly(orgId, userId);
  const [rows] = await db().query(`SELECT ${PERSON_COLUMNS} ${PERSON_FROM} AND u.id <> ? AND ${invitableSql("u.id", "om.org_id")} ORDER BY u.user_name, u.id`, [orgId, userId]);
  return rows.map((r) => ({ ...r, is_owner: Boolean(r.is_owner) }));
}

/** One meeting for its owner: who is invited and whether the invitation reached them by email. */
export async function loadMeeting(orgId, userId, id) {
  const m = await owned(orgId, userId, id);
  const [members] = await db().query(
    `SELECT mm.user_id, u.user_name, u.user_image, mm.joined_at, mm.left_at, mm.blocked,
            (SELECT n.email FROM meeting_notices n WHERE n.meeting_id = mm.meeting_id AND n.user_id = mm.user_id ORDER BY n.id DESC LIMIT 1) AS email
       FROM meeting_members mm JOIN apt_users u ON u.id = mm.user_id WHERE mm.meeting_id = ? ORDER BY (mm.user_id = ?) DESC, u.user_name`, [m.id, m.owner_id]);
  return { ...present({ ...m, member_count: members.length }, userId), members };
}

// ---------------------------------------------------------------- writing

const text = (v, max) => (typeof v === "string" ? v.trim() : "").slice(0, max);

/** Checks what was sent. `before` holds the current values when a meeting is changed. */
function readInput(body, before = null) {
  const has = (k) => body[k] !== undefined;
  const title = has("title") || !before ? text(body.title, 150) : before.title;
  if (!title) throw fail(400, "Give the meeting a title");
  const starts = has("starts_at") || !before ? new Date(body.starts_at ?? NaN) : new Date(before.starts_at);
  if (Number.isNaN(starts.getTime())) throw fail(400, "Choose a date and time");
  starts.setMilliseconds(0); // the column keeps whole seconds
  const moved = !before || starts.getTime() !== new Date(before.starts_at).getTime();
  if (moved && starts.getTime() < Date.now() - 60_000) throw fail(400, "This time has already passed. Choose a later one.");
  if (moved && starts.getTime() > Date.now() + 366 * 86_400_000) throw fail(400, "Choose a date within one year");
  const duration = has("duration_min") || !before ? Number(body.duration_min ?? 30) : before.duration_min;
  if (!Number.isInteger(duration) || duration < 5 || duration > 600) throw fail(400, "The length must be between 5 minutes and 10 hours");
  const password = text(body.password, 21) || before?.password || random(8);
  if (!/^[\x21-\x7e]{4,20}$/.test(password)) throw fail(400, "The password needs 4 to 20 letters or numbers, without spaces");
  return { title, agenda: has("agenda") || !before ? text(body.agenda, 1000) || null : before.agenda, starts, duration, password, moved };
}

/** Only people who can be invited (INVITE); the owner of the meeting is always in. */
async function readMembers(orgId, ownerId, ids, conn) {
  if (!Array.isArray(ids)) throw fail(400, "Choose who to invite");
  const wanted = [...new Set(ids.map(Number))].filter((id) => id !== ownerId);
  if (!wanted.length) throw fail(400, "Invite at least one person");
  if (wanted.length > MAX_MEMBERS || wanted.some((id) => !Number.isInteger(id) || id < 1)) throw fail(400, `Choose up to ${MAX_MEMBERS} people`);
  const [rows] = await conn.query(`SELECT om.user_id FROM apt_org_members om WHERE om.org_id = ? AND om.is_active = 1 AND om.user_id IN (?) AND ${invitableSql("om.user_id", "om.org_id")}`, [orgId, wanted]);
  if (rows.length !== wanted.length) throw fail(400, "Someone you chose cannot be invited: they did not punch in on at least 10 days in November. Refresh the page and choose again.");
  return wanted;
}

async function inTransaction(work) {
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

export async function createMeeting(orgId, userId, body) {
  await creatorOnly(orgId, userId);
  const owner = Number(userId), x = readInput(body);
  const { id, members } = await inTransaction(async (conn) => {
    const people = await readMembers(orgId, owner, body.member_ids, conn);
    const [{ insertId }] = await conn.query(
      "INSERT INTO meetings (org_id, owner_id, code, title, agenda, password, starts_at, duration_min, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [orgId, owner, random(12), x.title, x.agenda, x.password, x.starts, x.duration, new Date()]);
    await conn.query("INSERT INTO meeting_members (meeting_id, user_id) VALUES ?", [[owner, ...people].map((u) => [insertId, u])]);
    return { id: insertId, members: [owner, ...people] };
  });
  await notify(await meetingById(orgId, id), members, "invite");
  return loadMeeting(orgId, userId, id);
}

export async function updateMeeting(orgId, userId, id, body) {
  const before = await owned(orgId, userId, id);
  if (before.status === "ended" || before.status === "cancelled") throw fail(409, "This meeting is over and cannot be changed");
  const x = readInput(body, before);
  if (before.status === "live" && x.moved) throw fail(409, "The meeting has already started, so its time cannot be changed");
  const { added, removed } = await inTransaction(async (conn) => {
    await conn.query("UPDATE meetings SET title = ?, agenda = ?, password = ?, starts_at = ?, duration_min = ? WHERE id = ?", [x.title, x.agenda, x.password, x.starts, x.duration, before.id]);
    if (body.member_ids === undefined) return { added: [], removed: [] };
    const [rows] = await conn.query("SELECT user_id FROM meeting_members WHERE meeting_id = ? AND user_id <> ? FOR UPDATE", [before.id, before.owner_id]);
    const had = new Set(rows.map((r) => r.user_id));
    const ids = [...new Set((Array.isArray(body.member_ids) ? body.member_ids : []).map(Number))].filter((u) => u !== before.owner_id);
    if (!ids.length) throw fail(400, "Invite at least one person");
    const fresh = ids.filter((u) => !had.has(u)), gone = [...had].filter((u) => !ids.includes(u));
    // someone who became inactive after the invitation may stay
    if (fresh.length) { await readMembers(orgId, before.owner_id, fresh, conn); await conn.query("INSERT INTO meeting_members (meeting_id, user_id) VALUES ?", [fresh.map((u) => [before.id, u])]); }
    if (gone.length) await conn.query("DELETE FROM meeting_members WHERE meeting_id = ? AND user_id IN (?)", [before.id, gone]);
    return { added: fresh, removed: gone };
  });
  const m = await meetingById(orgId, before.id);
  for (const u of removed) if (before.status === "live") await media.putOut(m.code, u).catch((e) => console.error("[meetings] could not remove:", e.message));
  if (before.status === "live" && (added.length || removed.length)) await media.tell(m.code, { type: "reload" });
  const changed = x.moved || x.title !== before.title || x.password !== before.password || x.duration !== before.duration_min || x.agenda !== before.agenda;
  if (changed) {
    const [rows] = await db().query("SELECT user_id FROM meeting_members WHERE meeting_id = ?", [m.id]);
    await notify(m, rows.map((r) => r.user_id).filter((u) => !added.includes(u)), "updated");
  }
  await notify(m, added, "invite");
  await notify(m, removed, "removed");
  tellMeetingsChanged(orgId);
  return loadMeeting(orgId, userId, m.id);
}

/** Before the start: everyone is told. While it runs: it ends for everyone. */
export async function cancelMeeting(orgId, userId, id) {
  const m = await owned(orgId, userId, id);
  if (m.status === "live") return endMeeting(m);
  const [{ affectedRows }] = await db().query("UPDATE meetings SET status = 'cancelled', ended_at = ? WHERE id = ? AND status = 'scheduled'", [new Date(), m.id]);
  if (!affectedRows) throw fail(409, "This meeting is already over");
  const [rows] = await db().query("SELECT user_id FROM meeting_members WHERE meeting_id = ?", [m.id]);
  await notify(m, rows.map((r) => r.user_id), "cancelled");
}

export async function endMeeting(m) {
  await db().query("UPDATE meetings SET status = 'ended', ended_at = ? WHERE id = ? AND status IN ('scheduled', 'live')", [new Date(), m.id]);
  await db().query("UPDATE meeting_members SET left_at = IF(in_room = 1, ?, left_at), in_room = 0, admitted = 0 WHERE meeting_id = ?", [new Date(), m.id]);
  // everybody still inside is disconnected with the reason "room deleted", which the apps show as "the meeting has ended"
  await media.closeRoom(m.code).catch((e) => console.error("[meetings] could not close the room:", e.message));
  tellMeetingsChanged(m.org_id);
}

// ---------------------------------------------------------------- the "Meetings" conversation in the chat

/** Newest last, like a chat. Link and password are the current ones. They stay readable after the meeting, but not once it is cancelled or the person is not invited any more. */
export async function listNotices(orgId, userId) {
  const [rows] = await db().query(
    `SELECT n.id, n.kind, n.minutes, n.title, n.starts_at, n.created_at, n.read_at IS NOT NULL AS is_read, m.org_id, m.code, m.status, m.duration_min, u.user_name AS owner_name,
            IF(m.status <> 'cancelled' AND n.kind NOT IN ('cancelled', 'removed') AND mm.user_id IS NOT NULL AND mm.blocked = 0, m.password, NULL) AS password
       FROM meeting_notices n JOIN meetings m ON m.id = n.meeting_id JOIN apt_users u ON u.id = m.owner_id
       LEFT JOIN meeting_members mm ON mm.meeting_id = m.id AND mm.user_id = n.user_id
      WHERE n.user_id = ? AND m.org_id = ? ORDER BY n.id DESC LIMIT 100`, [userId, orgId]);
  return rows.reverse().map(({ org_id, ...r }) => ({ ...r, is_read: Boolean(r.is_read), link: r.password ? meetingLink({ org_id, code: r.code }) : null }));
}
export async function readNotices(orgId, userId) {
  await db().query("UPDATE meeting_notices n JOIN meetings m ON m.id = n.meeting_id SET n.read_at = ? WHERE n.user_id = ? AND m.org_id = ? AND n.read_at IS NULL", [new Date(), userId, orgId]);
}

// ---------------------------------------------------------------- reminders (jobs/meeting.agent.js)

/** The reminder that is due now, or null. After a pause only the latest one counts, and none from before the meeting was arranged. */
export function dueReminder(startsAt, arrangedAt, now) {
  const left = new Date(startsAt).getTime() - now.getTime();
  if (left <= 0) return null;
  const minutes = [...REMINDERS].reverse().find((r) => left <= r * 60_000);
  if (!minutes || new Date(arrangedAt).getTime() > new Date(startsAt).getTime() - minutes * 60_000) return null;
  return minutes;
}

export async function sendReminders(now = new Date()) {
  const [rows] = await db().query(
    `SELECT m.*, u.user_name AS owner_name
       FROM meetings m JOIN apt_users u ON u.id = m.owner_id WHERE m.status IN ('scheduled', 'live') AND m.starts_at > ? AND m.starts_at <= ?`,
    [now, new Date(now.getTime() + Math.max(...REMINDERS) * 60_000)]);
  const mails = [];
  for (const m of rows) {
    const minutes = dueReminder(m.starts_at, m.created_at, now);
    if (!minutes) continue;
    const [people] = await db().query("SELECT user_id FROM meeting_members WHERE meeting_id = ? AND blocked = 0", [m.id]);
    mails.push((await notify(m, people.map((p) => p.user_id), "reminder", { key: `reminder:${minutes}:${new Date(m.starts_at).getTime()}`, minutes })).mails);
  }
  return Promise.all(mails);
}

const looksEmpty = new Set(); // meeting ids
/** Meetings nobody ended: closed once their time is over and the room is empty (or after 12 hours when that cannot be checked). */
export async function closeForgotten(now = new Date()) {
  const [rows] = await db().query("SELECT * FROM meetings WHERE status IN ('scheduled', 'live') AND DATE_ADD(starts_at, INTERVAL duration_min + 30 MINUTE) < ?", [now]);
  for (const m of rows) {
    const over = now.getTime() - new Date(m.starts_at).getTime() - m.duration_min * 60_000 > 12 * 3_600_000;
    const people = await media.present(m.code).catch(() => null);
    if (people?.length) looksEmpty.delete(m.id);
    if (people?.length === 0 && !over && !looksEmpty.has(m.id)) {
      // people were inside a moment ago: the video server may just have restarted and they are coming back, so look once more in the next round
      const [[{ inside }]] = await db().query("SELECT COUNT(*) AS inside FROM meeting_members WHERE meeting_id = ? AND in_room = 1", [m.id]);
      if (inside) { looksEmpty.add(m.id); continue; }
    }
    if (people?.length === 0 || (people === null && over)) { looksEmpty.delete(m.id); await endMeeting(m); }
  }
}
