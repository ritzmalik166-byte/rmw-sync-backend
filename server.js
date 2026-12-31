import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import authRoutes from "./routes/admin.auth.routes.js";
import userRoutes from "./routes/admin.controlled.routes.js";
import userRolesRoutes from "./routes/user.roles.route.js";
import registrationRoutes from "./routes/registration.routes.js";
import attendanceRoutes from "./routes/attendance.routes.js";
import organizationSettingsRoutes from "./routes/organization.settings.routes.js";
import employeesRoutes from "./routes/employees.routes.js";
import organizationFeaturesRoutes from "./routes/organization.features.routes.js";
import superAdminRoutes from "./routes/super-admin.routes.js";
import user_validation_middleware from "./middlewares/user_validation_middleware.js";
import super_admin_only from "./middlewares/super_admin_only.js";
import attendanceHistoryRoutes from "./routes/attendance.history.routes.js";
import employeeDocumentsRoutes from "./routes/employee.documents.routes.js";
import employeeAssetsRoutes from "./routes/employee.assets.routes.js";
import assetManagementRoutes from "./routes/asset.management.routes.js";
import employeeReferencesRoutes from "./routes/employee.references.routes.js";
import bankInfoRoutes from "./routes/bank.info.routes.js";
import orgTeamsRoutes from "./routes/org.teams.route.js";
import employeeExitRoutes from "./routes/employee.exit.routes.js";
import tasksRoutes from "./routes/tasks.route.js";
import leaveManagementRoutes from "./routes/leave.management.routes.js";
import employeeSalaryRoutes from "./routes/employee.salary.routes.js";
import { ensureLeaveQuirySchema } from "./db/ensureLeaveQuirySchema.js";
import { ensureLeaveApprovalSchema } from "./db/ensureLeaveApprovalSchema.js";
import subFeatureRoutes from "./routes/super_admin/route.js";
import dashboardRoutes from "./routes/dashboard.routes.js";
import taskManagemenRoutes from "./routes/tasks/taskManagement.route.js";
import chatApplicationRoutes from "./routes/chats/chats.route.js";
import biometricRoutes from "./routes/biometric.routes.js";
import mapUsersRoutes from "./routes/map.users.routes.js";
import { Server } from "socket.io";
import { createServer } from "http";
import { register_socket_io } from "./sockets/socker.io.js";
import { setSocketIo } from "./sockets/io.instance.js";
import connectMongo from "./db/connect_mongo.js";
import { ensureBiometricSchema } from "./db/ensureBiometricSchema.js";
import { startBiometricPoller } from "./services/biometric/biometricPoller.js";
import { getInAppBiometricSyncDecision } from "./config/biometricSyncGate.js";
import { isCloudDeployment } from "./services/biometric/localBiometricBridge.js";

import biometricSyncAgentRoutes from "./routes/biometric/biometric.routes.js";
import "./helper/auto_leave_assign.js";
import { startRegularizationAgent } from "./jobs/regularization.agent.js";
import { syncAgent } from "./jobs/sync.agent.js";
import syncEslRoutes from "./routes/sync/sync.attendance.routes.js";
import employeeLeaveManagementRoutes from "./routes/employee.leave.management.routes.js";
import regularizationRoutes from "./routes/regularization/regularization.routes.js";
import compOffManagementRoutes from "./routes/comp-off-management/comp-off-management.routes.js";
import employeePortalRoutes from "./routes/employee.portal.routes.js";
import payrollRoutes from "./routes/payroll.routes.js";
import { ensurePayrollSchema } from "./db/ensurePayrollSchema.js";
import { startPayrollAgent } from "./jobs/payroll.agent.js";
import "./jobs/auto_backup.agent.js";
import attendancePolicyRoutes from "./routes/attendance.policy.routes.js";
import { ensurePolicySchema } from "./db/ensurePolicySchema.js";
import sandwichPolicyRoutes from "./routes/sandwich.policy.routes.js";
import { ensureSandwichSchema } from "./db/ensureSandwichSchema.js";
import { ensureAssetSchema } from "./db/ensureAssetSchema.js";
import { ensureAssetManagementSchema } from "./db/ensureAssetManagementSchema.js";
import myProfileRoutes from "./routes/my.profile.routes.js";
import { ensureProfileSchema } from "./db/ensureProfileSchema.js";
import mobileAuthRoutes from "./routes/mobile.auth.routes.js";
import { ensureMobileSchema } from "./db/ensureMobileSchema.js";
import { ensureLoginOtpSchema } from "./db/ensureLoginOtpSchema.js";
import orgStructureRoutes from "./routes/org.structure.routes.js";
import orgPositionsRoutes from "./routes/org.positions.routes.js";
import { ensureOrgStructureSchema } from "./db/ensureOrgStructureSchema.js";
import { ensureTaskSchema } from "./db/ensureTaskSchema.js";
import { startMonthEndAgent } from "./jobs/monthEnd.agent.js";
import shiftAttendanceRoutes from "./routes/shift.attendance.routes.js";
import { ensureShiftSchema } from "./db/ensureShiftSchema.js";
import accessControlRoutes from "./routes/access.control.routes.js";
import { ensureAccessSchema } from "./db/ensureAccessSchema.js";
import meetingsRoutes from "./routes/meetings.routes.js";
import { ensureMeetingSchema } from "./db/ensureMeetingSchema.js";
import { startMeetingAgent } from "./jobs/meeting.agent.js";
import documentRequestsRoutes from "./routes/document.requests.routes.js";
import { ensureDocumentRequestSchema } from "./db/ensureDocumentRequestSchema.js";
import punchRoutes from "./routes/punch.routes.js";
import { ensurePunchSchema } from "./db/ensurePunchSchema.js";
import { startDocumentRequestAgent } from "./jobs/documentRequests.agent.js";
import { proxyMedia } from "./services/meetings/mediaProxy.js";
import { startMediaServer } from "./services/meetings/mediaServer.js";
dotenv.config();

