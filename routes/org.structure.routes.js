import express from "express";
import user_validation_middleware from "../middlewares/user_validation_middleware.js";
import req_sender_auth from "../middlewares/req_sender_auth.js";
import user_membership_checker from "../middlewares/user_membership_checker.js";
import * as c from "../controllers/org.structure.controller.js";

// Reading is open to every active member; who may change what is decided in services/org/structure.js.
const router = express.Router();
router.use(user_validation_middleware, req_sender_auth, user_membership_checker);

router.get("/", c.getStructure);
router.get("/access", c.getMyAccess);
router.get("/activity", c.getActivity);

router.post("/departments", c.postDepartment);
router.patch("/departments/:id", c.patchDepartment);
router.delete("/departments/:id", c.removeDepartment);
router.post("/departments/:id/members", c.postDepartmentMembers);
router.delete("/departments/:id/members/:user_id", c.removeDepartmentMember);

router.post("/teams", c.postTeam);
router.patch("/teams/:id", c.patchTeam);
router.delete("/teams/:id", c.removeTeam);
router.post("/teams/:id/members", c.postTeamMembers);
router.delete("/teams/:id/members/:user_id", c.removeTeamMember);

export default router;
