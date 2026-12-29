// The reminder rule can be checked anywhere. The rest works on a real database, so only on a throwaway copy, with a LiveKit server running:
//   DB_NAME=<copy ending in _test> SMTP_HOST= LIVEKIT_URL=http://127.0.0.1:17880 LIVEKIT_API_KEY=... LIVEKIT_API_SECRET=... node --test --test-force-exit tests/meetings.test.mjs
import test, { before } from "node:test";
import assert from "node:assert/strict";
import { dueReminder } from "../services/meetings/meetings.js";
import { mailHtml, mailText } from "../services/meetings/notify.js";

const skip = !String(process.env.DB_NAME ?? "").endsWith("_test") && "needs a database whose name ends in _test";
const ORG = 1, MIN = 60_000;
let conn, meetings, room, media, owner, a, b, outsider;
const all = async (sql, ...p) => (await conn.query(sql, p))[0];
const refuses = (promise, status) => assert.rejects(promise, (e) => { assert.equal(e.status, status, e.message); return true; });
const at = (min) => new Date(Math.floor(Date.now() / 1000) * 1000 + min * MIN);
const make = (min = 60, more = {}) => meetings.createMeeting(ORG, owner, { title: "Weekly review", agenda: "Numbers", starts_at: at(min).toISOString(), duration_min: 30, member_ids: [a, b], ...more });

test("a reminder is due 10, 5 and 1 minute before, once, and never for what was already past", () => {
  const now = new Date("2026-06-10T12:00:00Z"), start = (min) => new Date(now.getTime() + min * MIN), old = new Date(now.getTime() - 60 * MIN);
  assert.deepEqual([11, 10, 7, 5, 3, 1, 0.5, 0, -1].map((m) => dueReminder(start(m), old, now)), [null, 10, 10, 5, 5, 1, 1, null, null]);
  assert.equal(dueReminder(start(7), now, now), null); // arranged 7 minutes before: the 10 minute one makes no sense
  assert.equal(dueReminder(start(5), new Date(now.getTime() - MIN), now), 5);
});
test("the email carries the link and password, but not once it is cancelled", () => {
  const m = { id: 1, org_id: 1, code: "abc", title: "T", agenda: null, password: "secret77", starts_at: new Date(), duration_min: 30, owner_name: "O" };
  for (const kind of ["invite", "updated", "reminder"]) for (const mail of [mailText, mailHtml]) { assert.match(mail(kind, m, "A", 5), /code=abc/); assert.match(mail(kind, m, "A", 5), /secret77/); }
  for (const kind of ["cancelled", "removed"]) for (const mail of [mailText, mailHtml]) assert.doesNotMatch(mail(kind, m, "A"), /secret77|code=/);
  assert.doesNotMatch(mailHtml("invite", { ...m, title: "<img src=x>" }, "A"), /<img/);
});

before(async () => {
  if (skip) return;
  conn = (await import("../db/connect.js")).pool.promise();
  const { ensureMeetingSchema } = await import("../db/ensureMeetingSchema.js");
  await ensureMeetingSchema();
  await ensureMeetingSchema(); // safe to repeat
  meetings = await import("../services/meetings/meetings.js");
  room = await import("../services/meetings/room.js");
  media = await import("../services/meetings/media.js");
  await all("DELETE FROM meetings");
  [{ owner }] = await all("SELECT owner_id AS owner FROM apt_organizations WHERE id = ?", ORG);
  const { loadMyAccess } = await import("../services/access/featureAccess.js");
  const people = [];
  for (const { user_id } of await meetings.listPeople(ORG, owner)) {
    if ((await loadMyAccess(ORG, user_id)).dashboard === "employee") people.push(user_id);
    if (people.length === 3) break;
  }
  [a, b, outsider] = people;
});

