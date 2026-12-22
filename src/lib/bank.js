// The shop's bank account, read one way everywhere: the payment page, the
// emails, the admin, and the decision to offer bank transfer at all.
//
// The three fields are what a shopper copies into their bank app. The single
// free-text line the shop used before them still works until they are filled in.

export function bankAccount(settings = {}) {
  const t = (k) => String(settings[k] || "").trim();
  const bank = t("bankName");
  const name = t("bankAccountName");
  const number = t("bankAccountNumber").replace(/\D/g, "");
  if (bank && name && number) return { bank, name, number, text: "" };
  const text = t("bankDetails");
  return text ? { bank: "", name: "", number: "", text } : null;
}

/** Nigerian account numbers (NUBAN) are ten digits. Empty is allowed. */
export const accountNumberOk = (v) => {
  const s = String(v || "").trim();
  return !s || /^\d{10}$/.test(s.replace(/[\s-]/g, ""));
};

/** The account as lines of text, for an email or a chat message. */
export function bankLines(acct) {
  if (!acct) return [];
  if (acct.text) return [`Pay to: ${acct.text}`];
  return [`Bank: ${acct.bank}`, `Account name: ${acct.name}`, `Account number: ${acct.number}`];
}

/** A Nigerian phone number as wa.me wants it: 0803… becomes 234803…. */
export function waNumber(phone) {
  const d = String(phone || "").replace(/\D/g, "");
  if (/^0\d{10}$/.test(d)) return "234" + d.slice(1);
  if (/^[789]\d{9}$/.test(d)) return "234" + d;
  return d;
}
