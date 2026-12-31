import uploadToCloudinary, { destroyFromCloudinary } from "../config/cloudinary.js";
import * as s from "../services/documents/requests.js";
import { DOCUMENT_TYPES, typeOf } from "../services/documents/types.js";

const run = (work) => async (req, res) => {
  try {
    const data = await work(req);
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ success: true, data: data ?? null });
  } catch (err) {
    if (!err.status) console.error("document requests:", err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Something went wrong. Please try again." });
  }
};
const ids = (req) => ({ orgId: req.org_id, actorId: req.user.user_id });

export const getTypes = run(async () => DOCUMENT_TYPES);
export const getMine = run(async (req) => ({ now: new Date(), requests: await s.listMine(req.org_id, req.user.user_id) }));
export const getAll = run(async (req) => ({ now: new Date(), requests: await s.listAll(req.org_id) }));
export const postRequest = run((req) => {
  const b = req.body ?? {};
  return s.createRequests({ ...ids(req), userIds: b.user_ids, documents: b.documents, otherLabel: b.other_label, dueAt: b.due_at, note: b.note, skipExisting: b.skip_existing !== false });
});
export const patchRequest = run((req) => s.extendRequest({ ...ids(req), id: req.params.id, dueAt: req.body?.due_at }));
export const postCancel = run((req) => s.cancelRequest({ ...ids(req), id: req.params.id }));
export const postSendBack = run((req) => s.sendBack({ ...ids(req), itemId: req.params.id, reason: req.body?.reason, dueAt: req.body?.due_at }));

/** What the file really is, not what the browser says. */
function kindOf(b) {
  if (b.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image";
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image";
  if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image";
  return null;
}
/** Pictures smaller than this cannot be read. */
const MIN_SIDE = 800, MIN_PHOTO_SIDE = 300;

export const postUpload = run(async (req) => {
  const orgId = req.org_id, userId = req.user.user_id, itemId = req.params.id;
  const item = await s.openItem(orgId, userId, itemId);
  const details = s.checkDetails(item.doc_type, req.body);
  const wanted = typeOf(item.doc_type)?.files ?? [];
  const chosen = wanted.map((w) => ({ ...w, file: (req.files ?? []).find((f) => f.fieldname === w.field) }));
  const missing = chosen.filter((c) => !c.file);
  if (missing.length) throw s.fail(400, `Add the file: ${missing.map((m) => m.label.toLowerCase()).join(", ")}.`);
  const photo = item.doc_type === "passport_photo";
  for (const c of chosen) {
    const kind = kindOf(c.file.buffer);
    if (!kind || (photo && kind !== "image")) throw s.fail(400, photo ? "The photo must be a JPG, PNG or WebP picture." : `${c.label}: use a clear picture or a PDF.`);
  }
  const stored = [];
  const remove = (all) => Promise.all(all.filter((a) => a.public_id).map((a) => destroyFromCloudinary(a.public_id, a.resource_type || "image").catch((e) => console.error("document cleanup:", e.message))));
  try {
    for (const c of chosen) {
      const r = await uploadToCloudinary(c.file.buffer, "employee_documents", "auto");
      stored.push({ field: c.field, name: c.file.originalname, url: r.secure_url, public_id: r.public_id, resource_type: r.resource_type || "image" });
      if (r.format !== "pdf" && r.width && Math.max(r.width, r.height) < (photo ? MIN_PHOTO_SIDE : MIN_SIDE)) throw s.fail(400, `${c.label}: this picture is too small to read. Take a clear photo from close up.`);
    }
    const { left, replaced } = await s.saveUpload({ orgId, userId, itemId, details, files: stored });
    void remove(replaced);
    return { left };
  } catch (e) {
    await remove(stored);
    throw e;
  }
});