const app = express();
const socket_server = createServer(app);

const allowedOrigins = [
  "http://localhost:3000",
  "http://localhost:3001",
  "https://atp-client.vercel.app",
  "https://hr.ritzmediaworld.com",
  "capacitor://localhost",
  "http://localhost",
  "https://localhost",
  "https://generalisable-ada-saturated.ngrok-free.dev"
];
const io = new Server(socket_server, {
  cors: {
    origin: allowedOrigins,
  },
});
register_socket_io(io);
setSocketIo(io);


app.use(
  cors({
    origin(origin, callback) {
      // Allow non-browser tools (no Origin header) and explicitly allowed web origins.
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error("Not allowed by CORS"));
    },
  }),
);
app.use(express.json());

app.get("/", (req, res) => {
  res.redirect("http://localhost:3001");
});

// Register User First Time ::
app.use("/api/register", registrationRoutes);

// Authentication Routes
app.use("/api/auth", authRoutes);

// Mobile app: sign-in, token refresh and signed-in phones
app.use("/api/mobile-auth", mobileAuthRoutes);

// User CRUD Operations Routes :: It Will Be Used By Admin Only And HR
app.use("/api/user", userRoutes);

// User Roles Routes :: It Will Be Used By Admin Only
app.use("/api/user-roles", userRolesRoutes);

// Feature Access Controllers Routes ::
app.use("/api/organization-features", organizationFeaturesRoutes);

// Attendance Routes
app.use("/api/attendance", attendanceRoutes);

// Organization Settings Routes
app.use("/api/organization-settings", organizationSettingsRoutes);

// Employees Routes
app.use("/api/employees", employeesRoutes);

// Attendance History Routes
app.use("/api/attendance-history", attendanceHistoryRoutes);

// Super Admin Handled Routes ::
app.use("/api/super-admin", user_validation_middleware, super_admin_only, superAdminRoutes);

// Cloud Routes ::
app.use("/api/employee-documents", employeeDocumentsRoutes);

// Employee assets (hardware / access assignments)
app.use("/api/employee-assets", employeeAssetsRoutes);
// Asset Management page: company register, assigning and handovers
app.use("/api/asset-management", assetManagementRoutes);

// Employee references (referrer per employee — UNIQUE employee_id + org_id)
app.use("/api/employee-references", employeeReferencesRoutes);

// Employee bank details (UNIQUE user_id + org_id)
app.use("/api/employee-bank-info", bankInfoRoutes);

// Organization teams (create, members, listing)
app.use("/api/org-teams", orgTeamsRoutes);

// Departments, managers, teams and team leads (Teams & departments page and map)
app.use("/api/org-structure", orgStructureRoutes);

// Roles and designations, and who holds which
app.use("/api/org-positions", orgPositionsRoutes);

// Employee exit / offboarding workflows
app.use("/api/employee-exit", employeeExitRoutes);

app.use("/api/tasks-management", tasksRoutes);

// Leave Management Routes
app.use("/api/leave-management", leaveManagementRoutes);
app.use("/api/employee-leave-management", employeeLeaveManagementRoutes);

