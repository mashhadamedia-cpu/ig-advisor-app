// اختبارات منطق التحليل. التشغيل: node --test tests/
const test = require("node:test");
const assert = require("node:assert/strict");
const A = require("../analysis.js");

const TZ = "Asia/Damascus";
const NOW = Date.UTC(2026, 11, 13, 6, 0); // 09:00 بتوقيت دمشق

function media(i, { type = "FEED", daysAgo = 2, hour = 19 } = {}) {
  // ساعة محلية في دمشق ثم تحويلها إلى لحظة زمنية
  const d = A.localParts(NOW - daysAgo * 86400000, TZ);
  const ms = A.localToEpoch(d.year, d.month, d.day, hour, 0, TZ);
  return { id: String(i), media_product_type: type, timestamp: new Date(ms).toISOString(), permalink: "" };
}

function pair(i, opts = {}, ins = {}) {
  const reach = opts.reach ?? 500;
  return {
    media: media(i, opts),
    ins: Object.assign({ reach, views: reach, likes: Math.trunc(reach / 20), saved: Math.trunc(reach / 100), shares: Math.trunc(reach / 200) }, ins),
  };
}

test("الوقت: التحويل إلى دمشق صحيح (UTC+3)", () => {
  const ts = A.parseTs("2026-12-13T12:00:00+0000", TZ);
  assert.equal(ts.hour, 15);
});

test("الوقت: صيغة +0000 تُقرأ بشكل صحيح (Safari)", () => {
  const a = A.parseTs("2026-12-13T12:00:00+0000", TZ).ms;
  const b = Date.parse("2026-12-13T12:00:00Z");
  assert.equal(a, b);
});

test("التطبيع: نسبة التخطي المئوية تُحوَّل إلى كسر", () => {
  const p = A.normalize({ id: "1", media_product_type: "REELS", timestamp: "2026-12-13T10:00:00+0000" }, { reach: 1, reels_skip_rate: 72 }, TZ);
  assert.ok(Math.abs(p.skip - 0.72) < 1e-9);
});

test("التطبيع: مقاييس الريلز لا تُقرأ للمنشورات العادية", () => {
  const p = A.normalize({ id: "1", media_product_type: "FEED", timestamp: "2026-12-13T10:00:00+0000" }, { reach: 1, reels_skip_rate: 0.5, ig_reels_avg_watch_time: 9 }, TZ);
  assert.equal(p.skip, null);
  assert.equal(p.watch, null);
});

test("المقياس: الريلز بالمشاهدات، والمنشورات بالوصول", () => {
  const reel = A.normalize({ id: "1", media_product_type: "REELS", timestamp: "2026-12-13T10:00:00+0000" }, { reach: 100, views: 300 }, TZ);
  const feed = A.normalize({ id: "2", media_product_type: "FEED", timestamp: "2026-12-13T10:00:00+0000" }, { reach: 100, views: 300 }, TZ);
  assert.equal(A.perf(reel), 300);
  assert.equal(A.perf(feed), 100);
});

test("الدرجات: بلا بيانات تكون محايدة (1)", () => {
  const s = A.hourScores([], []);
  assert.ok(s.every((v) => v === 1));
});

test("الدرجات: العينات الصغيرة تُقرَّب نحو 1", () => {
  const s = A.hourScores([5], [3]);
  assert.ok(Math.abs(s[5] - (1 * 3 + 2) / 3) < 1e-9);
});

test("التحليل: لا منشورات يعطي null", () => {
  assert.equal(A.analyzePairs([], {}, TZ), null);
});

test("التحليل: جمهور بذروة مسائية يعطي توصية بالساعة 19", () => {
  const pairs = [];
  for (let i = 0; i < 72; i++) pairs.push(pair(i, { hour: i % 24, reach: 500 }));
  const aud = {};
  for (let h = 0; h < 24; h++) aud[h] = h === 19 ? 200 : 50;
  const an = A.analyzePairs(pairs, aud, TZ);
  assert.equal(an.evidence, "نشاط المتابعين");
  assert.deepEqual(an.bestHours, [19]);
});