test("only management schedules, and the input is checked", { skip }, async () => {
  await refuses(meetings.createMeeting(ORG, a, { title: "x", starts_at: at(60), member_ids: [b] }), 403);
  await refuses(meetings.listPeople(ORG, a), 403);
  await refuses(make(60, { title: " " }), 400);
  await refuses(make(-5), 400);
  await refuses(make(60, { starts_at: "nonsense" }), 400);
  await refuses(make(60, { member_ids: [] }), 400);
  await refuses(make(60, { member_ids: [a, 99999999] }), 400);
  await refuses(make(60, { password: "a b" }), 400);
  await refuses(make(60, { duration_min: 2 }), 400);
  assert.equal((await all("SELECT COUNT(*) AS n FROM meetings"))[0].n, 0);
});

test("only people with 10 or more punch days in November can be invited", { skip }, async () => {
  const days = new Map((await all("SELECT user_id, COUNT(DISTINCT attendance_date) AS n FROM attendance WHERE org_id = ? AND check_in IS NOT NULL AND attendance_date BETWEEN '2026-11-01' AND '2026-11-30' GROUP BY user_id", ORG)).map((r) => [r.user_id, r.n]));
  const active = (await all("SELECT user_id FROM apt_org_members WHERE org_id = ? AND is_active = 1 AND user_id <> ?", ORG, owner)).map((r) => r.user_id);
  const listed = (await meetings.listPeople(ORG, owner)).map((p) => p.user_id);
  assert.deepEqual([...listed].sort((x, y) => x - y), active.filter((u) => (days.get(u) ?? 0) >= 10).sort((x, y) => x - y));
  const few = active.find((u) => days.get(u) > 0 && days.get(u) < 10), none = active.find((u) => !days.has(u));
  for (const u of [few, none]) { assert.ok(u); await refuses(make(60, { member_ids: [a, u] }), 400); }
  console.log(`listed ${listed.length} of ${active.length}`);
});

test("everybody is told once, with link and password in the chat; the list hides the password from members", { skip }, async () => {
  const m = await make();
  assert.equal(m.members.length, 3);
  assert.match(m.password, /^[a-z2-9]{8}$/);
  assert.equal(new Date(m.starts_at).getTime(), at(60).getTime());
  const mine = (await meetings.listMeetings(ORG, a)).meetings.find((x) => x.id === m.id);
  assert.equal(mine.password, undefined);
  assert.equal(mine.is_owner, false);
  const [notice] = (await meetings.listNotices(ORG, a)).filter((n) => n.code === m.code);
  assert.deepEqual([notice.kind, notice.password, notice.is_read], ["invite", m.password, false]);
  assert.match(notice.link, new RegExp(`code=${m.code}$`));
  await meetings.readNotices(ORG, a);
  assert.ok((await meetings.listNotices(ORG, a)).every((n) => n.is_read));
  assert.equal((await meetings.listMeetings(ORG, outsider)).meetings.length, 0);
  await refuses(meetings.loadMeeting(ORG, a, m.id), 403);
  await refuses(meetings.updateMeeting(ORG, a, m.id, { title: "mine" }), 403);
  await refuses(meetings.cancelMeeting(ORG, a, m.id), 403);
});

test("reminders go out at 10, 5 and 1 minute, once each, and follow a new time", { skip }, async () => {
  const m = await make(30);
  await all("UPDATE meetings SET created_at = ? WHERE id = ?", at(-60), m.id);
  const sent = async () => (await all("SELECT minutes FROM meeting_notices WHERE meeting_id = ? AND user_id = ? AND kind = 'reminder' ORDER BY id", m.id, a)).map((r) => r.minutes);
  const start = new Date(m.starts_at).getTime();
  for (const min of [12, 10, 9.9, 5, 4.9, 1, 0.5, -1]) await meetings.sendReminders(new Date(start - min * MIN));
  assert.deepEqual(await sent(), [10, 5, 1]);
  await meetings.updateMeeting(ORG, owner, m.id, { starts_at: at(90).toISOString() });
  await meetings.sendReminders(new Date(at(90).getTime() - 10 * MIN));
  assert.deepEqual(await sent(), [10, 5, 1, 10]);
  await meetings.cancelMeeting(ORG, owner, m.id);
  await meetings.sendReminders(new Date(at(90).getTime() - 5 * MIN));
  assert.deepEqual(await sent(), [10, 5, 1, 10]);
  assert.ok((await meetings.listNotices(ORG, a)).filter((n) => n.code === m.code).every((n) => n.password === null));
});

