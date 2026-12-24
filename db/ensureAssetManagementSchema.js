import { pool } from "./connect.js";
import { ASSET_CONDITIONS, ASSET_TYPES } from "./ensureAssetSchema.js";

const list = (values) => values.map((v) => `'${v}'`).join(",");

/**
 * Asset Management page tables. Runs after ensureAssetSchema; safe on every start (only adds what is missing).
 *   company_assets           every hardware item and software licence the company owns, whoever has it
 *   employee_assets          who has (or had) an item: gains company_asset_id
 *   asset_handover_requests  gains the colleague who takes the item over, and whether they keep it
 *   asset_tickets            also takes "I need something new" and questions, which have no asset
 *   asset_ticket_messages    replies on a ticket, from both sides
 */
const TABLES = [
  `CREATE TABLE IF NOT EXISTS company_assets (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    asset_kind ENUM('hardware','software') NOT NULL,
    asset_type ENUM(${list(ASSET_TYPES)}) NOT NULL,
    asset_name VARCHAR(250) NOT NULL,
    serial_number VARCHAR(120) NULL,
    asset_condition ENUM(${list(ASSET_CONDITIONS)}) NULL,
    asset_image_url TEXT NULL,
    notes VARCHAR(600) NULL,
    purchased_on DATE NULL,
    expires_on DATE NULL,
    stock_status ENUM('available','repair','lost','retired') NOT NULL DEFAULT 'available',
    status_after INT NULL COMMENT 'stock_status was set by hand after this employee_assets row',
    created_by INT NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_company_asset_status (org_id, stock_status),
    KEY idx_company_asset_serial (org_id, serial_number),
    CONSTRAINT fk_company_asset_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id),
    CONSTRAINT fk_company_asset_creator FOREIGN KEY (created_by) REFERENCES apt_users(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS asset_ticket_messages (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    ticket_id INT NOT NULL,
    author_id INT NOT NULL,
    message VARCHAR(1000) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_ticket_message (ticket_id, id),
    CONSTRAINT fk_ticket_message_ticket FOREIGN KEY (ticket_id) REFERENCES asset_tickets(id) ON DELETE CASCADE,
    CONSTRAINT fk_ticket_message_author FOREIGN KEY (author_id) REFERENCES apt_users(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

export async function ensureAssetManagementSchema() {
  const db = pool.promise();
  for (const sql of TABLES) await db.query(sql);
  const [cols] = await db.query(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS type, IS_NULLABLE AS nullable FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name IN ('employee_assets','asset_handover_requests','asset_tickets')`);
  const col = new Map(cols.map((x) => [`${x.t}.${x.c}`, x]));
  const has = (key, value) => String(col.get(key)?.type ?? "").includes(`'${value}'`);

  if (!col.has("employee_assets.company_asset_id")) {
    await db.query("ALTER TABLE employee_assets ADD COLUMN company_asset_id INT NULL, ADD CONSTRAINT fk_asset_company_asset FOREIGN KEY (company_asset_id) REFERENCES company_assets(id)");
  }
  if (!col.has("asset_handover_requests.receiver_id")) {
    await db.query(`ALTER TABLE asset_handover_requests
      ADD COLUMN receiver_id INT NULL AFTER requested_by,
      ADD COLUMN purpose ENUM('return','transfer') NOT NULL DEFAULT 'return' AFTER receiver_id,
      ADD COLUMN new_asset_id INT NULL,
      ADD KEY idx_handover_receiver (org_id, receiver_id, status),
      ADD CONSTRAINT fk_handover_receiver FOREIGN KEY (receiver_id) REFERENCES apt_users(id),
      ADD CONSTRAINT fk_handover_new_asset FOREIGN KEY (new_asset_id) REFERENCES employee_assets(id)`);
  }
  const ticket = [];
  if (col.get("asset_tickets.asset_id")?.nullable === "NO") ticket.push("MODIFY asset_id INT NULL");
  if (!has("asset_tickets.need", "question")) ticket.push("MODIFY need ENUM('repair','replacement','new_asset','question') NOT NULL");
  if (!has("asset_tickets.reviewer_role", "asset_manager")) ticket.push("MODIFY reviewer_role ENUM('reporting_manager','hr','admin','asset_manager') NOT NULL");
  if (!col.has("asset_tickets.wanted_type")) ticket.push("ADD COLUMN wanted_type VARCHAR(20) NULL AFTER need");
  if (ticket.length) await db.query(`ALTER TABLE asset_tickets ${ticket.join(", ")}`);
}