test("التحليل: بيانات مسطّحة بلا نمط لا تعطي توصية", () => {
  const pairs = [];
  for (let i = 0; i < 48; i++) pairs.push(pair(i, { hour: i % 24, reach: 500 }));
  const an = A.analyzePairs(pairs, {}, TZ);
  assert.equal(an.evidence, null);
  assert.deepEqual(an.bestHours, []);
});

test("التحليل: تفوّق قوي في أداء المنشورات يُكتشف بلا جمهور", () => {
  const pairs = [];
  for (let i = 0; i < 120; i++) {
    const h = i % 24;
    pairs.push(pair(i, { hour: h, reach: [19, 20, 21].includes(h) ? 1000 : 400 }));
  }
  const an = A.analyzePairs(pairs, {}, TZ);
  assert.equal(an.evidence, "أداؤك السابق");
  assert.ok(an.bestHours.includes(19));
});

test("التحليل: عدد قليل من المنشورات بلا جمهور غير موثوق", () => {
  const pairs = [0, 1, 2].map((i) => pair(i, { hour: 19 }));
  const an = A.analyzePairs(pairs, {}, TZ);
  assert.equal(an.reliable, false);
  assert.deepEqual(an.bestHours, []);
});

test("التحليل: المنشورات صفرية الأداء تُتجاهل", () => {
  const pairs = [0, 1, 2, 3].map((i) => pair(i, { reach: 0 }, { views: 0 }));
  assert.equal(A.analyzePairs(pairs, {}, TZ), null);
});

test("التشخيص: نسبة التخطي المرتفعة تُذكر", () => {
  const p = { ratio: 0.3, type: "REELS", skip: 0.8, reach: 100, likes: 5, shares: 0, saved: 0, watch: null, ts: A.parseTs("2026-12-13T10:00:00+0000", TZ) };
  A.diagnose(p, { send_rate: 0.01, like_rate: 0.05, save_rate: 0.01, watch: null }, null);
  assert.ok(p.reasons.some((r) => r.includes("التخطي")));
});

test("التشخيص: مدة المشاهدة القصيرة تُذكر", () => {
  const p = { ratio: 0.3, type: "REELS", skip: null, reach: 100, likes: 5, shares: 0, saved: 0, watch: 10, ts: A.parseTs("2026-12-13T10:00:00+0000", TZ) };
  A.diagnose(p, { send_rate: 0.01, like_rate: 0.05, save_rate: 0.01, watch: 30 }, null);
  assert.ok(p.reasons.some((r) => r.includes("مدة المشاهدة")));
});

test("التشخيص: المنشور الجيد لا يحصل على أسباب", () => {
  const p = { ratio: 1.0, type: "FEED", skip: null, reach: 100, likes: 5, shares: 0, saved: 0, watch: null, ts: A.parseTs("2026-12-13T10:00:00+0000", TZ) };
  A.diagnose(p, { send_rate: 0.01, like_rate: 0.05, save_rate: 0.01, watch: null }, null);
  assert.deepEqual(p.reasons, []);
});

test("المواعيد: يحترم الأيام المختارة ويتجاهل الماضي", () => {
  const now = Date.UTC(2026, 11, 13, 5, 0); // الأحد 08:00 دمشق
  const slots = A.nextSlots(now, TZ, [19], [1], 7); // الثلاثاء فقط
  assert.ok(slots.length >= 1);
  assert.equal(slots[0], A.localToEpoch(2026, 12, 15, 19, 0, TZ));
  const today = A.nextSlots(A.localToEpoch(2026, 12, 13, 20, 0, TZ), TZ, [19, 21], null, 0);
  assert.deepEqual(today, [A.localToEpoch(2026, 12, 13, 21, 0, TZ)]);
});

test("التقويم: ملف ICS بتوقيت UTC وتذكير قبل عشر دقائق", () => {
  const ms = A.localToEpoch(2026, 12, 15, 19, 0, TZ);
  const ics = A.buildIcs([ms], NOW);
  assert.match(ics, /DTSTART:20261215T160000Z/);
  assert.match(ics, /TRIGGER:-PT10M/);
  assert.match(ics, /BEGIN:VCALENDAR[\s\S]*END:VCALENDAR/);
});

