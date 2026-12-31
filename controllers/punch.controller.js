import * as m from "../services/punch/manage.js";
import { clientIp } from "../services/punch/network.js";
import * as p from "../services/punch/punch.js";

const answer = (res, status, body) => { res.setHeader("Cache-Control", "no-store"); return res.status(status).json(body); };
const run = (work) => async (req, res) => {
  try {
    return answer(res, 200, { success: true, data: (await work(req)) ?? null });
  } catch (err) {
    if (!err.status) console.error("punch:", err);
    return answer(res, err.status || 500, { success: false, code: err.status ? err.code : undefined, message: err.status ? err.message : "Something went wrong. Please try again." });
  }
};
/** Phone app or website: the session says it, not the request. */
const who = (req) => ({ orgId: req.org_id, userId: Number(req.user.user_id), platform: req.user.client === "mobile" && req.user.sid ? "app" : "web", ip: clientIp(req) });
/** The same, and a refusal is written down for management. */
const guarded = (purpose, work) => run(async (req) => {
  const me = who(req);
  try { return await work(me, req.body ?? {}, req); }
  catch (e) { if (e.status) await p.noteRefusal(me, purpose, req.body, e); throw e; }
});
const isJpeg = (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const frames = (req) => (req.files ?? []).filter((f) => f.fieldname === "frames" && isJpeg(f.buffer)).map((f) => f.buffer);
/** With pictures everything arrives as text. */
const parsed = (body) => { if (typeof body.passkey === "string") { try { body.passkey = JSON.parse(body.passkey); } catch { body.passkey = null; } } return body; };

const keyOf = (req) => (/^[0-9a-f]{64}$/.test(String(req.query.device ?? "")) ? req.query.device : null);
export const getMine = run((req) => p.getMine({ ...who(req), key: keyOf(req) }));
export const postQuestion = run((req) => p.ask({ ...who(req), purpose: req.body?.purpose, method: req.body?.method }));
export const postDevice = guarded("device", (me, body) => p.addDevice(me, body));
export const postFingerprint = guarded("fingerprint", (me, body) => p.addFingerprint(me, body));
export const postFace = guarded("face", (me, body, req) => p.addFace(me, body, frames(req)));
export const deleteFace = run((req) => p.removeMyFace(who(req), keyOf(req)));
export const postPunch = guarded("punch", (me, body, req) => p.punch(me, parsed(body), frames(req)));

const actor = (req) => [req.org_id, Number(req.user.user_id)];
/** Owner, admin and HR have no list of permissions: they may do everything. */
const may = (req, permission) => !req.feature_access || req.feature_access.granted_permissions.includes(permission);
export const getOverview = run(async (req) => ({ ...(await m.overview(...actor(req), clientIp(req))), can: { edit: may(req, "update"), remove: may(req, "delete") } }));
export const getLog = run((req) => m.dayLog(req.org_id, req.query.date));
export const postPlace = run((req) => m.savePlace(...actor(req), null, req.body ?? {}));
export const putPlace = run((req) => m.savePlace(...actor(req), req.params.id, req.body ?? {}));
export const deletePlace = run((req) => m.removePlace(...actor(req), req.params.id));
export const postNetwork = run((req) => m.addMyNetwork(...actor(req), clientIp(req), req.body?.label));
export const postDeviceDecision = run((req) => m.decideDevice(...actor(req), req.params.id, req.body?.approve === true));
export const deleteDevice = run((req) => m.removeDevice(...actor(req), req.params.id));
export const postFaceDecision = run((req) => m.decideFace(...actor(req), req.params.id, req.body?.approve === true));
export const deletePersonFace = run((req) => m.removeFace(...actor(req), req.params.id));
export const getFacePhoto = run((req) => m.facePhoto(req.org_id, req.params.id));
