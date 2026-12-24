import { pool } from "./connect.js";

/** One row per phone that is signed in to the mobile app. Only a hash of the refresh token is stored. */
export async function ensureMobileSchema() {
  await pool.promise().query(`CREATE TABLE IF NOT EXISTS mobile_sessions (
    id CHAR(36) NOT NULL PRIMARY KEY,
    user_id INT NOT NULL,
    refresh_hash CHAR(64) NOT NULL,
    previous_hash CHAR(64) NULL,
    password_mark CHAR(64) NOT NULL,
    device_name VARCHAR(120) NULL,
    platform VARCHAR(20) NULL,
    app_version VARCHAR(20) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    rotated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME NOT NULL,
    revoked_at DATETIME NULL,
    revoked_reason VARCHAR(40) NULL,
    KEY idx_mobile_session_user (user_id, revoked_at),
    CONSTRAINT fk_mobile_session_user FOREIGN KEY (user_id) REFERENCES apt_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}
