// Works on a real database, so only on a throwaway copy:
//   DB_NAME=<copy ending in _test> node --test --test-force-exit tests/punch.test.mjs
// The whole way of a face is only tested with FACE_TEST_PHOTO=<a clear JPEG of one face looking straight>; no photo of a person is kept here.
import test, { before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";

const skip = !String(process.env.DB_NAME ?? "").endsWith("_test") && "needs a database whose name ends in _test";
const ORG = 1, OFFICE = "103.55.10.20", HOME = "49.36.1.2", HERE = { lat: 28.6139, lng: 77.209 }, ORIGIN = "http://localhost:3000";
process.env.JWT_SECRET ??= "test-secret";
let url, conn, jwt, owner, hr, worker, other, sync, net, face, math, proof, P;
const all = async (sql, ...p) => (await conn.query(sql, p))[0];
const sha = (v, as = "hex") => crypto.createHash("sha256").update(v).digest(as);

// ---------------------------------------------------------------- a phone or browser that behaves

const keyPair = () => crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const pub = (k) => k.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const sign = (k, text, web) => crypto.sign("sha256", Buffer.from(text), { key: k.privateKey, dsaEncoding: web ? "ieee-p1363" : "der" }).toString("base64");
const token = (id, sid) => jwt.sign({ user_id: id, ...(sid ? { sid, client: "mobile" } : {}) }, process.env.JWT_SECRET);
async function call(me, path, { method = "GET", body, ip = OFFICE, forward } = {}) {
  const res = await fetch(`${url}${path}${path.includes("?") ? "&" : "?"}org_id=${ORG}`, { method, headers: { Authorization: `Bearer ${me.token}`, "X-Forwarded-For": forward ?? ip, ...(body && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}) }, body: body instanceof FormData ? body : body && JSON.stringify(body) });
  return { status: res.status, ...(await res.json()) };
}
const ok = (r) => { assert.equal(r.status, 200, r.message); return r.data; };
const refused = (r, code) => { assert.notEqual(r.status, 200, `should be refused with ${code}`); assert.equal(r.code, code, r.message); return r; };
const text = (q, p = {}, extra = "") => P.textToSign(q, p, extra);
const ask = async (me, purpose, method) => ok(await call(me, "/question", { method: "POST", body: { purpose, method } }));
const at = (o = {}) => ({ lat: HERE.lat.toFixed(6), lng: HERE.lng.toFixed(6), accuracy: "12", mocked: false, ...o });

async function register(me) {
  me.key = keyPair();
  const q = await ask(me, "device");
  const d = ok(await call(me, "/device", { method: "POST", body: { question_id: q.id, device_key: pub(me.key), name: "Test device", os: me.web ? "web" : "android", signature: sign(me.key, text(q, {}, pub(me.key)), me.web) } }));
  me.device = d.device.id;
  return d;
}
const approve = async (id) => ok(await call(hr, `/manage/devices/${id}/decision`, { method: "POST", body: { approve: true } }));
async function punchBody(me, { position = {}, signer = me.key, change = {}, method = "button", q } = {}) {
  q ??= await ask(me, "punch", method);
  const p = at(position), t = text(q, p);
  const body = { question_id: q.id, device_id: me.device, ...p, mocked: p.mocked ? "1" : "0", signature: sign(signer, t, me.web) };
  if (method === "fingerprint") { if (me.web) body.passkey = passkeyGet(me, t); else body.finger_signature = sign(me.finger, t); }
  return { ...body, ...change };
}
const punch = async (me, o = {}) => call(me, "/", { method: "POST", ip: o.ip, forward: o.forward, body: await punchBody(me, o) });

