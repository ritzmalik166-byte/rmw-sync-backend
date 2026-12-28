import nodemailer from "nodemailer";

let transport = null;
/** True once SMTP_HOST, SMTP_USER and SMTP_PASS are set in .env. Until then nothing is sent. */
export const mailConfigured = () => Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
/** Accounts created without a real address use placeholders that cannot receive mail. */
export const isRealAddress = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "")) && !/(\.local|\.test|\.invalid|@example\.(com|org|net))$/i.test(email);

export async function sendMail({ to, subject, text, html }) {
  if (!mailConfigured() || !isRealAddress(to)) return false;
  const port = Number(process.env.SMTP_PORT) || 587;
  transport ??= nodemailer.createTransport({
    host: process.env.SMTP_HOST, port, secure: String(process.env.SMTP_SECURE || port === 465) === "true",
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000,
  });
  await transport.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, text, html });
  return true;
}
