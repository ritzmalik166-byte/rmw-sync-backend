/** When true (default), manage-attendance lists only portal users linked to a biometric device code. */
export function isMappedEmployeesOnly() {
  return String(process.env.BIOMETRIC_MANAGE_MAPPED_ONLY ?? "true") === "true";
}

/**
 * Opt-in (set BIOMETRIC_MANAGE_RMW_EMAIL_ONLY=true): list only portal users with an @rmw.com email.
 * Off by default — employees imported from eSSL carry placeholder emails (e.g. @rmw.local),
 * and filtering on the domain hid every one of them from manage-attendance.
 */
export function isRmwEmailOnly() {
  return String(process.env.BIOMETRIC_MANAGE_RMW_EMAIL_ONLY ?? "false") === "true";
}

export function isRmwPortalEmail(email) {
  return String(email || "")
    .trim()
    .toLowerCase()
    .endsWith("@rmw.com");
}
