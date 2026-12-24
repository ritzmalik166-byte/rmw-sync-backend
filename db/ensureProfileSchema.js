import { pool } from "./connect.js";

/** One-time email codes that can stand in for the password when an employee edits their own profile. Only a keyed hash is stored. */
export async function ensureProfileSchema() {
  await pool.promise().query(`CREATE TABLE IF NOT EXISTS profile_email_codes (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    code_hash CHAR(64) NOT NULL,
    sent_to VARCHAR(350) NOT NULL,
    attempts TINYINT NOT NULL DEFAULT 0,
    expires_at DATETIME NOT NULL,
    used_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_profile_code_user (user_id, id),
    CONSTRAINT fk_profile_code_user FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}
