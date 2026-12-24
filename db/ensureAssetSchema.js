import { pool } from "./connect.js";

/** Same list as `employee_assets.asset_type` and EMPLOYEE_ASSET_TYPES in the client. */
export const ASSET_TYPES = [
  "laptop", "desktop", "monitor", "mouse", "keyboard", "headset", "charger", "mobile", "tablet", "sim", "printer", "camera", "storage",
  "software", "email", "id_card", "access_card", "furniture", "vehicle", "other",
];
export const ASSET_CONDITIONS = ["new", "good", "fair"];

const list = (values) => values.map((v) => `'${v}'`).join(",");

/**
 * Assets page tables. Safe to run on every start (only adds what is missing).
 *   employee_assets          gains more types, a serial number, the condition when given and the asset it replaced
 *   asset_handover_requests  management asks for an asset back: pending -> handed_over (employee) -> completed (receiver)
 *   asset_tickets            employee reports a problem or asks for a replacement: open -> in_progress -> resolved / rejected
 */
const TABLES = [
  `CREATE TABLE IF NOT EXISTS asset_handover_requests (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    asset_id INT NOT NULL,
    employee_id INT NOT NULL,
    requested_by INT NOT NULL,
    reason VARCHAR(500) NOT NULL,
    due_at DATETIME NOT NULL,
    status ENUM('pending','handed_over','completed','cancelled') NOT NULL DEFAULT 'pending',
    employee_note VARCHAR(500) NULL,
    handed_over_at DATETIME NULL,
    received_condition ENUM('good','damaged','missing') NULL,
    closing_note VARCHAR(500) NULL,
    closed_by INT NULL,
    closed_at DATETIME NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_handover_employee (org_id, employee_id, status),
    KEY idx_handover_requested_by (org_id, requested_by, status),
    CONSTRAINT fk_handover_request_asset FOREIGN KEY (asset_id) REFERENCES employee_assets(id),
    CONSTRAINT fk_handover_request_employee FOREIGN KEY (employee_id) REFERENCES apt_users(id),
    CONSTRAINT fk_handover_request_by FOREIGN KEY (requested_by) REFERENCES apt_users(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS asset_tickets (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    asset_id INT NOT NULL,
    employee_id INT NOT NULL,
    need ENUM('repair','replacement') NOT NULL,
    problem ENUM('not_working','damaged','slow','battery','missing_part','lost','other') NOT NULL,
    urgent TINYINT(1) NOT NULL DEFAULT 0,
    description VARCHAR(1000) NOT NULL,
    photo_url TEXT NULL,
    reviewer_id INT NOT NULL,
    reviewer_role ENUM('reporting_manager','hr','admin') NOT NULL,
    status ENUM('open','in_progress','resolved','rejected','cancelled') NOT NULL DEFAULT 'open',
    response_note VARCHAR(500) NULL,
    responded_by INT NULL,
    responded_at DATETIME NULL,
    new_asset_id INT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_ticket_employee (org_id, employee_id, status),
    KEY idx_ticket_reviewer (org_id, reviewer_id, status),
    CONSTRAINT fk_asset_ticket_asset FOREIGN KEY (asset_id) REFERENCES employee_assets(id),
    CONSTRAINT fk_asset_ticket_employee FOREIGN KEY (employee_id) REFERENCES apt_users(id),
    CONSTRAINT fk_asset_ticket_reviewer FOREIGN KEY (reviewer_id) REFERENCES apt_users(id),
    CONSTRAINT fk_asset_ticket_new_asset FOREIGN KEY (new_asset_id) REFERENCES employee_assets(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

export async function ensureAssetSchema() {
  const db = pool.promise();
  const [cols] = await db.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'employee_assets'`);
  const type = Object.fromEntries(cols.map((c) => [c.name, String(c.type)]));
  const changes = [];
  if (ASSET_TYPES.some((t) => !type.asset_type?.includes(`'${t}'`))) changes.push(`MODIFY asset_type ENUM(${list(ASSET_TYPES)}) NOT NULL`);
  if (!type.serial_number) changes.push("ADD COLUMN serial_number VARCHAR(120) NULL AFTER asset_type");
  if (!type.asset_condition) changes.push(`ADD COLUMN asset_condition ENUM(${list(ASSET_CONDITIONS)}) NULL AFTER serial_number`);
  if (!type.returned_at) changes.push("ADD COLUMN returned_at DATETIME NULL AFTER returned_to_id");
  if (changes.length) await db.query(`ALTER TABLE employee_assets ${changes.join(", ")}`);
  for (const sql of TABLES) await db.query(sql);
}
