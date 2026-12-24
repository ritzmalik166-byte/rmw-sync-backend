import uploadToCloudinary, { destroyFromCloudinary } from "../config/cloudinary.js";
import { fail, getEditable, sendEmailCode, updateDetail, updatePhoto } from "../services/profileUpdate.js";

// Always the signed-in user's own profile; there is no way to name someone else.
const handle = (name, fn) => async (req, res) => {
  try {
    return res.json({ success: true, data: (await fn(req)) ?? null });
  } catch (err) {
    if (!err.status) console.error(`${name}:`, err);
    return res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Something went wrong. Please try again." });
  }
};

/** GET /api/my-profile */
export const getMyProfile = handle("getMyProfile", (req) => getEditable(req.org_id, req.user.user_id));

/** POST /api/my-profile/code */
export const postEmailCode = handle("postEmailCode", (req) => sendEmailCode(req.user.user_id));

/** PATCH /api/my-profile { field, value, password | code } */
export const patchMyProfile = handle("patchMyProfile", async (req) => {
  const { field, value, password, code } = req.body ?? {};
  await updateDetail({ orgId: req.org_id, userId: req.user.user_id, field, value, password, code });
  return getEditable(req.org_id, req.user.user_id);
});

const PHOTO_FOLDER = "user_profile_images";
/** The declared type can be faked, so look at the first bytes. */
const isPhoto = (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
  || b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  || (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP");
/** Only photos uploaded here are ever deleted. */
const publicId = (url) => String(url || "").match(new RegExp(`res\\.cloudinary\\.com/.+/(${PHOTO_FOLDER}/[^/.?]+)`))?.[1] ?? null;

/** POST /api/my-profile/photo (multipart, field "file") */
export const postMyPhoto = handle("postMyPhoto", async (req) => {
  if (!req.file?.buffer?.length || !isPhoto(req.file.buffer)) throw fail(400, "Choose a JPG, PNG or WebP photo.");
  let uploaded;
  try {
    uploaded = await uploadToCloudinary(req.file.buffer, PHOTO_FOLDER, "image");
  } catch (err) {
    console.error("postMyPhoto upload:", err?.message || err);
    throw fail(502, "The photo could not be uploaded. Please try again.");
  }
  let previous;
  try {
    previous = await updatePhoto({ orgId: req.org_id, userId: req.user.user_id, url: uploaded.secure_url });
  } catch (err) {
    await destroyFromCloudinary(uploaded.public_id).catch(() => {});
    throw err;
  }
  destroyFromCloudinary(publicId(previous)).catch((err) => console.error("postMyPhoto cleanup:", err?.message || err));
  return { user_image: uploaded.secure_url };
});