// a passkey chip (WebAuthn), as in a laptop
const cbor = (v) => {
  const head = (major, n) => (n < 24 ? Buffer.from([major << 5 | n]) : n < 256 ? Buffer.from([major << 5 | 24, n]) : Buffer.from([major << 5 | 25, n >> 8, n & 255]));
  if (typeof v === "number") return v < 0 ? head(1, -1 - v) : head(0, v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
};
const authData = (flags, count, more = Buffer.alloc(0)) => { const c = Buffer.alloc(4); c.writeUInt32BE(count); return Buffer.concat([sha("localhost", "buffer"), Buffer.from([flags]), c, more]); };
const client = (type, t, origin = ORIGIN) => Buffer.from(JSON.stringify({ type, challenge: sha(t, "base64url"), origin, crossOrigin: false }));
const b64 = (b) => b.toString("base64url");
function passkeyNew(me, t) {
  me.finger = keyPair(); me.fingerId = crypto.randomBytes(16); me.count = 0;
  const { x, y } = me.finger.publicKey.export({ format: "jwk" });
  const key = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, "base64url")], [-3, Buffer.from(y, "base64url")]]));
  const data = authData(0x45, 0, Buffer.concat([Buffer.alloc(16), Buffer.from([0, 16]), me.fingerId, key]));
  return { id: b64(me.fingerId), rawId: b64(me.fingerId), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(client("webauthn.create", t)), attestationObject: b64(cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", data]]))) } };
}
function passkeyGet(me, t, { flags = 0x05, origin } = {}) {
  const data = authData(flags, ++me.count), c = client("webauthn.get", t, origin);
  return { id: b64(me.fingerId), rawId: b64(me.fingerId), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(c), authenticatorData: b64(data), signature: b64(crypto.sign("sha256", Buffer.concat([data, sha(c, "buffer")]), me.finger.privateKey)) } };
}

const place = (o = {}) => ({ name: "Head office", ...HERE, radius_m: 100, methods: ["button", "fingerprint", "face"], network: "always", everyone: true, ...o });
const today = () => P.officeTime().slice(0, 10);
const row = async (u) => (await all("SELECT DATE_FORMAT(check_in,'%Y-%m-%d %H:%i:%s') ci, DATE_FORMAT(check_out,'%Y-%m-%d %H:%i:%s') co, attendance_status s FROM attendance WHERE user_id = ? AND org_id = ? AND attendance_date = ?", u, ORG, today()))[0];
const clear = async (u) => { await all("DELETE l FROM user_attendance_logs l JOIN attendance a ON a.id = l.attendance_id WHERE a.user_id = ? AND a.attendance_date = ?", u, today()); await all("DELETE FROM attendance WHERE user_id = ? AND attendance_date = ?", u, today()); await all("DELETE FROM location_punches WHERE user_id = ?", u); await all("DELETE FROM punch_refusals WHERE user_id = ?", u); };
/** Moves the morning punch back, so that somebody can go home. */
const earlier = async (u, minutes) => { await all("UPDATE location_punches SET punch_at = punch_at - INTERVAL ? MINUTE WHERE user_id = ?", minutes, u); await all("UPDATE attendance SET check_in = check_in - INTERVAL ? MINUTE WHERE user_id = ? AND attendance_date = ?", minutes, u, today()); };

