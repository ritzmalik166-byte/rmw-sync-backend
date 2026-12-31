import { pool } from "./connect.js";

/**
 * Documents that management asks an employee to upload before a deadline. Safe to run on every start (only adds what is missing).
 *   document_requests        one row per person and deadline
 *   document_request_items   the documents asked for, with the number and details the employee typed
 *   document_request_files   which files of user_docs belong to an item (front and back of a card are two files)
 */
const TABLES = [
  `CREATE TABLE IF NOT EXISTS document_requests (
    id INT AUTO_INCREMENT PRIMARY KEY,
    org_id INT NOT NULL,
    user_id INT NOT NULL COMMENT 'who has to upload',
    requested_by INT NULL,
    note VARCHAR(500) NULL,
    due_at DATETIME NOT NULL,
    status ENUM('open','done','cancelled') NOT NULL DEFAULT 'open',
    overdue_told_at DATETIME NULL COMMENT 'management was told that this deadline passed; empty again after an extension',
    done_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_docreq_due (status, due_at),
    KEY idx_docreq_user (org_id, user_id, status),
    CONSTRAINT fk_docreq_org FOREIGN KEY (org_id) REFERENCES apt_organizations(id) ON DELETE CASCADE,
    CONSTRAINT fk_docreq_user FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE,
    CONSTRAINT fk_docreq_by FOREIGN KEY (requested_by) REFERENCES apt_users(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS document_request_items (
    id INT AUTO_INCREMENT PRIMARY KEY,
    request_id INT NOT NULL,
    doc_type VARCHAR(40) NOT NULL,
    label VARCHAR(100) NOT NULL,
    status ENUM('waiting','uploaded','sent_back') NOT NULL DEFAULT 'waiting',
    document_number VARCHAR(40) NULL,
    name_on_document VARCHAR(150) NULL,
    details VARCHAR(500) NULL,
    reason VARCHAR(300) NULL COMMENT 'why management sent it back',
    uploaded_at DATETIME NULL,
    UNIQUE KEY uk_docreq_item (request_id, doc_type),
    CONSTRAINT fk_docreq_item FOREIGN KEY (request_id) REFERENCES document_requests(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS document_request_files (
    item_id INT NOT NULL,
    field VARCHAR(100) NOT NULL,
    user_doc_id INT NOT NULL,
    PRIMARY KEY (item_id, field),
    CONSTRAINT fk_docreq_file_item FOREIGN KEY (item_id) REFERENCES document_request_items(id) ON DELETE CASCADE,
    CONSTRAINT fk_docreq_file_doc FOREIGN KEY (user_doc_id) REFERENCES user_docs(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

export async function ensureDocumentRequestSchema() {
  for (const sql of TABLES) await pool.promise().query(sql);
}