test("changing who is invited tells the right people", { skip }, async () => {
  const m = await make();
  await meetings.updateMeeting(ORG, owner, m.id, { member_ids: [a, outsider] });
  const kinds = async (u) => (await all("SELECT kind FROM meeting_notices WHERE meeting_id = ? AND user_id = ? ORDER BY id", m.id, u)).map((r) => r.kind);
  assert.deepEqual([await kinds(a), await kinds(b), await kinds(outsider)], [["invite"], ["invite", "removed"], ["invite"]]);
  assert.equal((await meetings.listNotices(ORG, b)).filter((n) => n.code === m.code).some((n) => n.password), false);
  await meetings.updateMeeting(ORG, owner, m.id, { password: "newpass1" });
  assert.equal((await meetings.listNotices(ORG, a)).filter((n) => n.code === m.code).at(-1).password, "newpass1");
});

test("coming in needs an invitation, the right password and the right time", { skip }, async () => {
  const m = await make(60), pass = m.password;
  await refuses(room.lookAt(ORG, outsider, m.code), 403);
  await refuses(room.join(ORG, outsider, m.code, pass, "localhost"), 403);
  await refuses(room.join(ORG, a, m.code, "wrong", "localhost"), 400);
  await refuses(room.join(ORG, a, m.code, pass, "localhost"), 425);
  await refuses(room.loadState(ORG, a, m.code), 403);
  const mine = await room.join(ORG, owner, m.code, pass, "localhost"); // the owner may be early, and that opens it
  assert.equal(mine.members.length, 3);
  const joined = await room.join(ORG, a, m.code, ` ${pass} `, "localhost");
  const claims = JSON.parse(Buffer.from(joined.token.split(".")[1], "base64url"));
  assert.equal(claims.sub, String(a));
  assert.deepEqual(claims.video.canPublishSources, ["microphone", "camera"]);
  assert.equal(claims.video.canPublishData, false);
  for (let i = 0; i < 5; i++) await refuses(room.join(ORG, b, m.code, "nope", "localhost"), 400);
  await refuses(room.join(ORG, b, m.code, pass, "localhost"), 429);
});

