/**
 * Inside a meeting: coming in with the password, the chat, raised hands, files, and what the owner decides about people.
 * Everything is saved in MySQL first; then the media server enforces it and tells the others.
 */
import crypto from "crypto";
import { pool } from "../../db/connect.js";
import uploadToCloudinary from "../../config/cloudinary.js";
import { fail } from "../access/featureAccess.js";
import * as media from "./media.js";
import { EARLY_MIN, endMeeting, meetingByCode } from "./meetings.js";
import { meetingLink, tellMeetingsChanged } from "./notify.js";

const db = () => pool.promise();

const MEMBER = `SELECT mm.*, u.user_name AS name, u.user_image AS image, m.owner_id = mm.user_id AS is_owner,
    COALESCE((SELECT d.designation_name FROM apt_user_designations ud JOIN apt_designations d ON d.id = ud.designation_id WHERE ud.user_id = mm.user_id AND ud.org_id = m.org_id LIMIT 1),
             (SELECT GROUP_CONCAT(DISTINCT r.role_name) FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id WHERE ur.user_id = mm.user_id AND ur.org_id = m.org_id)) AS designation,
    (SELECT d.department_name FROM org_department_members dm JOIN org_departments d ON d.id = dm.department_id WHERE dm.user_id = mm.user_id AND dm.org_id = m.org_id LIMIT 1) AS department
  FROM meeting_members mm JOIN meetings m ON m.id = mm.meeting_id JOIN apt_users u ON u.id = mm.user_id`;

const toMember = (r) => ({
  user_id: r.user_id, name: r.name, image: r.image, designation: r.designation, department: r.department, is_owner: Boolean(r.is_owner), in_room: Boolean(r.in_room), blocked: Boolean(r.blocked),
  mic_locked: Boolean(r.mic_locked), cam_locked: Boolean(r.cam_locked), screen: r.is_owner ? "yes" : r.screen, files: r.is_owner ? "yes" : r.files, hand_at: r.hand_at, joined_at: r.joined_at,
});
async function memberOf(meetingId, userId) {
  const [[row]] = await db().query(`${MEMBER} WHERE mm.meeting_id = ? AND mm.user_id = ?`, [meetingId, Number(userId) || 0]);
  return row ? { ...toMember(row), admitted: Boolean(row.admitted) } : null;
}
const tellMember = async (m, userId) => {
  const { admitted: _private, ...member } = await memberOf(m.id, userId);
  await media.tell(m.code, { type: "member", member });
  return member;
};

const info = (m, userId) => ({ code: m.code, title: m.title, agenda: m.agenda, starts_at: m.starts_at, duration_min: m.duration_min, status: m.status, owner_id: m.owner_id, owner_name: m.owner_name, is_owner: m.owner_id === Number(userId) });

/** Shown before the password is given. Only for people who are invited. */
export async function lookAt(orgId, userId, code) {
  const m = await meetingByCode(orgId, code);
  const me = await memberOf(m.id, userId);
  if (!me) throw fail(403, "You are not invited to this meeting. Ask the owner to add you.");
  return { ...info(m, userId), now: new Date(), early_min: EARLY_MIN, blocked: me.blocked, link: meetingLink(m) };
}

// ---------------------------------------------------------------- coming in

const TRIES = 5, LOCK_MS = 10 * 60_000;
const wrong = new Map(); // "meeting|user" -> { count, until }

