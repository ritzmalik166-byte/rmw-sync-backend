/**
 * Seeds the platform super admin and the first organization admin.
 *   node scripts/seed_initial_users.mjs
 * Safe to re-run: existing users / organization are reused, not duplicated.
 */
import "dotenv/config";
import mysql from "mysql2/promise";
import bcrypt from "bcryptjs";

const SUPER_ADMIN = {
  name: "Ritesh Malik",
  email: "ritesh.malik@example.com",
  password: "Ritesh@Super2026",
  phone: "9810000001",
  address: {
    address_type: "current",
    house_number: "A-101",
    street: "Sector 62",
    city: "Noida",
    district: "Gautam Buddh Nagar",
    state: "Uttar Pradesh",
    country: "India",
    zip_code: "201309",
  },
};

const ORG_ADMIN = {
  name: "Vinay",
  email: "vinay@example.com",
  password: "Vinay@Rmw2026",
  phone: "9810000002",
};

const ORGANIZATION = {
  name: "Ritz Media World",
  email: "contact@ritzmediaworld.example.com",
  phone: "9810000003",
  address: {
    city: "Noida",
    state: "Uttar Pradesh",
    district: "Gautam Buddh Nagar",
    country: "India",
    zip_code: "201301",
    address_line: "B-12, Sector 2, Noida",
  },
};

async function upsertUser(conn, { name, email, password, phone }, isSuperAdmin) {
  const [rows] = await conn.query(
    "SELECT id FROM apt_users WHERE user_email = ?",
    [email],
  );
  const hash = await bcrypt.hash(password, 10);
  if (rows.length) {
    await conn.query(
      "UPDATE apt_users SET user_name = ?, user_password = ?, user_phone = ?, is_super_admin = ? WHERE id = ?",
      [name, hash, phone, isSuperAdmin ? 1 : 0, rows[0].id],
    );
    return rows[0].id;
  }
  const [res] = await conn.query(
    "INSERT INTO apt_users (user_name, user_email, user_password, user_phone, is_super_admin) VALUES (?, ?, ?, ?, ?)",
    [name, email, hash, phone, isSuperAdmin ? 1 : 0],
  );
  return res.insertId;
}

async function main() {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME,
  });

  try {
    await conn.beginTransaction();

    // 1. Super admin (platform owner, no organization role)
    const superId = await upsertUser(conn, SUPER_ADMIN, true);
    const [addr] = await conn.query(
      "SELECT id FROM user_address WHERE user_id = ? AND address_type = ?",
      [superId, SUPER_ADMIN.address.address_type],
    );
    if (!addr.length) {
      const a = SUPER_ADMIN.address;
      await conn.query(
        `INSERT INTO user_address
          (user_id, org_id, address_type, house_number, street, city, district, state, country, zip_code)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [superId, a.address_type, a.house_number, a.street, a.city, a.district, a.state, a.country, a.zip_code],
      );
    }

    // 2. Organization admin (owner of Ritz Media World)
    const adminId = await upsertUser(conn, ORG_ADMIN, false);

    let [org] = await conn.query(
      "SELECT id FROM apt_organizations WHERE org_name = ?",
      [ORGANIZATION.name],
    );
    let orgId;
    if (org.length) {
      orgId = org[0].id;
      await conn.query("UPDATE apt_organizations SET owner_id = ? WHERE id = ?", [adminId, orgId]);
    } else {
      const [res] = await conn.query(
        "INSERT INTO apt_organizations (org_name, owner_id, org_email, org_phone) VALUES (?, ?, ?, ?)",
        [ORGANIZATION.name, adminId, ORGANIZATION.email, ORGANIZATION.phone],
      );
      orgId = res.insertId;
    }

    // Same steps as create_organization_controller: admin role + user role + membership
    await conn.query(
      "INSERT IGNORE INTO apt_roles (role_name, org_id) VALUES ('admin', ?)",
      [orgId],
    );
    const [[role]] = await conn.query(
      "SELECT id FROM apt_roles WHERE role_name = 'admin' AND org_id = ?",
      [orgId],
    );
    await conn.query(
      "INSERT IGNORE INTO apt_user_roles (role_id, user_id, org_id) VALUES (?, ?, ?)",
      [role.id, adminId, orgId],
    );
    await conn.query(
      "INSERT IGNORE INTO apt_org_members (user_id, org_id) VALUES (?, ?)",
      [adminId, orgId],
    );

    const [orgAddr] = await conn.query(
      "SELECT id FROM organization_address WHERE org_id = ?",
      [orgId],
    );
    if (!orgAddr.length) {
      const a = ORGANIZATION.address;
      await conn.query(
        `INSERT INTO organization_address
          (org_id, org_owner_id, city, state, district, country, zip_code, address_line)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [orgId, adminId, a.city, a.state, a.district, a.country, a.zip_code, a.address_line],
      );
    }

    await conn.commit();
    console.log("Seed complete.");
    console.log(`Super admin : ${SUPER_ADMIN.email} / ${SUPER_ADMIN.password} (id ${superId})`);
    console.log(`Org admin   : ${ORG_ADMIN.email} / ${ORG_ADMIN.password} (id ${adminId}, org "${ORGANIZATION.name}" id ${orgId})`);
  } catch (err) {
    await conn.rollback();
    console.error("Seed failed:", err.message);
    process.exitCode = 1;
  } finally {
    await conn.end();
  }
}

main();
