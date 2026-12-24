import express from "express";
import upload from "../middlewares/multer.js";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import user_membership_checker from "../middlewares/user_membership_checker.js";
import { must_be_asset_manager } from "../helper/asset_access.js";
import { addItems, assignItems, createHandovers, getAccess, getOverview, takeBack, updateItem } from "../controllers/asset.management.controller.js";

const router = express.Router();
const member = [user_validation_middleware, req_sender_auth, user_membership_checker];
const manager = [...member, must_be_asset_manager];

router.get("/access", ...member, getAccess);
router.get("/overview", ...manager, getOverview);
router.post("/items", ...manager, upload.single("photo"), addItems);
router.patch("/items/:id", ...manager, upload.single("photo"), updateItem);
router.post("/items/:id/take-back", ...manager, takeBack);
router.post("/assign", ...manager, assignItems);
router.post("/handovers", ...manager, createHandovers);

export default router;
