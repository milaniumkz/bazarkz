"use strict";
const {createHmac, timingSafeEqual} = require("node:crypto");

function normalizePhone(value) {
  if (typeof value !== "string" || value.length > 40) throw new Error("invalid-phone");
  let digits = value.replace(/\D/g, "");
  if (/^8\d{10}$/.test(digits)) digits = "7" + digits.slice(1);
  if (!/^7\d{10}$/.test(digits)) throw new Error("invalid-phone");
  return "+" + digits;
}
function legacyPhoneUid(phone) {
  return `${phone.slice(0, 2)} (${phone.slice(2, 5)}) ${phone.slice(5, 8)}-${phone.slice(8, 10)}-${phone.slice(10)}`;
}
function digest(secret, value) {
  return createHmac("sha256", secret).update(value).digest("hex");
}
function validCode(secret, id, phone, code, expected) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code) || !/^[a-f0-9]{64}$/.test(expected || "")) return false;
  return timingSafeEqual(Buffer.from(digest(secret, `${id}|${phone}|${code}`), "hex"), Buffer.from(expected, "hex"));
}
function challengeUsable(data, now) {
  return !!data && data.status === "sent" && data.expiresAt.toMillis() > now && data.attempts < 5;
}
module.exports = {normalizePhone, legacyPhoneUid, digest, validCode, challengeUsable};