// Employee salary
app.use("/api/employee-salary", employeeSalaryRoutes);

// Sub Feature Routes
app.use("/api/sub-features", user_validation_middleware, super_admin_only, subFeatureRoutes);

// Employees Tasks Routes ::
app.use("/api/task-management", taskManagemenRoutes);

// Dashboard management (assign management/employee dashboard per employee)
app.use("/api/dashboard-management", dashboardRoutes);


// Feature Access: who can open which feature, and the dashboard that follows from it
app.use("/api/access-control", accessControlRoutes);

// Chat Application Routes ::
app.use("/api/chat-application", chatApplicationRoutes);

// Biometric attendance sync
app.use("/api/biometric", biometricRoutes);

// Biometric attendance sync agent routes
app.use("/api/biometric-sync-agent", biometricSyncAgentRoutes);

// Map Users 
app.use("/api/map-users", mapUsersRoutes);

app.use("/api/sync-esl", syncEslRoutes);

// Regularization Routes
app.use("/api/regularization", regularizationRoutes);

// Comp Off Management Routes ::
app.use("/api/comp-off-management", compOffManagementRoutes);

// Employee self-service portal (dashboard + attendance pages)
app.use("/api/employee-portal", employeePortalRoutes);

// Payroll: salary structures, monthly payroll runs, payslips (employee self + HR / managers)
app.use("/api/payroll", payrollRoutes);

// Attendance policy: month-end choice and notifications
app.use("/api/attendance-policy", attendancePolicyRoutes);

// Sandwich policy: weekly offs and holidays next to an unapproved absence (rules set by HR / admin, per organization)
app.use("/api/sandwich-policy", sandwichPolicyRoutes);

// Shifts, who is on them, and attendance / salary calculated by shift (testing, next to the current calculation)
app.use("/api/shift-attendance", shiftAttendanceRoutes);

// An employee's own contact details, password and photo
app.use("/api/my-profile", myProfileRoutes);

// Scheduled video meetings
app.use("/api/meetings", meetingsRoutes);

// Documents asked from employees with a last date
app.use("/api/document-requests", documentRequestsRoutes);

// Punch in and out from the app or the website, inside chosen places
app.use("/api/punch", punchRoutes);
proxyMedia(socket_server);

const PORT = Number(process.env.PORT) || 3002;
socket_server.listen(PORT, async () => {
  // Each step is isolated so a DB being down at boot (e.g. XAMPP MySQL not started yet)
  // does not prevent the biometric poller from starting; the poller retries with backoff.
  for (const [name, step] of [
    ["leave schema", ensureLeaveQuirySchema],
    ["leave approval schema", ensureLeaveApprovalSchema],
    ["mongo", connectMongo],
    ["biometric schema", ensureBiometricSchema],
    ["payroll schema", ensurePayrollSchema],
    ["policy schema", ensurePolicySchema],
    ["sandwich policy schema", ensureSandwichSchema],
    ["asset schema", ensureAssetSchema],
    ["asset management schema", ensureAssetManagementSchema],
    ["profile schema", ensureProfileSchema],
    ["mobile schema", ensureMobileSchema],
    ["login otp schema", ensureLoginOtpSchema],
    ["org structure schema", ensureOrgStructureSchema],
    ["task schema", ensureTaskSchema],
    ["shift schema", ensureShiftSchema],
    ["feature access schema", ensureAccessSchema],
    ["meeting schema", ensureMeetingSchema],
    ["document request schema", ensureDocumentRequestSchema],
    ["punch schema", ensurePunchSchema],
  ]) {
    try {
      await step();
    } catch (err) {
      console.error(`[startup] ${name} failed:`, err.message);
    }
  }
  try {
    const syncDecision = getInAppBiometricSyncDecision();
    if (syncDecision.allowed) {
      if (syncDecision.mode === "direct" && !isCloudDeployment()) {
        startBiometricPoller();
      }
      syncAgent();
      console.log(
        `[startup] biometric sync: ${syncDecision.mode === "bridge" ? "local bridge" : "direct SQL"}`,
      );
    } else {
      console.log(`[startup] biometric sync skipped: ${syncDecision.reason}`);
    }
    startRegularizationAgent();
    startPayrollAgent();
    startMonthEndAgent();
    startMeetingAgent();
    startDocumentRequestAgent();
    startMediaServer(PORT).catch((e) => console.error("[meetings] video server:", e.message));
  } catch (err) {
    console.error("[startup] schema/migration failed:", err.message);
  }
  console.log(`Server is running on port ${PORT}`);
});