test("the owner decides about sound, camera, screen, files and who stays", { skip }, async () => {
  const m = await make(5), go = (u) => room.join(ORG, u, m.code, m.password, "localhost");
  await go(owner); await go(a); await go(b);
  const sources = async (u) => JSON.parse(Buffer.from((await go(u)).token.split(".")[1], "base64url")).video;
  await refuses(room.decide(ORG, a, m.code, b, "mute"), 403);
  await refuses(room.muteAll(ORG, a, m.code), 403);
  await refuses(room.finish(ORG, a, m.code), 403);
  await refuses(room.decide(ORG, owner, m.code, owner, "block"), 400);
  await refuses(room.decide(ORG, owner, m.code, a, "constructor"), 400);
  await refuses(room.decide(ORG, owner, m.code, outsider, "mute"), 404);

  await room.decide(ORG, owner, m.code, a, "mute");
  assert.deepEqual((await sources(a)).canPublishSources, ["microphone", "camera"]); // only once
  await room.decide(ORG, owner, m.code, a, "mic_lock");
  assert.deepEqual((await sources(a)).canPublishSources, ["camera"]);
  await room.decide(ORG, owner, m.code, a, "cam_lock");
  assert.equal((await sources(a)).canPublish, false); // an empty list would allow everything
  await room.decide(ORG, owner, m.code, a, "mic_unlock");
  await room.decide(ORG, owner, m.code, a, "cam_unlock");

  assert.equal((await room.ask(ORG, a, m.code, "screen")).screen, "asked");
  await refuses(room.ask(ORG, a, m.code, "blocked"), 400);
  assert.equal((await room.decide(ORG, owner, m.code, a, "screen_allow")).screen, "yes");
  assert.deepEqual((await sources(a)).canPublishSources, ["microphone", "camera", "screen_share", "screen_share_audio"]);
  await refuses(room.shareFile(ORG, a, m.code, { buffer: Buffer.from("x"), originalname: "a.pdf", mimetype: "application/pdf", size: 1 }), 403);
  await room.decide(ORG, owner, m.code, a, "files_allow");
  await refuses(room.shareFile(ORG, a, m.code, { buffer: Buffer.from("x"), originalname: "a.html", mimetype: "text/html", size: 1 }), 400);

  assert.ok((await room.raiseHand(ORG, a, m.code, true)).hand_at);
  assert.equal((await room.decide(ORG, owner, m.code, a, "lower_hand")).hand_at, null);
  assert.equal((await room.say(ORG, a, m.code, " hello ")).content, "hello");
  await refuses(room.say(ORG, a, m.code, "  "), 400);
  assert.equal((await room.loadState(ORG, b, m.code)).messages.length, 1);

  await room.decide(ORG, owner, m.code, b, "remove");
  await refuses(room.say(ORG, b, m.code, "still here"), 403);
  await go(b); // may come back
  await room.decide(ORG, owner, m.code, b, "block");
  await refuses(go(b), 403);
  await room.decide(ORG, owner, m.code, b, "unblock");
  await go(b);
  await room.finish(ORG, owner, m.code);
  await refuses(go(a), 410);
  await refuses(room.say(ORG, a, m.code, "late"), 410);
});

test("a broken connection gets a new ticket without the password, but not after leaving, being removed or the end", { skip }, async () => {
  const m = await make(5), go = (u) => room.join(ORG, u, m.code, m.password, "localhost"), again = (u) => room.rejoin(ORG, u, m.code, "localhost");
  await refuses(again(a), 403); // never gave the password
  await go(owner); await go(a); await go(b);
  await room.decide(ORG, owner, m.code, a, "mic_lock");
  await media.closeRoom(m.code); // as after a restart of the video server
  const back = await again(a), claims = JSON.parse(Buffer.from(back.token.split(".")[1], "base64url"));
  assert.equal(claims.sub, String(a));
  assert.deepEqual(claims.video.canPublishSources, ["camera"]); // what the host decided stays
  assert.equal(back.me, a);
  await room.leave(ORG, a, m.code);
  await refuses(again(a), 403);
  await room.decide(ORG, owner, m.code, b, "block");
  await refuses(again(b), 403);
  await refuses(again(outsider), 403);
  await room.finish(ORG, owner, m.code);
  await refuses(again(owner), 410);
});

test("a restart of the video server does not end a long meeting", { skip }, async () => {
  const m = await make(5), status = async () => (await meetings.loadMeeting(ORG, owner, m.id)).status;
  await room.join(ORG, owner, m.code, m.password, "localhost");
  await all("UPDATE meeting_members SET in_room = 1 WHERE meeting_id = ? AND user_id = ?", m.id, owner);
  await meetings.closeForgotten(at(70));
  assert.equal(await status(), "live"); // they may be on their way back
  await meetings.closeForgotten(at(75));
  assert.equal(await status(), "ended");
});

test("a meeting nobody ended is closed when it is over and empty", { skip }, async () => {
  const m = await make(5);
  await meetings.closeForgotten(at(20));
  assert.equal((await meetings.loadMeeting(ORG, owner, m.id)).status, "scheduled");
  await meetings.closeForgotten(at(70));
  assert.equal((await meetings.loadMeeting(ORG, owner, m.id)).status, "ended");
});
