import { pool } from "./connect.js";

/** One row per code sent while signing in. Only a keyed hash of the code is stored. */
export async function ensureLoginOtpSchema() {
  await pool.promise().query(`CREATE TABLE IF NOT EXISTS login_otp_codes (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    login_id CHAR(36) NOT NULL,
    channel ENUM('sms','email') NOT NULL,
    code_hash CHAR(64) NOT NULL,
    attempts TINYINT NOT NULL DEFAULT 0,
    expires_at DATETIME NOT NULL,
    used_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_login_otp_user (user_id, created_at),
    KEY idx_login_otp_login (login_id, id),
    CONSTRAINT fk_login_otp_user FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}
