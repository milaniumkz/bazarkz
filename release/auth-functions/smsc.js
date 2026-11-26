"use strict";
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {defineSecret} = require("firebase-functions/params");
const {getFirestore, Timestamp, FieldValue} = require("firebase-admin/firestore");
const {getAuth} = require("firebase-admin/auth");
const {randomInt, randomBytes} = require("node:crypto");
const {normalizePhone, legacyPhoneUid, digest, validCode, challengeUsable} = require("./smsc-otp");
const credentials = defineSecret("BAZARKZ_SMSC_CONFIG");
const options = {region: "us-central1", maxInstances: 3, timeoutSeconds: 40, secrets: [credentials]};

function config() {
  const c = JSON.parse(credentials.value());
  if (!c.login || !c.password || typeof c.otpPepper !== "string" || c.otpPepper.length < 32) {
    throw new HttpsError("unavailable", "Сервис SMS временно недоступен.");
  }
  return c;
}

exports.requestBuyerSmsCode = onCall(options, async request => {
  let phone;
  try { phone = normalizePhone(request.data?.phone); }
  catch (_) { throw new HttpsError("invalid-argument", "Проверьте номер телефона."); }
  const c = config();
  const db = getFirestore();
  const now = Date.now();
  const id = randomBytes(24).toString("hex");
  const ref = db.collection("_smscChallenges").doc(id);
  const isReview = phone === c.reviewPhone && /^\d{6}$/.test(c.reviewCode || "");
  const code = isReview ? c.reviewCode : String(randomInt(100000, 1000000));
  const phoneKey = digest(c.otpPepper, phone);
  const ipKey = digest(c.otpPepper, request.rawRequest.ip || "unknown");
  const windows = [
    {id: `phone-minute-${phoneKey}-${Math.floor(now / 60000)}`, limit: 1, duration: 120000},
    {id: `phone-quarter-${phoneKey}-${Math.floor(now / 900000)}`, limit: 3, duration: 1800000},
    {id: `ip-quarter-${ipKey}-${Math.floor(now / 900000)}`, limit: 5, duration: 1800000},
    {id: `global-hour-${Math.floor(now / 3600000)}`, limit: 30, duration: 7200000},
    {id: `global-day-${Math.floor(now / 86400000)}`, limit: 100, duration: 172800000},
  ];
  await db.runTransaction(async tx => {
    const refs = windows.map(w => db.collection("_smscRateLimits").doc(w.id));
    const docs = await tx.getAll(...refs);
    if (docs.some((d, i) => (d.data()?.count || 0) >= windows[i].limit)) {
      throw new HttpsError("resource-exhausted", "Слишком много запросов. Попробуйте позже.");
    }
    docs.forEach((d, i) => tx.set(refs[i], {count: (d.data()?.count || 0) + 1,
      expiresAt: Timestamp.fromMillis(now + windows[i].duration)}));
    tx.create(ref, {phone, digest: digest(c.otpPepper, `${id}|${phone}|${code}`),
      attempts: 0, status: "pending", createdAt: Timestamp.fromMillis(now),
      expiresAt: Timestamp.fromMillis(now + 300000)});
  });
  try {
    if (!isReview) {
      const body = new URLSearchParams({login: c.login, psw: c.password,
        phones: phone, mes: `BazarKz: код входа ${code}. Не сообщайте его никому.`,
        fmt: "3", charset: "utf-8", cost: "3"});
      const response = await fetch("https://smsc.kz/sys/send.php", {method: "POST", body,
        signal: AbortSignal.timeout(15000)});
      const result = await response.json();
      if (!response.ok || result.error_code || result.id == null || !(Number(result.cnt) > 0)) {
        // Never log the response, credentials, phone or OTP.
        throw new Error("provider-rejected");
      }
      await ref.update({status: "sent", providerId: String(result.id), sentAt: FieldValue.serverTimestamp()});
    } else {
      await ref.update({status: "sent", sentAt: FieldValue.serverTimestamp()});
    }
  } catch (_) {
    await ref.update({status: "failed"});
    // Do not retry an ambiguous timeout: it could charge and deliver twice.
    throw new HttpsError("unavailable", "Не удалось отправить SMS. Попробуйте позже или обратитесь в поддержку.");
  }
  return {challengeId: id, expiresIn: 300, retryAfter: 60};
});