before(async () => {
  if (skip) return;
  conn = (await import("../db/connect.js")).pool.promise();
  await (await import("../db/ensureAccessSchema.js")).ensureAccessSchema();
  const { ensurePunchSchema } = await import("../db/ensurePunchSchema.js");
  await ensurePunchSchema(); await ensurePunchSchema(); // safe to repeat
  await (await import("../db/ensureMobileSchema.js")).ensureMobileSchema();
  jwt = (await import("jsonwebtoken")).default;
  [sync, net, face, math, proof, P] = await Promise.all(["../services/sync/attendanceAllSync.js", "../services/punch/network.js", "../services/punch/face.js", "../services/punch/faceMath.js", "../services/punch/proof.js", "../services/punch/punch.js"].map((f) => import(f)));
  const express = (await import("express")).default, app = express();
  app.use(express.json()); app.use("/p", (await import("../routes/punch.routes.js")).default);
  url = await new Promise((done) => { const s = app.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${s.address().port}/p`)); });
  for (const t of ["punch_locations", "punch_devices", "punch_faces", "punch_challenges", "location_punches", "punch_refusals", "organization_ips"]) await all(`DELETE FROM ${t}`);
  const role = async (name, n) => (await all("SELECT DISTINCT ur.user_id AS id FROM apt_user_roles ur JOIN apt_roles r ON r.id = ur.role_id JOIN apt_org_members m ON m.user_id = ur.user_id AND m.org_id = ? AND m.is_active = 1 WHERE r.role_name = ? AND ur.org_id = ? ORDER BY 1 LIMIT ?", ORG, name, ORG, n)).map((r) => r.id);
  const [[{ owner: o }], [h], [a, b]] = await Promise.all([all("SELECT owner_id AS owner FROM apt_organizations WHERE id = ?", ORG), role("hr", 1), role("employee", 2)]);
  await all("DELETE FROM org_employee_sub_features_access WHERE employee_id IN (?)", [a, b]);
  const person = (id, web = true) => ({ id, web, token: token(id) });
  owner = person(o); hr = person(h); worker = person(a); other = person(b);
  await clear(a); await clear(b); await clear(h);
});

test("punching", { skip }, async (t) => {
  let placeId;
  await t.test("HR sees the page at first, and it stays off once it was switched off", async () => {
    const { ensurePunchSchema } = await import("../db/ensurePunchSchema.js"), { loadMyAccess } = await import("../services/access/featureAccess.js");
    const shown = async (p) => Boolean((await loadMyAccess(ORG, p.id)).features["punch-locations"]);
    const off = () => all("DELETE a FROM org_employee_sub_features_access a JOIN apt_sub_features s ON s.id = a.sub_feature_id WHERE s.sub_feature_path = 'punch-locations'");
    await off(); await ensurePunchSchema();
    assert.equal(await shown(hr), true); assert.equal(await shown(worker), false);
    const { id } = ok(await call(hr, "/manage/places", { method: "POST", body: place() }));
    await off(); await ensurePunchSchema();
    assert.equal(await shown(hr), false, "a place exists already, so nothing is switched on again");
    ok(await call(hr, `/manage/places/${id}`, { method: "DELETE" }));
  });

  await t.test("only people with the permission manage places, and wrong values are refused", async () => {
    assert.equal((await call(worker, "/manage")).status, 403);
    assert.equal((await call(worker, "/manage/places", { method: "POST", body: place() })).status, 403);
    for (const bad of [{ lat: "" }, { lat: 0, lng: 0 }, { lat: 91 }, { radius_m: 5 }, { radius_m: 1e6 }, { methods: [] }, { methods: ["magic"] }, { name: " " }, { network: "never" }, { everyone: false }]) assert.equal((await call(hr, "/manage/places", { method: "POST", body: place(bad) })).status, 400, JSON.stringify(bad));
    placeId = ok(await call(hr, "/manage/places", { method: "POST", body: place() })).id;
  });

  await t.test("without an approved device nothing works, not even with the right password", async () => {
    assert.equal((await call({ token: "x" }, "/me")).status, 401);
    const me = ok(await call(worker, "/me"));
    assert.deepEqual([me.next, me.device, me.places.length, me.on_office_network], ["in", null, 1, false]);
    assert.ok(!JSON.stringify(me).includes("28.61"), "the coordinates of the office are not told");
    worker.key = keyPair(); worker.device = 1;
    refused(await punch(worker), "device_unknown");
    const d = await register(worker);
    assert.equal(d.device.status, "pending");
    refused(await punch(worker), "device_pending");
    assert.equal((await call(worker, `/manage/devices/${worker.device}/decision`, { method: "POST", body: { approve: true } })).status, 403);
    await approve(worker.device);
  });

  await t.test("the office network is needed, and a made-up header does not help", async () => {
    refused(await punch(worker), "not_on_network");
    const o = ok(await call(hr, "/manage"));
    assert.deepEqual(o.my_network, { ip: OFFICE, known: false, local: false });
    ok(await call(hr, "/manage/network", { method: "POST", body: { label: "Office" } }));
    refused(await punch(worker, { ip: HOME }), "not_on_network");
    refused(await punch(worker, { forward: `${OFFICE}, ${HOME}` }), "not_on_network"); // what nginx passes on when somebody adds the header at home
    refused(await punch(worker, { forward: "127.0.0.1" }), "not_on_network");
  });

  await t.test("the place decides: too far, not exact, fake or unreadable is refused", async () => {
    const north = (m) => (HERE.lat + m / 111195).toFixed(6);
    assert.match(refused(await punch(worker, { position: { lat: north(140) } }), "outside").message, /140 m from Head office/);
    refused(await punch(worker, { position: { lat: "19.076000", lng: "72.877700" } }), "outside");
    refused(await punch(worker, { position: { accuracy: "900" } }), "not_exact");
    refused(await punch(worker, { position: { mocked: true } }), "mocked");
    for (const p of [{ lat: "NaN" }, { lat: "" }, { lng: "200" }, { accuracy: "-1" }, { lat: "28.6,1" }]) refused(await punch(worker, { position: p }), "no_position");
    assert.equal(await row(worker.id), undefined);
  });

  await t.test("a request cannot be changed, repeated, borrowed or kept for later", async () => {
    const far = await punchBody(worker, { position: { lat: "19.076000", lng: "72.877700" } });
    refused(await call(worker, "/", { method: "POST", body: { ...far, lat: at().lat, lng: at().lng } }), "bad_signature"); // position exchanged after signing
    refused(await call(worker, "/", { method: "POST", body: await punchBody(worker, { position: { mocked: true }, change: { mocked: "0" } }) }), "bad_signature");
    refused(await punch(worker, { signer: keyPair() }), "bad_signature"); // a script without the key
    refused(await call(worker, "/", { method: "POST", body: (({ signature, ...b }) => b)(await punchBody(worker)) }), "bad_signature");
    const used = await punchBody(worker, { position: { accuracy: "900" } });
    refused(await call(worker, "/", { method: "POST", body: used }), "not_exact");
    refused(await call(worker, "/", { method: "POST", body: used }), "question_used");
    const old = await ask(worker, "punch", "button");
    await all("UPDATE punch_challenges SET expires_at = NOW() - INTERVAL 1 SECOND WHERE id = ?", old.id);
    refused(await punch(worker, { q: old }), "question_old");
    const mine = await ask(worker, "punch", "button");
    refused(await punch(Object.assign(other, { key: worker.key, device: worker.device }), { q: mine }), "question_old"); // somebody else's question
    refused(await punch(other), "device_unknown"); // somebody else's device
    const setup = await ask(worker, "device");
    refused(await punch(worker, { q: setup }), "question_old"); // a question for something else
    await all("DELETE FROM punch_refusals");
  });

  await t.test("too many tries that look like cheating are stopped", async () => {
    for (let i = 0; i < 8; i++) refused(await punch(worker, { signer: keyPair() }), "bad_signature");
    assert.equal((await call(worker, "/question", { method: "POST", body: { purpose: "punch", method: "button" } })).status, 429);
    const log = ok(await call(hr, "/manage/log"));
    assert.equal(log.refusals.length, 8);
    await all("DELETE FROM punch_refusals");
  });

  await t.test("in, out, and the same calculation as the machine", async () => {
    const both = await Promise.all([punchBody(worker), punchBody(worker)]);
    const done = await Promise.all(both.map((body) => call(worker, "/", { method: "POST", body })));
    assert.deepEqual(done.map((d) => d.status).sort(), [200, 409], "two at once count once");
    const first = await row(worker.id);
    assert.ok(first.ci && !first.co);
    assert.ok(Math.abs(new Date(`${first.ci.replace(" ", "T")}+05:30`) - Date.now()) < 20_000, "the time of the server");
    refused(await punch(worker), "too_soon");
    if (P.officeTime().slice(11, 13) < "10") return; // moving the morning back would reach yesterday
    await earlier(worker.id, 540);
    const { ci } = await row(worker.id);
    assert.equal(ok(await punch(worker)).action, "out");
    const mine = await row(worker.id);
    assert.equal(mine.ci, ci); assert.ok(mine.co > ci);

    // the machine comes by every minute and only knows its own punches: it must not undo anything
    const machine = `${today()} ${ci.slice(11, 14)}${ci.slice(14, 16) === "59" ? "59:59" : `${String(Number(ci.slice(14, 16)) + 1).padStart(2, "0")}:00`}`;
    for (let i = 0; i < 2; i++) await sync.updateAttendanceFromPunches(worker.id, ORG, [machine]);
    assert.deepEqual(await row(worker.id), mine);

    // and somebody who used only the machine at the same times gets the same result
    await sync.updateAttendanceFromPunches(other.id, ORG, [mine.ci, mine.co]);
    assert.deepEqual(await row(other.id), mine);
    const { loadPolicyDays } = await import("../services/policy/policyDays.js"), { getPolicy } = await import("../services/policy/attendancePolicy.js");
    const days = await loadPolicyDays(ORG, [worker.id, other.id], today(), today(), await getPolicy(ORG));
    const [a, b] = [worker, other].map((p) => { const { check_in, check_out, status, is_late, late_by_min, early_by_min, duration_min } = days.get(p.id).get(today()); return { check_in, check_out, status, is_late, late_by_min, early_by_min, duration_min }; });
    assert.deepEqual(a, b);
    await clear(other.id);
  });

  await t.test("one device for one person, one phone and one browser each", async () => {
    const q = await ask(other, "device"), key = worker.key;
    refused(await call(other, "/device", { method: "POST", body: { question_id: q.id, device_key: pub(key), signature: sign(key, text(q, {}, pub(key)), true) } }), "device_shared");
    const old = { ...worker };
    await register(worker);
    ok(await call(hr, "/manage")); await approve(worker.device);
    refused(await punch(old), "device_unknown");
    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }), r = await ask(other, "device");
    refused(await call(other, "/device", { method: "POST", body: { question_id: r.id, device_key: pub(rsa), signature: "x" } }), "bad_key");
  });

  await t.test("nobody approves their own device, except the owner", async () => {
    await register(hr);
    assert.equal((await call(hr, `/manage/devices/${hr.device}/decision`, { method: "POST", body: { approve: true } })).status, 403);
    await register(owner);
    ok(await call(owner, `/manage/devices/${owner.device}/decision`, { method: "POST", body: { approve: true } }));
  });

  await t.test("fingerprint in the browser", async () => {
    await clear(worker.id);
    const none = await ask(worker, "punch", "fingerprint"), p = at(), t0 = text(none, p);
    refused(await call(worker, "/", { method: "POST", body: { question_id: none.id, device_id: worker.device, ...p, mocked: "0", signature: sign(worker.key, t0, true) } }), "finger_missing");
    const q = await ask(worker, "finger");
    const set = ok(await call(worker, "/fingerprint", { method: "POST", body: { question_id: q.id, device_id: worker.device, signature: sign(worker.key, text(q), true), passkey: passkeyNew(worker, text(q)) } }));
    assert.equal(set.device.fingerprint, true);
    const again = await ask(worker, "finger");
    refused(await call(worker, "/fingerprint", { method: "POST", body: { question_id: again.id, device_id: worker.device, signature: sign(worker.key, text(again), true), passkey: passkeyNew({ ...worker }, text(again)) } }), "finger_exists");
    const bad = async (make) => { const x = await ask(worker, "punch", "fingerprint"), s = text(x, p); return call(worker, "/", { method: "POST", body: { question_id: x.id, device_id: worker.device, ...p, mocked: "0", signature: sign(worker.key, s, true), passkey: make(s) } }); };
    refused(await bad(() => undefined), "finger_bad");
    refused(await bad((s) => passkeyGet(worker, s, { flags: 0x01 })), "finger_bad"); // touched, but no finger was checked
    refused(await bad((s) => passkeyGet(worker, s, { origin: "https://evil.example" })), "finger_bad");
    refused(await bad(() => passkeyGet(worker, "something else")), "finger_bad");
    refused(await bad((s) => { const w = { ...worker, finger: keyPair() }; return passkeyGet(w, s); }), "finger_bad");
    assert.equal(ok(await punch(worker, { method: "fingerprint" })).method, "fingerprint");
  });

  await t.test("the app: own kind of key, own fingerprint key, and mobile data only where it is allowed", async () => {
    await clear(other.id);
    const sid = crypto.randomUUID();
    const columns = (await all("SHOW COLUMNS FROM mobile_sessions")).filter((c) => c.Null === "NO" && c.Default == null && !c.Extra.includes("auto"));
    const known = { id: sid, user_id: other.id, org_id: ORG, expires_at: new Date(Date.now() + 864e5) };
    await all("INSERT INTO mobile_sessions SET ?", Object.fromEntries(columns.map((c) => [c.Field, known[c.Field] ?? (/int/.test(c.Type) ? 0 : /date|time/.test(c.Type) ? new Date(Date.now() + 864e5) : "x")])));
    const app = { id: other.id, web: false, token: token(other.id, sid) };
    await register(app); await approve(app.device);
    app.finger = keyPair();
    const q = await ask(app, "finger"), k = pub(app.finger), s = text(q, {}, k);
    refused(await call(app, "/fingerprint", { method: "POST", body: { question_id: q.id, device_id: app.device, finger_key: k, signature: sign(app.key, s), finger_signature: sign(app.key, s) } }), "finger_bad");
    const q2 = await ask(app, "finger"), s2 = text(q2, {}, k);
    ok(await call(app, "/fingerprint", { method: "POST", body: { question_id: q2.id, device_id: app.device, finger_key: k, signature: sign(app.key, s2), finger_signature: sign(app.finger, s2) } }));
    refused(await punch(app, { ip: HOME }), "not_on_network");
    ok(await call(hr, `/manage/places/${placeId}`, { method: "PUT", body: place({ network: "web_only", methods: ["fingerprint"] }) }));
    refused(await punch(app, { ip: HOME }), "method_off");
    refused(await punch(worker, { ip: HOME, method: "fingerprint" }), "not_on_network"); // the website never without the network
    const thief = { ...app, finger: app.key };
    refused(await punch(thief, { ip: HOME, method: "fingerprint" }), "finger_bad");
    assert.equal(ok(await punch(app, { ip: HOME, method: "fingerprint" })).action, "in");
    assert.equal(ok(await call(hr, "/manage/log")).punches[0].platform, "app");
  });

  await t.test("a place for chosen people, or switched off", async () => {
    ok(await call(hr, `/manage/places/${placeId}`, { method: "PUT", body: place({ everyone: false, user_ids: [other.id] }) }));
    assert.equal(ok(await call(worker, "/me")).places.length, 0);
    refused(await punch(worker), "no_place");
    ok(await call(hr, `/manage/places/${placeId}`, { method: "PUT", body: place({ is_active: false }) }));
    refused(await punch(worker), "no_place");
    ok(await call(hr, `/manage/places/${placeId}`, { method: "PUT", body: place() }));
  });

  await t.test("the old way in is closed", async () => {
    const express = (await import("express")).default, app = express();
    app.use(express.json()); app.use("/a", (await import("../routes/attendance.routes.js")).default);
    const s = await new Promise((done) => { const x = app.listen(0, "127.0.0.1", () => done(x)); });
    for (const p of ["check-in", "check-out"]) assert.equal((await fetch(`http://127.0.0.1:${s.address().port}/a/${p}?org_id=${ORG}`, { method: "POST", headers: { Authorization: `Bearer ${worker.token}` } })).status, 410);
    s.close();
  });

  await t.test("a face, from setting up to punching", { skip: !process.env.FACE_TEST_PHOTO && "needs FACE_TEST_PHOTO" }, async () => {
    const jpeg = (await import("jpeg-js")).default, photo = jpeg.decode(fs.readFileSync(process.env.FACE_TEST_PHOTO), { useTArray: true });
    const [seen] = await face.lookAt([fs.readFileSync(process.env.FACE_TEST_PHOTO)]);
    assert.equal(seen.faces, 1);
    // moves the middle of the face sideways, as if the head was turned, or cuts closer
    const [nx, ny] = seen.nose;
    const change = (move, wide = 1, high = 1, zoom = 1) => {
      const out = Buffer.alloc(photo.data.length);
      for (let y = 0; y < photo.height; y++) for (let x = 0; x < photo.width; x++) {
        const g = Math.exp(-(((x - nx) / (seen.size * wide)) ** 2) - ((y - ny) / (seen.size * high)) ** 2), i = (y * photo.width + x) * 4;
        const sx = Math.round(Math.min(photo.width - 1, Math.max(0, nx + (x - nx) / zoom - move * seen.size * g))), sy = Math.round(Math.min(photo.height - 1, Math.max(0, ny + (y - ny) / zoom)));
        for (let c = 0; c < 4; c++) out[i + c] = photo.data[(sy * photo.width + sx) * 4 + c];
      }
      return jpeg.encode({ data: out, width: photo.width, height: photo.height }, 92).data;
    };
    const turned = async (side) => { for (const [m, w, h] of [[0.35, 0.32, 0.35], [0.4, 0.36, 0.5], [0.38, 0.34, 0.42]]) { const b = change(m * side, w, h); if ((await face.lookAt([b]))[0].turn * side > 0.225) return b; } throw new Error("this photo cannot be used for the test"); };
    const pictures = { straight: change(0), closer: change(0, 1, 1, 1.35), left: await turned(1), right: await turned(-1) }, make = (pose) => pictures[pose];
    const send = async (me, path, q, frames, position, extra = {}) => {
      const f = new FormData(), body = { question_id: q.id, device_id: me.device, ...(position ? { ...position, mocked: "0" } : {}), ...extra, signature: sign(me.key, text(q, position ?? {}, P.framesHash(frames)), me.web) };
      for (const [k, v] of Object.entries(body)) f.append(k, String(v));
      frames.forEach((b, i) => f.append("frames", new Blob([b], { type: "image/jpeg" }), `${i}.jpg`));
      return call(me, path, { method: "POST", body: f });
    };
    await clear(worker.id);
    let q = await ask(worker, "face");
    refused(await send(worker, "/face", q, q.poses.map(() => make("straight")), null, { consent: "1" }), "face_pose"); // a photo held still
    q = await ask(worker, "face");
    refused(await send(worker, "/face", q, q.poses.map((p) => make(p))), "no_consent");
    q = await ask(worker, "face");
    assert.deepEqual(ok(await send(worker, "/face", q, q.poses.map((p) => make(p)), null, { consent: "1" })).face, { approved: false, pending: true });
    const waiting = ok(await call(hr, "/manage")).faces.find((f) => f.user_id === worker.id);
    assert.match(ok(await call(hr, `/manage/faces/${waiting.id}/photo`)).picture, /^data:image\/jpeg;base64,\/9j\//);
    q = await ask(worker, "punch", "face");
    refused(await send(worker, "/", q, q.poses.map((p) => make(p)), at()), "face_missing");
    ok(await call(hr, `/manage/faces/${waiting.id}/decision`, { method: "POST", body: { approve: true } }));
    const [kept] = await all("SELECT vector, photo FROM punch_faces WHERE user_id = ?", worker.id);
    assert.equal(kept.photo, null, "the photo is deleted once HR has decided");
    q = await ask(worker, "punch", "face");
    const swapped = q.poses.map((p) => make(p)), f = await send(worker, "/", { ...q, nonce: "x" }, swapped, at());
    refused(f, "bad_signature");
    q = await ask(worker, "punch", "face");
    const done = await send(worker, "/", q, q.poses.map((p) => make(p)), at());
    assert.equal(ok(done).method, "face");
    // somebody else's stored face does not open it, and cannot even be read under another name
    await all("UPDATE punch_faces SET vector = ? WHERE user_id = ?", P.packVector(math.unit(Array.from({ length: 128 }, (_, i) => Math.sin(i * 7))), P.faceOwner(ORG, worker.id)), worker.id);
    await clear(worker.id);
    q = await ask(worker, "punch", "face");
    refused(await send(worker, "/", q, q.poses.map((p) => make(p)), at()), "face_other");
    assert.throws(() => P.unpackVector(kept.vector, P.faceOwner(ORG, other.id)));
  });
});

test("distance, network and pictures", { skip }, () => {
  assert.ok(Math.abs(proof.metres({ lat: 28.6139, lng: 77.209 }, { lat: 19.076, lng: 72.8777 }) - 1148e3) < 5e3); // Delhi to Mumbai
  assert.equal(proof.metres(HERE, HERE), 0);
  assert.ok(net.sameNetwork("2401:4900:1c5a:9d1::1", "2401:4900:1c5a:9d1:abcd:1:2:3") && !net.sameNetwork("2401:4900:1c5a:9d1::1", "2401:4900:1c5a:9d2::1"));
  assert.equal(net.plainIp("::ffff:10.0.0.1"), "10.0.0.1"); assert.equal(net.plainIp("no"), "");
  assert.equal(net.clientIp({ socket: { remoteAddress: "8.8.8.8" }, headers: { "x-forwarded-for": "1.1.1.1" } }), "8.8.8.8");
  const v = math.unit([1, 2, 3]), good = (turn, share = 0.4) => ({ faces: 1, size: 200, share, turn, vector: v, live: 0.99 });
  const poses = ["straight", "left", "closer"], says = (seen, code, p = poses) => assert.throws(() => face.judge(seen, p), (e) => e.code === code);
  assert.ok(face.judge([good(0), good(0.3), good(0, 0.6)], poses));
  says([good(0), good(0), good(0, 0.6)], "face_pose"); says([good(0), good(-0.3), good(0, 0.6)], "face_pose"); says([good(0), good(0.3), good(0)], "face_pose");
  says([{ ...good(0), live: 0.1 }, good(0.3), good(0, 0.6)], "face_not_live"); says([good(0), { ...good(0.3), faces: 2 }, good(0, 0.6)], "face_many"); says([good(0), { faces: 0 }, good(0, 0.6)], "face_none");
  says([good(0), { ...good(0.3), vector: math.unit([3, -2, 0]) }, good(0, 0.6)], "face_changed"); says([good(0)], "face_missing");
  for (let i = 0; i < 30; i++) { const r = face.randomPoses(); assert.equal(r[0], "straight"); assert.equal(new Set(r).size, 3); }
  const image = { width: 2, height: 1, data: Uint8Array.from([1, 0, 0, 255, 2, 0, 0, 255]) };
  assert.deepEqual([...math.upright(image, 6).data].filter((_, i) => i % 4 === 0), [1, 2]); assert.equal(math.upright(image, 6).height, 2);
  assert.deepEqual([...math.upright(image, 3).data].filter((_, i) => i % 4 === 0), [2, 1]);
});

test("the check of the app with Google", { skip }, async () => {
  const { checkApp } = await import("../services/punch/appCheck.js"), key = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  const base = { platform: "app", os: "android", data: "hello", token: "t" };
  assert.equal(await checkApp(base), false, "off until it is set up");
  Object.assign(process.env, { PLAY_INTEGRITY_PROJECT: "1", PLAY_INTEGRITY_EMAIL: "a@b.c", PLAY_INTEGRITY_KEY: key });
  const google = (change = {}, status = 200) => async (u) => (u.includes("oauth2") ? { ok: true, json: async () => ({ access_token: "x", expires_in: 3600 }) } : { ok: status === 200, status, json: async () => ({ tokenPayloadExternal: { requestDetails: { requestPackageName: "com.hrmsportal.app", requestHash: sha("hello", "base64url"), timestampMillis: String(Date.now()), ...change.request }, appIntegrity: { appRecognitionVerdict: "PLAY_RECOGNIZED", packageName: "com.hrmsportal.app", ...change.app }, deviceIntegrity: { deviceRecognitionVerdict: change.device ?? ["MEETS_DEVICE_INTEGRITY"] } } }) });
  const code = (c) => (e) => e.code === c;
  try {
    assert.equal(await checkApp(base, google()), true);
    await assert.rejects(checkApp({ ...base, token: "" }, google()), code("app_unchecked"));
    for (const c of [{ device: [] }, { app: { appRecognitionVerdict: "UNRECOGNIZED_VERSION" } }, { request: { requestHash: "x" } }, { request: { timestampMillis: "1" } }, { request: { requestPackageName: "other" } }]) await assert.rejects(checkApp(base, google(c)), code("app_not_original"));
    await assert.rejects(checkApp(base, google({}, 500)), code("app_check_down"));
  } finally { for (const k of ["PROJECT", "EMAIL", "KEY"]) delete process.env[`PLAY_INTEGRITY_${k}`]; }
});
