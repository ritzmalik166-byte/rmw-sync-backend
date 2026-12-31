const number = (name, or) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : or);
export const proofSettings = {
  /** From how alike two faces count as one person. The model's own limit is 0.363; for attendance it has to be surer than that. */
  sameFace: () => number("FACE_MATCH_MIN", 0.45),
  /** From how sure the anti-spoofing models have to be that this is a person and not a photo or a screen. */
  liveFace: () => number("FACE_LIVE_MIN", 0.6),
};
