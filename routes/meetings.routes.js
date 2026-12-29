import express, { Router } from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import user_membership_checker from "../middlewares/user_membership_checker.js";
import * as c from "../controllers/meetings.controller.js";

const router = Router();
router.post("/webhook", express.text({ type: () => true, limit: "1mb" }), c.postWebhook);

router.use(user_validation_middleware, req_sender_auth, user_membership_checker);

// Who may schedule, and who owns a meeting, is decided in services/meetings
router.get("/", c.getMeetings);
router.post("/", c.postMeeting);
router.get("/people", c.getPeople);
router.get("/notices", c.getNotices);
router.post("/notices/read", c.postNoticesRead);

router.get("/room/:code", c.getRoom);
router.post("/room/:code/join", c.postJoin);
router.post("/room/:code/rejoin", c.postRejoin);
router.get("/room/:code/state", c.getState);
router.post("/room/:code/leave", c.postLeave);
router.post("/room/:code/messages", c.postMessage);
router.post("/room/:code/files", c.oneFile, c.postFile);
router.post("/room/:code/hand", c.postHand);
router.post("/room/:code/ask", c.postAsk);
router.post("/room/:code/people/:user_id", c.postDecide);
router.post("/room/:code/mute-all", c.postMuteAll);
router.post("/room/:code/end", c.postEnd);

router.get("/:id", c.getMeeting);
router.patch("/:id", c.patchMeeting);
router.post("/:id/cancel", c.postCancel);

export default router;
