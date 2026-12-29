import multer from "multer";
import { MAX_FILE } from "../services/meetings/room.js";
import * as room from "../services/meetings/room.js";
import * as meetings from "../services/meetings/meetings.js";
import { readWebhook } from "../services/meetings/media.js";

const handle = (name, fn) => async (req, res) => {
  try {
    return res.json({ success: true, data: (await fn(req, req.org_id, req.user.user_id)) ?? null });
  } catch (err) {
    if (!err.status || !err.message || err.name === "TwirpError") {
      console.error(`${name}:`, err);
      const media = err.name === "TwirpError" || err.cause?.code === "ECONNREFUSED";
      return res.status(media ? 503 : 500).json({ success: false, message: media ? "The video server does not answer. Please try again in a moment." : "Something went wrong. Please try again." });
    }
    return res.status(err.status).json({ success: false, message: err.message });
  }
};

export const getMeetings = handle("getMeetings", (_req, o, u) => meetings.listMeetings(o, u));
export const getPeople = handle("getMeetingPeople", (_req, o, u) => meetings.listPeople(o, u));
export const getMeeting = handle("getMeeting", (req, o, u) => meetings.loadMeeting(o, u, req.params.id));
export const postMeeting = handle("postMeeting", (req, o, u) => meetings.createMeeting(o, u, req.body ?? {}));
export const patchMeeting = handle("patchMeeting", (req, o, u) => meetings.updateMeeting(o, u, req.params.id, req.body ?? {}));
export const postCancel = handle("cancelMeeting", (req, o, u) => meetings.cancelMeeting(o, u, req.params.id));
export const getNotices = handle("getMeetingNotices", (_req, o, u) => meetings.listNotices(o, u));
export const postNoticesRead = handle("readMeetingNotices", (_req, o, u) => meetings.readNotices(o, u));

export const getRoom = handle("getMeetingRoom", (req, o, u) => room.lookAt(o, u, req.params.code));
export const postJoin = handle("joinMeeting", (req, o, u) => room.join(o, u, req.params.code, req.body?.password, req.hostname));
export const postRejoin = handle("rejoinMeeting", (req, o, u) => room.rejoin(o, u, req.params.code, req.hostname));
export const getState = handle("getMeetingState", (req, o, u) => room.loadState(o, u, req.params.code));
export const postLeave = handle("leaveMeeting", (req, o, u) => room.leave(o, u, req.params.code));
export const postMessage = handle("postMeetingMessage", (req, o, u) => room.say(o, u, req.params.code, req.body?.content));
export const postFile = handle("postMeetingFile", (req, o, u) => room.shareFile(o, u, req.params.code, req.file, req.body?.name));
export const postHand = handle("raiseHand", (req, o, u) => room.raiseHand(o, u, req.params.code, Boolean(req.body?.up)));
export const postAsk = handle("askMeetingOwner", (req, o, u) => room.ask(o, u, req.params.code, req.body?.what));
export const postDecide = handle("decideMember", (req, o, u) => room.decide(o, u, req.params.code, req.params.user_id, req.body?.action));
export const postMuteAll = handle("muteAll", (req, o, u) => room.muteAll(o, u, req.params.code));
export const postEnd = handle("endMeeting", (req, o, u) => room.finish(o, u, req.params.code));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE, files: 1 } }).single("file");
export const oneFile = (req, res, next) => upload(req, res, (err) => (err ? res.status(400).json({ success: false, message: err.code === "LIMIT_FILE_SIZE" ? "The file must be 15 MB or smaller" : "The file could not be read" }) : next()));

/** Called by the media server, not by people: the signature says who it is. */
export const postWebhook = async (req, res) => {
  let event;
  try { event = await readWebhook(String(req.body ?? ""), req.get("Authorization")); } catch { return res.status(401).end(); }
  try { await room.onMediaEvent(event); } catch (err) { console.error("[meetings] webhook:", err.message); }
  return res.status(200).end();
};
