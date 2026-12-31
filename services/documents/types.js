/** What management can ask for. `files`: the names that user_docs.document_type also uses for onboarding uploads. `number`: the employee has to type it. */
const one = (field, label) => [{ field, label }];
export const DOCUMENT_TYPES = [
  { id: "aadhaar", label: "Aadhaar card", files: [{ field: "user_aadhar_front", label: "Front side" }, { field: "user_aadhar_back", label: "Back side" }], number: { label: "Aadhaar number", hint: "12 digits" } },
  { id: "pan", label: "PAN card", files: one("user_pan_card", "PAN card"), number: { label: "PAN number", hint: "Like ABCDE1234F" } },
  { id: "passport_photo", label: "Passport-size photo", files: one("user_passport_photo", "Photo") },
  { id: "passbook", label: "Bank passbook", files: one("user_passbook", "First page"), number: { label: "Account number", hint: "9 to 18 digits" } },
  { id: "marksheet_10", label: "10th marksheet", files: one("user_10th_marksheet", "Marksheet") },
  { id: "marksheet_12", label: "12th marksheet", files: one("user_12th_marksheet", "Marksheet") },
  { id: "degree", label: "Degree or graduation", files: one("user_higher_education_marksheet", "Degree or marksheet") },
  { id: "certificate", label: "Diploma or certificate", files: one("user_other_certificate", "Certificate") },
  { id: "appointment_letter", label: "Appointment letter", files: one("user_appointment_letter", "Letter") },
  { id: "resignation_letter", label: "Old company resignation", files: one("user_resignation_letter", "Letter") },
  { id: "relieving_letter", label: "Old company relieving letter", files: one("user_previous_company_leaving_letter", "Letter") },
  { id: "other", label: "Another document", files: one("user_other_document", "Document") },
];
export const typeOf = (id) => DOCUMENT_TYPES.find((t) => t.id === id);

const RULES = {
  aadhaar: [/^[2-9]\d{11}$/, "Enter the 12-digit Aadhaar number."],
  pan: [/^[A-Z]{5}\d{4}[A-Z]$/, "Enter the PAN number, like ABCDE1234F."],
  passbook: [/^\d{9,18}$/, "Enter the account number, 9 to 18 digits."],
};
/** The number as it is stored, or an `error` for the employee. */
export function checkNumber(typeId, value) {
  const rule = RULES[typeId];
  if (!rule) return { number: null };
  const number = String(value ?? "").replace(/[\s-]/g, "").toUpperCase();
  return rule[0].test(number) ? { number } : { error: rule[1] };
}