export async function join(orgId, userId, code, password, hostname) {
  if (!media.mediaConfigured()) throw fail(503, "Video meetings are not set up on the server yet");
  const m = await meetingByCode(orgId, code);
  const me = await memberOf(m.id, userId);
  if (!me) throw fail(403, "You are not invited to this meeting. Ask the owner to add you.");
  if (m.status === "ended") throw fail(410, "This meeting has ended");
  if (m.status === "cancelled") throw fail(410, "This meeting was cancelled");
  if (me.blocked) throw fail(403, "The owner removed you from this meeting");

  const key = `${m.id}|${me.user_id}`, tried = wrong.get(key);
  if (tried && tried.until <= Date.now()) wrong.delete(key);
  else if (tried?.count >= TRIES) throw fail(429, `Too many wrong passwords. Try again in ${Math.ceil((tried.until - Date.now()) / 60_000)} minutes.`);
  if (String(password ?? "").trim() !== m.password) {
    if (wrong.size > 5000) for (const [k, t] of wrong) if (t.until <= Date.now()) wrong.delete(k);
    wrong.set(key, { count: (wrong.get(key)?.count ?? 0) + 1, until: Date.now() + LOCK_MS });
    throw fail(400, "This password is not right. You find it in the email or in Meetings in your portal chat.");
  }
  wrong.delete(key);
  if (!me.is_owner && m.status === "scheduled" && Date.now() < new Date(m.starts_at).getTime() - EARLY_MIN * 60_000) throw fail(425, `You can join from ${EARLY_MIN} minutes before the start`);

  await media.openRoom(m.code);
  await db().query("UPDATE meeting_members SET admitted = 1, joined_at = COALESCE(joined_at, ?), left_at = NULL, hand_at = NULL WHERE meeting_id = ? AND user_id = ?", [new Date(), m.id, me.user_id]);
  const [{ affectedRows }] = await db().query("UPDATE meetings SET status = 'live' WHERE id = ? AND status = 'scheduled'", [m.id]);
  if (affectedRows) tellMeetingsChanged(orgId);
  return { url: media.publicUrl(hostname), token: await media.ticket(m.code, me), ...(await state(m, me.user_id)) };
}

/** A new ticket for somebody whose connection broke. They gave the password already, and were not removed and did not leave since. Opens the room again if the video server was restarted. */
export async function rejoin(orgId, userId, code, hostname) {
  const { m, me } = await inside(orgId, userId, code);
  await media.openRoom(m.code);
  return { url: media.publicUrl(hostname), token: await media.ticket(m.code, me), ...(await state(m, me.user_id)) };
}

async function state(m, userId) {
  const [[members], [messages]] = await Promise.all([
    db().query(`${MEMBER} WHERE mm.meeting_id = ? ORDER BY u.user_name`, [m.id]),
    db().query(`${MESSAGE} WHERE x.meeting_id = ? ORDER BY x.id DESC LIMIT 200`, [m.id]),
  ]);
  return { meeting: { ...info(m, userId), status: "live" }, me: Number(userId), members: members.map(toMember), messages: messages.reverse() };
}

/** The meeting and the member, for somebody who is in. */
async function inside(orgId, userId, code) {
  const m = await meetingByCode(orgId, code);
  const me = await memberOf(m.id, userId);
  if (m.status === "ended" || m.status === "cancelled") throw fail(410, "This meeting has ended");
  if (!me?.admitted || me.blocked) throw fail(403, "You are not in this meeting. Join again with the password.");
  return { m, me };
}
export async function loadState(orgId, userId, code) {
  const { m, me } = await inside(orgId, userId, code);
  return state(m, me.user_id);
}
export async function leave(orgId, userId, code) {
  const { m, me } = await inside(orgId, userId, code);
  await db().query("UPDATE meeting_members SET in_room = 0, admitted = 0, left_at = ?, hand_at = NULL WHERE meeting_id = ? AND user_id = ?", [new Date(), m.id, me.user_id]);
  await media.putOut(m.code, me.user_id);
}

// ---------------------------------------------------------------- chat, files, hands

const MESSAGE = `SELECT x.id, x.user_id, u.user_name AS name, u.user_image AS image, x.content, x.file_url, x.file_name, x.file_type, x.file_size, x.created_at FROM meeting_messages x JOIN apt_users u ON u.id = x.user_id`;

