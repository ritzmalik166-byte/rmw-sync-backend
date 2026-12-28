/** Invitations and reminders: a line in the portal's "Meetings" conversation (MySQL) and an email. */
import { pool } from "../../db/connect.js";
import { getSocketIo } from "../../sockets/io.instance.js";
import { isRealAddress, mailConfigured, sendMail } from "../policy/mailer.js";

const ZONE = process.env.MEETING_TIMEZONE || "Asia/Kolkata";
const when = (d) => new Date(d).toLocaleString("en-IN", { timeZone: ZONE, weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
export const meetingLink = (m) => `${(process.env.PORTAL_URL || "http://localhost:3000").trim().replace(/\/+$/, "")}/meeting?org=${m.org_id}&code=${m.code}`;

const SUBJECT = {
  invite: (m) => `Meeting: ${m.title}, ${when(m.starts_at)}`,
  updated: (m) => `Meeting changed: ${m.title}, ${when(m.starts_at)}`,
  cancelled: (m) => `Meeting cancelled: ${m.title}`,
  removed: (m) => `You are no longer invited: ${m.title}`,
  reminder: (m, minutes) => `Starts in ${minutes} ${minutes === 1 ? "minute" : "minutes"}: ${m.title}`,
};
const OPENING = {
  invite: (m) => `${m.owner_name} invited you to a meeting.`,
  updated: (m) => `${m.owner_name} changed this meeting. These are the new details.`,
  cancelled: (m) => `${m.owner_name} cancelled this meeting. You do not need to do anything.`,
  removed: () => "You do not need to join this meeting any more.",
  reminder: (_m, minutes) => `Your meeting starts in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
};

export function mailText(kind, m, name, minutes) {
  const facts = [`Meeting: ${m.title}`, `When: ${when(m.starts_at)} (${m.duration_min} minutes)`, `Host: ${m.owner_name}`];
  const joins = kind !== "cancelled" && kind !== "removed";
  return [`Hello ${name},`, OPENING[kind](m, minutes), facts.join("\n") + (joins && m.agenda ? `\nAbout: ${m.agenda}` : ""),
    ...(joins ? [`Join here: ${meetingLink(m)}\nPassword: ${m.password}`] : [])].join("\n\n");
}

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** The same as mailText, with a button and the password in large letters. */
export function mailHtml(kind, m, name, minutes) {
  const joins = kind !== "cancelled" && kind !== "removed", link = esc(meetingLink(m));
  const line = (k, v) => `<tr><td style="padding:4px 16px 4px 0;color:#4a4d78">${k}</td><td style="padding:4px 0;font-weight:600">${esc(v)}</td></tr>`;
  return `<div style="background:#f4efff;padding:24px 12px;font-family:Arial,sans-serif;color:#0b0b4f;font-size:15px;line-height:1.5"><div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:16px;padding:24px">
<p style="margin:0 0 12px">Hello ${esc(name)},</p><p style="margin:0 0 16px">${esc(OPENING[kind](m, minutes))}</p>
<table style="border-collapse:collapse;font-size:15px">${line("Meeting", m.title)}${line("When", `${when(m.starts_at)} (${m.duration_min} minutes)`)}${line("Host", m.owner_name)}${joins && m.agenda ? line("About", m.agenda) : ""}</table>
${joins ? `<p style="margin:20px 0 6px;color:#4a4d78">Room password</p><p style="margin:0 0 20px;font-size:24px;font-weight:700;letter-spacing:2px">${esc(m.password)}</p>
<p style="margin:0 0 16px"><a href="${link}" style="display:inline-block;background:#5a34cb;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 24px;border-radius:12px">Join meeting</a></p>
<p style="margin:0;font-size:13px;color:#4a4d78">Or open this link: <a href="${link}" style="color:#4f2bb8">${link}</a></p>` : ""}</div></div>`;
}

/** Open pages load their meetings again. Carries no details: this channel reaches the whole company. */
export const tellMeetingsChanged = (orgId) => getSocketIo()?.to(`org:${orgId}`).emit("meetings_updated");

/**
 * Tells these people. The same `key` is never sent twice to a person, even when two servers run.
 * `meeting` needs owner_name. The lines are saved when this returns; the emails go out afterwards (`mails` settles when they are done).
 */
export async function notify(meeting, userIds, kind, { key, minutes = null } = {}) {
  if (!userIds.length) return { told: [], mails: Promise.resolve() };
  const db = pool.promise();
  const dedupe = key ?? `${kind}:${Date.now()}`;
  const told = [];
  for (const id of userIds) {
    const [{ affectedRows, insertId }] = await db.query(
      "INSERT IGNORE INTO meeting_notices (meeting_id, user_id, kind, minutes, title, starts_at, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [meeting.id, id, kind, minutes, meeting.title, new Date(meeting.starts_at), dedupe]);
    if (affectedRows) told.push({ notice: insertId, user_id: id });
  }
  tellMeetingsChanged(meeting.org_id);
  const mails = told.length ? sendAll(meeting, told, kind, minutes).catch((e) => console.error("[meetings] email:", e.message)) : Promise.resolve();
  return { told: told.map((t) => t.user_id), mails };
}

async function sendAll(meeting, told, kind, minutes) {
  const db = pool.promise();
  const [users] = await db.query("SELECT id, user_name, user_email FROM apt_users WHERE id IN (?)", [told.map((t) => t.user_id)]);
  const byId = new Map(users.map((u) => [u.id, u]));
  const queue = [...told];
  const worker = async () => {
    for (let t; (t = queue.shift());) {
      const u = byId.get(t.user_id);
      let result = "failed";
      if (!mailConfigured()) result = "off";
      else if (!isRealAddress(u?.user_email)) result = "no_address";
      else {
        try { await sendMail({ to: u.user_email, subject: SUBJECT[kind](meeting, minutes), text: mailText(kind, meeting, u.user_name, minutes), html: mailHtml(kind, meeting, u.user_name, minutes) }); result = "sent"; }
        catch (e) { console.error(`[meetings] email to user ${t.user_id} failed:`, e.message); }
      }
      await db.query("UPDATE meeting_notices SET email = ? WHERE id = ?", [result, t.notice]);
    }
  };
  await Promise.all(Array.from({ length: 5 }, worker));
}
