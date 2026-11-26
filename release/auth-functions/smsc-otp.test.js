"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {normalizePhone, legacyPhoneUid, digest, validCode, challengeUsable} = require("./smsc-otp");
test("SMSC normalizes the same phone and legacy UID as Google sign-in", () => {
  assert.equal(normalizePhone("8 (705) 259-73-68"), "+77052597368");
  assert.equal(legacyPhoneUid("+77052597368"), "+7 (705) 259-73-68");
  for (const v of [null, {}, "123", "+18001234567"]) assert.throws(() => normalizePhone(v));
});
test("OTP digest binds secret, challenge and phone; no plaintext comparison", () => {
  const p = "+77011234567", secret = "a".repeat(64), id = "b".repeat(48);
  const hash = digest(secret, `${id}|${p}|123456`);
  assert.equal(validCode(secret, id, p, "123456", hash), true);
  for (const [i, phone, code] of [[id, p, "123457"], [id + "x", p, "123456"], [id, "+77011234568", "123456"]])
    assert.equal(validCode(secret, i, phone, code, hash), false);
  assert.equal(validCode("different", id, p, "123456", hash), false);
  assert.equal(validCode(secret, id, p, "123456", "bad"), false);
});
test("Expired, consumed, pending, failed and exhausted challenges cannot log in", () => {
  const base = {status: "sent", expiresAt: {toMillis: () => 1000}, attempts: 0};
  assert.equal(challengeUsable(base, 999), true);
  assert.equal(challengeUsable(base, 1000), false);
  for (const status of ["consumed", "pending", "failed"]) assert.equal(challengeUsable({...base, status}, 900), false);
  assert.equal(challengeUsable({...base, attempts: 5}, 900), false);
  assert.equal(challengeUsable(undefined, 900), false);
});