async function addMessage(m, userId, { content = "", file = null }) {
  const [{ insertId }] = await db().query(
    "INSERT INTO meeting_messages (meeting_id, user_id, content, file_url, file_name, file_type, file_size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [m.id, userId, content, file?.url ?? null, file?.name ?? null, file?.type ?? null, file?.size ?? null, new Date()]);
  const [[message]] = await db().query(`${MESSAGE} WHERE x.id = ?`, [insertId]);
  await media.tell(m.code, { type: "message", message });
  return message;
}
export async function say(orgId, userId, code, content) {
  const { m, me } = await inside(orgId, userId, code);
  const text = typeof content === "string" ? content.trim() : "";
  if (!text) throw fail(400, "Write a message first");
  if (text.length > 2000) throw fail(400, "This message is too long (2,000 characters at most)");
  return addMessage(m, me.user_id, { content: text });
}

export const MAX_FILE = 15 * 1024 * 1024;
// nothing a browser would run when it is opened
const TYPES = /\.(pdf|png|jpe?g|webp|gif|mp4|webm|mp3|wav|m4a|docx?|xlsx?|pptx?|csv|txt|zip)$/i;
export async function shareFile(orgId, userId, code, file, givenName) {
  const { m, me } = await inside(orgId, userId, code);
  if (me.files !== "yes") throw fail(403, "Ask the owner for permission to share files first");
  if (!file?.buffer?.length) throw fail(400, "Choose a file");
  const name = String(givenName || file.originalname || "file").replace(/[\\/\x00-\x1f<>]/g, "_").slice(-200);
  if (!TYPES.test(name)) throw fail(400, "This type of file cannot be shared. Use a picture, PDF, Office file, video, sound, text or ZIP.");
  const kind = /^image\//.test(file.mimetype) ? "image" : /^(video|audio)\//.test(file.mimetype) ? "video" : "raw";
  // "raw" files are given out exactly as stored, so their ending has to be part of the stored name
  const stored = kind === "raw" ? { public_id: `${crypto.randomUUID()}${name.slice(name.lastIndexOf(".")).toLowerCase()}` } : {};
  let up;
  try { up = await uploadToCloudinary(file.buffer, "meeting_files", kind, stored); } catch (e) { console.error("[meetings] upload:", e.message); throw fail(502, "The file could not be saved. Please try again."); }
  return addMessage(m, me.user_id, { file: { url: up.secure_url, name, type: String(file.mimetype).slice(0, 120), size: file.size } });
}

export async function raiseHand(orgId, userId, code, up) {
  const { m, me } = await inside(orgId, userId, code);
  await db().query("UPDATE meeting_members SET hand_at = ? WHERE meeting_id = ? AND user_id = ?", [up ? new Date() : null, m.id, me.user_id]);
  return tellMember(m, me.user_id);
}
/** Asks the owner for permission to share the screen or files. `what`: "screen" | "files". */
export async function ask(orgId, userId, code, what) {
  const column = { screen: "screen", files: "files" }[what];
  if (!column) throw fail(400, "Ask for the screen or for files");
  const { m, me } = await inside(orgId, userId, code);
  await db().query(`UPDATE meeting_members SET ${column} = 'asked' WHERE meeting_id = ? AND user_id = ? AND ${column} = 'no'`, [m.id, me.user_id]);
  return tellMember(m, me.user_id);
}

// ---------------------------------------------------------------- the owner

/** What the owner can do with one person: the columns it changes, and what happens at the media server. */
const ACTIONS = {
  // temporary: the person can switch it on again
  mute: { now: (m, u) => media.switchOff(m.code, u, "mic"), notice: "muted" },
  cam_off: { now: (m, u) => media.switchOff(m.code, u, "cam"), notice: "cam_off" },
  // for the rest of the meeting, until the owner allows it again
  mic_lock: { set: { mic_locked: 1 } }, mic_unlock: { set: { mic_locked: 0 } },
  cam_lock: { set: { cam_locked: 1 } }, cam_unlock: { set: { cam_locked: 0 } },
  screen_allow: { set: { screen: "yes" } }, screen_stop: { set: { screen: "no" } },
  files_allow: { set: { files: "yes" } }, files_stop: { set: { files: "no" } },
  lower_hand: { set: { hand_at: null } },
  // removed: `remove` may come back with the password, `block` may not
  remove: { set: { admitted: 0, in_room: 0, hand_at: null }, out: "removed" }, block: { set: { blocked: 1, admitted: 0, in_room: 0, hand_at: null }, out: "blocked" },
  unblock: { set: { blocked: 0 } },
};

async function asOwner(orgId, userId, code) {
  const { m, me } = await inside(orgId, userId, code);
  if (!me.is_owner) throw fail(403, "Only the owner of this meeting can do that");
  return m;
}
export async function decide(orgId, userId, code, targetId, action) {
  const m = await asOwner(orgId, userId, code);
  const act = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
  if (!act) throw fail(400, "This is not possible");
  const target = await memberOf(m.id, targetId);
  if (!target) throw fail(404, "This person is not invited to the meeting");
  if (target.is_owner) throw fail(400, "You cannot do this to yourself");
  if (act.set) {
    const columns = Object.keys(act.set);
    await db().query(`UPDATE meeting_members SET ${columns.map((c) => `${c} = ?`).join(", ")}${act.out ? ", left_at = ?" : ""} WHERE meeting_id = ? AND user_id = ?`, [...Object.values(act.set), ...(act.out ? [new Date()] : []), m.id, target.user_id]);
  }
  if (act.out) {
    await media.tell(m.code, { type: act.out }, [target.user_id]);
    await media.putOut(m.code, target.user_id);
  } else if (act.now) {
    await act.now(m, target.user_id);
    await media.tell(m.code, { type: act.notice }, [target.user_id]);
  } else if (action !== "lower_hand" && action !== "unblock") await media.applyPermission(m.code, await memberOf(m.id, target.user_id));
  return tellMember(m, target.user_id);
}
/** Mutes everybody except the owner, once. */
export async function muteAll(orgId, userId, code) {
  const m = await asOwner(orgId, userId, code);
  const others = (await media.present(m.code)).filter((id) => id !== m.owner_id);
  await Promise.all(others.map((id) => media.switchOff(m.code, id, "mic")));
  if (others.length) await media.tell(m.code, { type: "muted" }, others);
}
export const finish = async (orgId, userId, code) => endMeeting(await asOwner(orgId, userId, code));

// ---------------------------------------------------------------- news from the media server

/**
 * Keeps "who is in" right when an app closes without saying goodbye. It also closes a gap: a ticket stays valid for a few minutes,
 * so somebody who was removed or muted in the meantime could use an old one. Whoever connects is checked here again.
 */
export async function onMediaEvent(event) {
  const code = event.room?.name, userId = Number(event.participant?.identity);
  if (!code || !userId || !["participant_joined", "participant_left"].includes(event.event)) return;
  const [[m]] = await db().query("SELECT * FROM meetings WHERE code = ?", [code]);
  if (!m) return;
  const member = await memberOf(m.id, userId);
  if (event.event === "participant_joined") {
    if (m.status !== "live" || !member?.admitted || member.blocked) return void (await media.putOut(code, userId));
    await media.applyPermission(code, member);
    await db().query("UPDATE meeting_members SET in_room = 1, left_at = NULL WHERE meeting_id = ? AND user_id = ?", [m.id, userId]);
  } else {
    if (!member || (await media.present(code)).includes(userId)) return; // back already, for example after a lost connection
    await db().query("UPDATE meeting_members SET in_room = 0, hand_at = NULL, left_at = ? WHERE meeting_id = ? AND user_id = ?", [new Date(), m.id, userId]);
  }
  if (m.status === "live") await tellMember(m, userId);
}
