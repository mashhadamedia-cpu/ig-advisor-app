/*
 * مستشار النشر - منطق التحليل
 * يطابق منطق ig_growth_advisor.py، ويعمل في المتصفح، ويُستخدم في اختبارات Node أيضًا.
 */
(function (root) {
  "use strict";

  const C = {
    ANALYZE_DAYS: 60,
    MIN_POSTS_RELIABLE: 10,
    MIN_POSTS_FOR_DAYS: 8,
    PRIOR_WEIGHT: 2.0,
    LOW_RATIO: 0.6,
    HIGH_SKIP: 0.6,
    MIN_LIFT: 1.2,
    PERM_TRIALS: 300,
    PERM_Q: 0.95,
  };

  const WEEKDAYS_AR = ["الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت", "الأحد"];
  const WD = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  const DAY_MS = 86400000;

  // ---------- أدوات عامة ----------
  function median(xs) {
    if (!xs.length) return 0;
    const s = xs.slice().sort((a, b) => a - b);
    const n = s.length, mid = Math.floor(n / 2);
    return n % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }
  function mean(xs) {
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
  }
  function rate(num, den) {
    return den ? num / den : 0;
  }
  function pad(n) {
    return (n < 10 ? "0" : "") + n;
  }
  // مولّد أرقام عشوائية قابل للتكرار (بذرة ثابتة)
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ---------- الوقت والمنطقة الزمنية ----------
  function localParts(ms, tz) {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", weekday: "short",
    });
    const o = {};
    fmt.formatToParts(new Date(ms)).forEach((p) => { o[p.type] = p.value; });
    return {
      year: +o.year, month: +o.month, day: +o.day,
      hour: (+o.hour) % 24, minute: +o.minute, weekday: WD[o.weekday],
    };
  }
  function tzOffsetMs(ms, tz) {
    const p = localParts(ms, tz);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    return asUtc - Math.floor(ms / 60000) * 60000;
  }
  // يحوّل وقتًا محليًا في منطقة معينة إلى لحظة زمنية (ms)
  function localToEpoch(y, mo, d, h, mi, tz) {
    const guess = Date.UTC(y, mo - 1, d, h, mi);
    const first = guess - tzOffsetMs(guess, tz);
    return guess - tzOffsetMs(first, tz);
  }
  // Safari لا يقبل +0000 بدون نقطتين، لذا نصلح الصيغة أولًا
  function parseTs(s, tz) {
    const ms = Date.parse(String(s).replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
    const p = localParts(ms, tz);
    p.ms = ms;
    return p;
  }

  // ---------- التطبيع والمقاييس ----------
  function normalize(media, ins, tz) {
    const ptype = media.media_product_type || "FEED";
    const isReel = ptype === "REELS";
    let skip = isReel && ins.reels_skip_rate != null ? ins.reels_skip_rate : null;
    if (skip != null && skip > 1) skip = skip / 100;
    const watch = isReel && ins.ig_reels_avg_watch_time != null ? ins.ig_reels_avg_watch_time : null;
    return {
      id: media.id,
      type: ptype,
      ts: parseTs(media.timestamp, tz),
      link: media.permalink || "",
      reach: ins.reach || 0,
      views: ins.views || 0,
      likes: ins.likes || 0,
      comments: ins.comments || 0,
      saved: ins.saved || 0,
      shares: ins.shares || 0,
      skip,
      watch,
      manual: !!ins.manual,
    };
  }
  // مقياس الانتشار: الريلز بالمشاهدات، والمنشورات بالوصول
  // المنشورات المُدخلة يدويًا لا يظهر فيها الوصول، فنقيس الريلز بالمشاهدات والمنشورات بالإعجابات والتعليقات
  function perf(p) {
    if (p.manual) return p.type === "REELS" ? p.views : p.likes + p.comments;
    return p.type === "REELS" ? (p.views || p.reach) : (p.reach || p.views);
  }
  function mediansFor(posts) {
    const withReach = posts.filter((p) => p.reach);
    return {
      perf: median(posts.map(perf)),
      watch: median(posts.filter((p) => p.watch).map((p) => p.watch)),
      like_rate: median(withReach.map((p) => rate(p.likes, p.reach))),
      send_rate: median(withReach.map((p) => rate(p.shares, p.reach))),
      save_rate: median(withReach.map((p) => rate(p.saved, p.reach))),
    };
  }
  function mediansByType(posts) {
    const out = { ALL: mediansFor(posts) };
    for (const t of new Set(posts.map((p) => p.type))) {
      const sub = posts.filter((p) => p.type === t);
      if (sub.length >= 3) out[t] = mediansFor(sub); // لا نقارن الريلز بالمنشورات إلا بعينة كافية
    }
    return out;
  }

  // ---------- درجات الساعات والأيام ----------
  // متوسط نسبة أداء كل ساعة، مقرّب من 1 عند قلة العينات
  function hourScores(hours, ratios) {
    const buckets = Array.from({ length: 24 }, () => []);
    hours.forEach((h, i) => buckets[h].push(ratios[i]));
    return buckets.map((vals) => {
      const m = vals.length ? mean(vals) : 1;
      return (vals.length * m + C.PRIOR_WEIGHT) / (vals.length + C.PRIOR_WEIGHT);
    });
  }
  function dayScores(posts) {
    const buckets = Array.from({ length: 7 }, () => []);
    posts.forEach((p) => buckets[p.ts.weekday].push(p.ratio));
    return buckets.map((vals) => {
      const m = vals.length ? median(vals) : 1;
      return (vals.length * m + C.PRIOR_WEIGHT) / (vals.length + C.PRIOR_WEIGHT);
    });
  }
  // نسبة أعلى قيمة إلى الوسيط
  function peakLift(arr) {
    return Math.max(...arr) / (median(arr) || 1);
  }
  // اختبار التبديل: أعلى تفوّق يظهر صدفةً في 95% من التوزيعات العشوائية للساعات
  function ownLiftThreshold(hours, ratios) {
    const rnd = mulberry32(0);
    const sh = hours.slice();
    const lifts = [];
    for (let t = 0; t < C.PERM_TRIALS; t++) {
      for (let i = sh.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [sh[i], sh[j]] = [sh[j], sh[i]];
      }
      lifts.push(peakLift(hourScores(sh, ratios)));
    }
    lifts.sort((a, b) => a - b);
    return lifts[Math.floor(C.PERM_Q * (C.PERM_TRIALS - 1))];
  }

  // ---------- التشخيص ----------
  function diagnose(p, m, goodHours) {
    p.reasons = [];
    p.tips = [];
    if (p.ratio >= C.LOW_RATIO) return;
    const R = p.reasons, T = p.tips;
    const reach = p.reach;
    const likeR = rate(p.likes, reach);
    const sendR = rate(p.shares, reach);
    const saveR = rate(p.saved, reach);

    if (p.skip != null && p.skip >= C.HIGH_SKIP) {
      R.push(`نسبة التخطي مرتفعة (${Math.round(p.skip * 100)}%): جزء كبير من المشاهدين يغادر خلال أول 3 ثوانٍ`);
      T.push("أعد كتابة أول 3 ثوانٍ: ابدأ بالنتيجة أو بسؤال محدد، واجعل النص على الشاشة من اللحظة الأولى");
    }
    if (p.watch && m.watch && p.watch < 0.7 * m.watch) {
      R.push("متوسط مدة المشاهدة أقل من معتادك، وهي من أقوى الإشارات في ترتيب الريلز بحسب المصادر");
      T.push("شدّ الدقيقة الأولى: افتح بوعد أو سؤال يُحسم لاحقًا، واحذف المقدمات والحشو");
    }
    if (reach && m.send_rate && sendR < 0.7 * m.send_rate) {
      R.push("الإرسال والمشاركة أقل من معتادك، وهي من الإشارات التي يعطيها آدم موسيري (رئيس Instagram) وزنًا كبيرًا");
      T.push("صمّم المحتوى ليُرسَل: موقف يخص شخصًا بعينه، أو معلومة تبدأ بـ«هذا يذكّرني بـ...»");
    }
    if (reach && m.like_rate && likeR < 0.7 * m.like_rate) {
      R.push("الإعجابات قليلة مقارنةً بعدد من وصلهم المنشور");
      T.push("جرّب زاوية أكثر تحديدًا أو رأيًا واضحًا في السطر الأول، فالعام والمألوف لا يحفّز التفاعل");
    }
    if (reach && m.save_rate && saveR < 0.7 * m.save_rate) {
      R.push("الحفظ أقل من معتادك");
      T.push("قدّم شيئًا يُعاد استخدامه: قائمة، خطوات، قالب، أو مقارنة");
    }
    if (goodHours && !goodHours.has(p.ts.hour)) {
      R.push(`نُشر الساعة ${pad(p.ts.hour)}:${pad(p.ts.minute)}، خارج أفضل ساعاتك المحسوبة`);
      T.push("انقل النشر القادم إلى إحدى الساعات المقترحة، أو جدوِله عبر أداة جدولة");
    }
    if (reach && m.like_rate && likeR >= m.like_rate) {
      R.push("من وصل إليه تفاعل بشكل جيد، لكن عدد من وصل قليل");
      T.push("المحتوى يعمل، والمشكلة في التوزيع: جرّب موضوعًا أوسع، أو تنسيقًا يصل إلى غير المتابعين مثل الريلز");
    }
    if (!R.length) {
      R.push("الأداء أقل من المعتاد دون سبب واضح في المقاييس المتاحة، وقد يكون السبب الموضوع أو توقيت النشر أو تغيّر الجمهور");
      T.push("قارن هذا المنشور بمنشورين ناجحين من الفترة نفسها: الفكرة، وأول ثانية، والتوقيت");
    }
  }

  // ---------- التحليل الكامل ----------
  function analyzeCore(input, audience, tz) {
    const posts = input.filter((p) => perf(p) > 0);
    if (!posts.length) return null;

    const meds = mediansByType(posts);
    for (const p of posts) {
      const m = meds[p.type] || meds.ALL;
      p.ratio = m.perf ? perf(p) / m.perf : 1;
    }

    const hours = posts.map((p) => p.ts.hour);
    const ratios = posts.map((p) => p.ratio);
    const ownHour = hourScores(hours, ratios);
    const nHour = Array.from({ length: 24 }, (_, h) => hours.filter((x) => x === h).length);
    const ownDay = dayScores(posts);

    const hasAud = !!audience && Object.keys(audience).length > 0;
    const audRaw = Array.from({ length: 24 }, (_, h) => Number((audience && audience[h]) || 0));
    let aud;
    if (hasAud) {
      const peak = Math.max(...Object.values(audience).map(Number)) || 1;
      aud = audRaw.map((v) => v / peak);
    } else {
      aud = Array(24).fill(1);
    }
    const finalS = aud.map((a, h) => a * ownHour[h]);

    // هل هناك دليل على توقيت متفوق؟
    const reliable = hasAud || posts.length >= C.MIN_POSTS_RELIABLE;
    let evidence = null;
    if (reliable && hasAud && peakLift(audRaw) >= C.MIN_LIFT) {
      evidence = "نشاط المتابعين";
    } else if (reliable && peakLift(ownHour) > ownLiftThreshold(hours, ratios)) {
      evidence = "أداؤك السابق";
    }
    const clear = evidence !== null;

    const ranked = [...Array(24).keys()].sort((a, b) => finalS[b] - finalS[a] || a - b);
    const top = finalS[ranked[0]];
    const good = clear
      ? new Set([...Array(24).keys()].filter((h) => finalS[h] >= 0.7 * top))
      : null;
    const bestHours = ranked.slice(0, 3).filter((h) => good && good.has(h));

    const spread = Math.max(...ownDay) - Math.min(...ownDay);
    const bestDays = posts.length >= C.MIN_POSTS_FOR_DAYS && spread > 0.1
      ? [...Array(7).keys()].sort((a, b) => ownDay[b] - ownDay[a] || a - b).slice(0, 2)
      : null;

    for (const p of posts) diagnose(p, meds[p.type] || meds.ALL, good);

    const types = {};
    for (const t of new Set(posts.map((p) => p.type))) {
      const vals = posts.filter((p) => p.type === t).map(perf);
      types[t] = { count: vals.length, avg: mean(vals) };
    }

    return {
      n: posts.length,
      posts,
      audience: hasAud ? audience : null,
      reliable,
      evidence,
      bestHours,
      bestDays,
      hourDetail: Array.from({ length: 24 }, (_, h) => ({ aud: aud[h], own: ownHour[h], n: nHour[h] })),
      types,
    };
  }

  function analyzePairs(pairs, audience, tz) {
    return analyzeCore(pairs.map((pr) => normalize(pr.media, pr.ins, tz)), audience, tz);
  }

  // ---------- بيانات تجريبية ----------
  function demoData(tz, nowMs) {
    const rnd = mulberry32(42);
    const audience = {};
    for (let h = 0; h < 24; h++) {
      let v = 60 + Math.floor(rnd() * 16);
      if (h >= 7 && h <= 9) v += 40;
      if (h >= 12 && h <= 13) v += 60;
      if (h >= 19 && h <= 21) v += 110;
      if (h <= 4) v -= 40;
      audience[h] = Math.max(v, 5);
    }
    const hoursPick = [8, 9, 12, 13, 15, 18, 19, 20, 21, 22, 23];
    const pairs = [];
    for (let i = 0; i < 70; i++) {
      const dayOff = Math.floor(rnd() * C.ANALYZE_DAYS);
      const hour = hoursPick[Math.floor(rnd() * hoursPick.length)];
      const minute = Math.floor(rnd() * 60);
      const dp = localParts(nowMs - dayOff * DAY_MS, tz);
      const ms = localToEpoch(dp.year, dp.month, dp.day, hour, minute, tz);
      if (ms > nowMs) continue;
      const wd = localParts(ms, tz).weekday;
      const isReel = rnd() < 0.6;
      let boost = 1;
      if (hour >= 19 && hour <= 21) boost += 0.5;
      if (wd === 1 || wd === 3) boost += 0.2;
      let reach = Math.trunc((300 + Math.floor(rnd() * 601)) * boost);
      if (rnd() < 0.25) reach = Math.trunc(reach * 0.35); // منشورات ضعيفة عمدًا للتجربة
      const views = Math.trunc(reach * (isReel ? 1.1 + rnd() * 0.7 : 1.1));
      const media = {
        id: "demo_" + i,
        media_product_type: isReel ? "REELS" : "FEED",
        timestamp: new Date(ms).toISOString(),
        permalink: "",
      };
      const ins = {
        reach,
        views,
        likes: Math.trunc(reach * (0.03 + rnd() * 0.06)),
        comments: Math.trunc(reach * (0.001 + rnd() * 0.009)),
        saved: Math.trunc(reach * (0.005 + rnd() * 0.025)),
        shares: Math.trunc(reach * (0.002 + rnd() * 0.018)),
      };
      if (isReel) {
        ins.reels_skip_rate = Math.round((0.3 + rnd() * 0.55) * 100) / 100;
        ins.ig_reels_avg_watch_time = Math.round((4 + rnd() * 8) * 10) / 10;
      }
      pairs.push({ media, ins });
    }
    return { pairs, audience };
  }

  // ---------- المواعيد ----------
  // أول لحظات نشر مقترحة بعد الآن، حسب الساعات والأيام المختارة
  function nextSlots(nowMs, tz, hours, days, horizonDays) {
    const now = localParts(nowMs, tz);
    const base = Date.UTC(now.year, now.month - 1, now.day);
    const out = [];
    const sortedHours = hours.slice().sort((a, b) => a - b);
    for (let off = 0; off <= horizonDays; off++) {
      const d = new Date(base + off * DAY_MS);
      const wd = (d.getUTCDay() + 6) % 7;
      if (days && days.length && !days.includes(wd)) continue;
      const y = d.getUTCFullYear(), mo = d.getUTCMonth() + 1, da = d.getUTCDate();
      for (const h of sortedHours) {
        const ms = localToEpoch(y, mo, da, h, 0, tz);
        if (ms > nowMs) out.push(ms);
      }
    }
    return out;
  }

  function formatWhen(ms, tz) {
    return new Intl.DateTimeFormat("ar", {
      timeZone: tz, weekday: "long", day: "numeric", month: "long",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(ms);
  }

  // ملف تقويم (ICS) فيه تذكيرات قبل كل وقت مقترح بعشر دقائق
  function buildIcs(slots, nowMs, summary) {
    const fmt = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//IG Post Advisor//AR", "CALSCALE:GREGORIAN"];
    for (const ms of slots) {
      lines.push(
        "BEGIN:VEVENT",
        `UID:igadv-${ms}@local`,
        `DTSTAMP:${fmt(nowMs)}`,
        `DTSTART:${fmt(ms)}`,
        `DTEND:${fmt(ms + 30 * 60000)}`,
        `SUMMARY:${summary || "وقت نشر مقترح على إنستغرام"}`,
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "DESCRIPTION:تذكير بالنشر",
        "TRIGGER:-PT10M",
        "END:VALARM",
        "END:VEVENT"
      );
    }
    lines.push("END:VCALENDAR");
    return lines.join("\r\n");
  }

  // ---------- الإدخال اليدوي ----------
  // كل سطر: التاريخ والوقت | النوع | الإعجابات | التعليقات | المشاهدات (إلزامية للريلز)
  const TYPE_WORDS = {
    "ريل": "REELS", "ريلز": "REELS", "reel": "REELS", "reels": "REELS",
    "صورة": "FEED", "منشور": "FEED", "كاروسيل": "FEED", "photo": "FEED", "post": "FEED", "carousel": "FEED",
  };
  const MAX_MANUAL_LINES = 300;

  function parseCount(s) {
    const v = String(s == null ? "" : s).replace(/[,\s]/g, "");
    return /^\d+$/.test(v) ? Number(v) : null;
  }

  // يحوّل النص المُدخل إلى أزواج بنفس شكل بيانات Graph API، ويُرجع أخطاء بأرقام أسطرها
  function parseManualLines(text, tz) {
    const pairs = [], errors = [];
    const lines = String(text || "").split(/\r?\n/);
    let rows = 0;
    lines.forEach((raw, idx) => {
      const line = raw.trim();
      if (!line || line.startsWith("#")) return;
      rows++;
      const no = idx + 1;
      const fail = (msg) => { errors.push({ line: no, msg }); };
      if (rows > MAX_MANUAL_LINES) return fail(`الحد الأقصى ${MAX_MANUAL_LINES} سطرًا`);

      const cells = line.split("|").map((s) => s.trim());
      if (cells.length < 4) return fail("السطر يحتاج: التاريخ والوقت | النوع | الإعجابات | التعليقات");

      const m = cells[0].match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})$/);
      if (!m) return fail("التاريخ والوقت يُكتبان هكذا: 2026-12-01 20:30");
      const [y, mo, d, h, mi] = m.slice(1).map(Number);
      if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return fail("التاريخ أو الوقت غير صحيح");
      const ms = localToEpoch(y, mo, d, h, mi, tz);
      const back = localParts(ms, tz);
      if (back.year !== y || back.month !== mo || back.day !== d || back.hour !== h) return fail("هذا التاريخ غير موجود");

      const kind = TYPE_WORDS[cells[1].toLowerCase()];
      if (!kind) return fail("النوع يجب أن يكون: ريل أو صورة أو كاروسيل");

      const likes = parseCount(cells[2]), comments = parseCount(cells[3]);
      if (likes === null || comments === null) return fail("الإعجابات والتعليقات أرقام فقط");

      const raw4 = cells[4] || "";
      const views = raw4 ? parseCount(raw4) : null;
      if (raw4 && views === null) return fail("المشاهدات أرقام فقط");
      if (kind === "REELS" && views === null) return fail("الريلز يحتاج عدد المشاهدات في الخانة الخامسة");

      pairs.push({
        media: { id: "manual_" + no, media_product_type: kind, timestamp: new Date(ms).toISOString(), permalink: "" },
        ins: { views: views || 0, likes, comments, reach: 0, saved: 0, shares: 0, manual: true },
      });
    });
    return { pairs, errors, rows };
  }

  // ---------- جدول المنشورات ----------
  // المنشور مستحق إذا وافقت عليه، ولم يُنشر بعد، وحان موعده
  function isDue(post, nowMs) {
    return !!post && post.approved === true && post.status === "pending" && post.at <= nowMs;
  }
  function postsDue(posts, nowMs) {
    return posts.filter((p) => isDue(p, nowMs)).sort((a, b) => a.at - b.at);
  }

  const api = {
    C, WEEKDAYS_AR, median, mean, mulberry32, localParts, localToEpoch, parseTs,
    normalize, perf, hourScores, dayScores, peakLift, ownLiftThreshold, diagnose,
    analyzeCore, analyzePairs, demoData, nextSlots, formatWhen, buildIcs, parseManualLines,
    isDue, postsDue,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.IGAdvisor = api;
  }
})(typeof self !== "undefined" ? self : this);
