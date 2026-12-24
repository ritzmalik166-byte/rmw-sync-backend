/** Text messages through the SMS gateway set in .env (SMS_API_URL, SMS_API_KEY, SMS_SENDER_ID, SMS_OTP_TEMPLATE). */
const env = (name) => String(process.env[name] ?? "").trim();

export const smsConfigured = () => Boolean(env("SMS_API_URL") && env("SMS_API_KEY") && env("SMS_SENDER_ID") && env("SMS_OTP_TEMPLATE").includes("{otp}"));

/** The 10-digit Indian mobile number, or null when it is not one. */
export function mobileNumber(phone) {
  const digits = String(phone ?? "").replace(/\D/g, "").replace(/^(?:91|0)(?=\d{10}$)/, "");
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

/** The text must match the template approved for the sender ID, so it comes from .env unchanged. */
export async function sendOtpSms(phone, otp) {
  const number = mobileNumber(phone);
  if (!smsConfigured() || !number) return false;
  // POST keeps the key and the code out of web addresses, which get logged
  const res = await fetch(env("SMS_API_URL"), {
    method: "POST", signal: AbortSignal.timeout(15_000),
    body: new URLSearchParams({ apikey: env("SMS_API_KEY"), senderid: env("SMS_SENDER_ID"), number, message: env("SMS_OTP_TEMPLATE").replaceAll("{otp}", otp) }),
  });
  const answer = await res.json().catch(() => null);
  // the gateway answers 200 for failures too, and says so in the body
  if (!res.ok || !answer || /^(false|fail|error)/i.test(String(answer.status))) {
    throw new Error(`SMS gateway: ${answer?.code ?? res.status} ${answer?.description ?? "unexpected answer"}`);
  }
  return true;
}