test("البيانات التجريبية: تحتوي منشورات وجمهورًا بذروة مسائية", () => {
  const { pairs, audience } = A.demoData(TZ, NOW);
  assert.ok(pairs.length > 30);
  assert.ok(audience[20] > audience[10]);
});

test("الإدخال اليدوي: ريل صحيح يُحوَّل إلى منشور بمشاهداته", () => {
  const { pairs, errors } = A.parseManualLines("2026-12-01 20:30 | ريل | 320 | 12 | 4500", TZ);
  assert.equal(errors.length, 0);
  assert.equal(pairs.length, 1);
  const p = A.normalize(pairs[0].media, pairs[0].ins, TZ);
  assert.equal(p.type, "REELS");
  assert.equal(p.ts.hour, 20);
  assert.equal(A.perf(p), 4500);
});

test("الإدخال اليدوي: المنشور يُقاس بالإعجابات والتعليقات لأن الوصول غير متاح", () => {
  const { pairs } = A.parseManualLines("2026-12-01 13:00 | صورة | 180 | 5", TZ);
  const p = A.normalize(pairs[0].media, pairs[0].ins, TZ);
  assert.equal(p.type, "FEED");
  assert.equal(A.perf(p), 185);
});

test("الإدخال اليدوي: الأخطاء تُذكر بأرقام أسطرها", () => {
  const text = [
    "2026-12-01 20:30 | فيديو | 1 | 1",
    "2026-02-31 10:00 | صورة | 1 | 1",
    "كلام عشوائي",
    "2026-12-01 20:30 | ريل | 5 | 5",
  ].join("\n");
  const { pairs, errors } = A.parseManualLines(text, TZ);
  assert.equal(pairs.length, 0);
  assert.deepEqual(errors.map((e) => e.line), [1, 2, 3, 4]);
});

test("الإدخال اليدوي: الفواصل في الأرقام والتعليقات والأسطر الفارغة مقبولة", () => {
  const text = "# عنوان\n\n2026-12-01 20:30 | ريل | 1,200 | 30 | 9,000\n";
  const { pairs, errors, rows } = A.parseManualLines(text, TZ);
  assert.equal(errors.length, 0);
  assert.equal(rows, 1);
  assert.equal(A.perf(A.normalize(pairs[0].media, pairs[0].ins, TZ)), 9000);
});

test("الجدول: المنشور لا يستحق النشر إلا بعد الموافقة وحلول موعده", () => {
  const now = 1000;
  const base = { status: "pending", at: 500, approved: true };
  assert.equal(A.isDue(base, now), true);
  assert.equal(A.isDue({ ...base, approved: false }, now), false);
  assert.equal(A.isDue({ ...base, status: "published" }, now), false);
  assert.equal(A.isDue({ ...base, at: 2000 }, now), false);
});

test("الجدول: المستحق يُرتَّب بالأقدم أولًا", () => {
  const posts = [
    { id: "b", status: "pending", approved: true, at: 300 },
    { id: "x", status: "pending", approved: false, at: 100 },
    { id: "a", status: "pending", approved: true, at: 200 },
  ];
  assert.deepEqual(A.postsDue(posts, 1000).map((p) => p.id), ["a", "b"]);
});

test("التقويم: عنوان مخصص لتذكيرات المنشورات", () => {
  const ics = A.buildIcs([A.localToEpoch(2026, 12, 15, 19, 0, TZ)], NOW, "موعد نشر منشور");
  assert.match(ics, /SUMMARY:موعد نشر منشور/);
});

test("اختبار التبديل: العتبة حتمية ولا تقل عن 1", () => {
  const hours = Array.from({ length: 60 }, (_, i) => i % 24);
  const ratios = hours.map(() => 1);
  const t1 = A.ownLiftThreshold(hours, ratios);
  const t2 = A.ownLiftThreshold(hours, ratios);
  assert.equal(t1, t2);
  assert.ok(t1 >= 1);
});