async function buyerToken(phone) {
  const db = getFirestore();
  const auth = getAuth();
  let phoneAuth;
  try { phoneAuth = await auth.getUserByPhoneNumber(phone); }
  catch (e) { if (e.code !== "auth/user-not-found") throw e; }
  if (phoneAuth?.disabled) throw new HttpsError("permission-denied", "Аккаунт отключён.");
  const identities = await db.collection("_buyerPhoneIdentities").where("verifiedPhone", "==", phone).limit(3).get();
  const candidates = [...new Set([legacyPhoneUid(phone), phone, phoneAuth?.uid,
    ...identities.docs.map(d => d.id)].filter(Boolean))];
  const existing = (await db.getAll(...candidates.map(uid => db.collection("users").doc(uid))))
    .filter(d => d.exists);
  if (existing.length > 1) throw new HttpsError("failed-precondition", "Найдены два профиля номера. Обратитесь в поддержку.");
  let uid = existing[0]?.id || phoneAuth?.uid;
  let account;
  if (uid) {
    try { account = await auth.getUser(uid); }
    catch (e) { if (e.code !== "auth/user-not-found") throw e; account = await auth.createUser({uid}); }
  } else {
    try { account = await auth.createUser({phoneNumber: phone}); }
    catch (e) {
      if (e.code !== "auth/phone-number-already-exists") throw e;
      account = await auth.getUserByPhoneNumber(phone);
    }
    uid = account.uid;
  }
  if (account.disabled) throw new HttpsError("permission-denied", "Аккаунт отключён.");
  const profile = db.collection("users").doc(uid);
  await db.runTransaction(async tx => {
    const doc = await tx.get(profile);
    const identity = db.collection("_buyerPhoneIdentities").doc(uid);
    const previous = await tx.get(identity);
    if (!doc.exists) tx.create(profile, {uid, phone_number: phone, created_time: FieldValue.serverTimestamp()});
    tx.set(identity, {verifiedPhone: phone, verifiedAt: FieldValue.serverTimestamp(), provider: "smsc",
      phoneAuthUid: previous.data()?.phoneAuthUid || phoneAuth?.uid || uid}, {merge: true});
  });
  return auth.createCustomToken(uid, {buyerPhoneVerified: true, verifiedPhone: phone});
}

exports.verifyBuyerSmsCode = onCall(options, async request => {
  const id = request.data?.challengeId;
  const code = request.data?.code;
  if (typeof id !== "string" || !/^[a-f0-9]{48}$/.test(id) || typeof code !== "string" || !/^\d{6}$/.test(code)) {
    throw new HttpsError("invalid-argument", "Введите шесть цифр из SMS.");
  }
  const c = config();
  const db = getFirestore();
  const ref = db.collection("_smscChallenges").doc(id);
  const phone = await db.runTransaction(async tx => {
    const doc = await tx.get(ref);
    const data = doc.data();
    if (!challengeUsable(data, Date.now())) return null;
    const correct = validCode(c.otpPepper, id, data.phone, code, data.digest);
    tx.update(ref, correct ? {status: "consumed", digest: FieldValue.delete(), consumedAt: FieldValue.serverTimestamp()}
      : {attempts: data.attempts + 1});
    return correct ? data.phone : null;
  });
  if (!phone) throw new HttpsError("unauthenticated", "Код неверен, истёк или уже использован. Запросите новый код.");
  // A transaction consumes the OTP before minting a Firebase token, preventing replay.
  return {token: await buyerToken(phone)};
});
