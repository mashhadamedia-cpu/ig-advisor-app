/*
 * مستشار النشر - واجهة التطبيق
 * تجلب بيانات حسابك من Graph API مباشرة من الهاتف، وتعرض التوصيات.
 */
(function () {
  "use strict";

  const A = window.IGAdvisor;
  const VER = "v22.0";
  const GRAPH = "https://graph.facebook.com";
  const FEED_METRICS = ["reach", "views", "likes", "comments", "saved", "shares"];
  const REELS_METRICS = FEED_METRICS.concat(["reels_skip_rate", "ig_reels_avg_watch_time"]);
  const KEY_SETTINGS = "igadv.settings";
  const KEY_DATA = "igadv.data";
  const SIX_HOURS = 6 * 3600 * 1000;
  const $ = (id) => document.getElementById(id);

  // ---------- التخزين ----------
  function readJSON(key) {
    try { return JSON.parse(localStorage.getItem(key)) || null; } catch (e) { return null; }
  }
  function writeJSON(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
  }

  const state = {
    settings: Object.assign({ userId: "", token: "", tz: "Asia/Damascus", lead: 30 }, readJSON(KEY_SETTINGS)),
    data: readJSON(KEY_DATA),
    analysis: null,
    nextSlot: null,
    alerted: new Set(),
    view: "home",
  };

  // ---------- بناء عناصر DOM بأمان ----------
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    Object.entries(props || {}).forEach(([k, v]) => {
      if (v === null || v === undefined || v === false) return;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : String(v));
    });
    kids.flat().forEach((kid) => {
      if (kid === null || kid === undefined || kid === false) return;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    });
    return el;
  }
  const card = (...kids) => h("section", { class: "card" }, ...kids);

  // ---------- عناصر مساعدة للواجهة ----------
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, 3200);
  }
  function setBusy(msg) {
    const b = $("busy");
    b.textContent = msg || "";
    b.hidden = !msg;
  }
  function showView(name) {
    state.view = name;
    document.querySelectorAll(".view").forEach((v) => { v.hidden = v.id !== "view-" + name; });
    document.querySelectorAll(".tab").forEach((t) => {
      t.setAttribute("aria-current", t.dataset.view === name ? "page" : "false");
    });
    window.scrollTo(0, 0);
  }
  function countdownText(mins) {
    if (mins < 1) return "الوقت الآن";
    const hours = Math.floor(mins / 60), rest = Math.round(mins % 60);
    if (hours === 0) return `بعد ${rest} دقيقة`;
    return `بعد ${hours} ساعة و${rest} دقيقة`;
  }
  function updatedLabel() {
    if (!state.data) return "";
    if (state.data.demo) return "بيانات تجريبية";
    if (state.data.source === "manual") return "إدخال يدوي";
    const d = new Date(state.data.savedAt);
    return "آخر تحديث " + d.toLocaleTimeString("ar", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  }

  // ---------- الاتصال بـ Graph API ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function getJson(url) {
    for (let attempt = 0; ; attempt++) {
      let res, body;
      try {
        res = await fetch(url);
        body = await res.json().catch(() => ({}));
      } catch (e) {
        if (attempt < 3) { await sleep(2 ** attempt * 1000); continue; }
        throw new Error("تعذّر الاتصال بـ Meta. تأكد من الإنترنت، وأن المتصفح لا يمنع الطلب");
      }
      if (res.ok) return body;
      const code = body && body.error && body.error.code;
      const transient = [429, 500, 502, 503, 504].includes(res.status) || [4, 17, 32, 613].includes(code);
      if (transient && attempt < 3) { await sleep(2 ** attempt * 1000); continue; }
      const msg = (body && body.error && body.error.message) || "خطأ غير معروف";
      throw new Error(`Meta رفض الطلب (${res.status}): ${msg}`);
    }
  }

  function graphUrl(cfg, path, params) {
    const url = new URL(`${GRAPH}/${VER}/${path}`);
    Object.entries(params || {}).forEach(([k, v]) => url.searchParams.set(k, v));
    url.searchParams.set("access_token", cfg.token);
    return url.toString();
  }

  function rowsToDict(data) {
    const out = {};
    (data.data || []).forEach((row) => {
      const v = row.values && row.values[0];
      if (v) out[row.name] = v.value;
    });
    return out;
  }

  async function listMedia(cfg, limit) {
    let data = await getJson(graphUrl(cfg, `${cfg.userId}/media`, {
      fields: "id,media_product_type,timestamp,permalink", limit: "50",
    }));
    const items = [];
    for (;;) {
      items.push(...(data.data || []));
      const next = data.paging && data.paging.next;
      if (!next || items.length >= limit) break;
      data = await getJson(next);
    }
    return items.slice(0, limit);
  }

  async function mediaInsights(cfg, m) {
    const isReel = m.media_product_type === "REELS";
    const metrics = isReel ? REELS_METRICS : FEED_METRICS;
    let data;
    try {
      data = await getJson(graphUrl(cfg, `${m.id}/insights`, { metric: metrics.join(",") }));
    } catch (e) {
      if (!isReel) throw e;
      // بعض مقاييس الريلز قد لا تتوفر لكل منشور، فنعود إلى الأساسية
      data = await getJson(graphUrl(cfg, `${m.id}/insights`, { metric: FEED_METRICS.join(",") }));
    }
    return rowsToDict(data);
  }

  async function fetchAudience(cfg) {
    try {
      const data = await getJson(graphUrl(cfg, `${cfg.userId}/insights`, {
        metric: "online_followers", period: "lifetime",
      }));
      const row = (data.data || []).find((r) => r.name === "online_followers");
      const v = row && row.values && row.values[0] && row.values[0].value;
      if (!v || typeof v !== "object") return {};
      const out = {};
      Object.entries(v).forEach(([k, val]) => {
        const hour = Number(k);
        if (Number.isInteger(hour) && hour >= 0 && hour < 24) out[hour] = Number(val) || 0;
      });
      return out;
    } catch (e) {
      toast("تعذّر جلب أوقات نشاط المتابعين");
      return {};
    }
  }

  async function pool(items, limit, worker) {
    let i = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        await worker(items[idx], idx);
      }
    });
    await Promise.all(runners);
  }

  async function fetchLive(cfg) {
    const cutoff = Date.now() - A.C.ANALYZE_DAYS * 86400000;
    const all = await listMedia(cfg, 150);
    const recent = [];
    for (const m of all) {
      const ms = Date.parse(m.timestamp.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
      if (ms < cutoff) break; // القائمة من الأحدث إلى الأقدم
      recent.push(m);
    }
    const results = new Array(recent.length);
    let failed = 0, done = 0;
    await pool(recent, 4, async (m, idx) => {
      try {
        results[idx] = { media: m, ins: await mediaInsights(cfg, m) };
      } catch (e) {
        failed++;
      }
      done++;
      setBusy(`جارٍ جلب المنشورات ${done} من ${recent.length}`);
    });
    if (failed) toast(`تعذّر جلب مقاييس ${failed} منشور وتم تجاهلها`);
    return results.filter(Boolean);
  }

  // ---------- التحديث والتحليل ----------
  async function refresh() {
    const cfg = state.settings;
    if (!cfg.userId || !cfg.token) {
      toast("أدخل معرّف الحساب ورمز الوصول أولًا");
      showView("settings");
      return;
    }
    setBusy("جارٍ جلب البيانات...");
    try {
      const pairs = await fetchLive(cfg);
      const audience = await fetchAudience(cfg);
      state.data = { savedAt: Date.now(), pairs, audience, demo: false };
      writeJSON(KEY_DATA, state.data);
      analyzeAndRender();
      toast("تم تحديث البيانات");
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy("");
    }
  }

  function loadDemo() {
    const tz = state.settings.tz;
    const { pairs, audience } = A.demoData(tz, Date.now());
    state.data = { savedAt: Date.now(), pairs, audience, demo: true };
    writeJSON(KEY_DATA, state.data);
    analyzeAndRender();
    showView("home");
    toast("تم تحميل بيانات تجريبية");
  }

  // تحليل المنشورات التي يُدخلها المستخدم يدويًا، دون رمز ودون اتصال بـ Meta
  function onManual() {
    const box = $("manual-errors");
    const res = A.parseManualLines($("in-manual").value, state.settings.tz);
    box.replaceChildren();
    if (res.errors.length) {
      box.hidden = false;
      box.append(h("p", { text: `${res.errors.length} سطر يحتاج تصحيحًا:` }));
      box.append(h("ul", null, res.errors.slice(0, 8).map((e) => h("li", { text: `السطر ${e.line}: ${e.msg}` }))));
      toast("راجع الأسطر المذكورة أسفل الخانة");
      return;
    }
    if (!res.pairs.length) {
      box.hidden = true;
      toast("أدخل منشورًا واحدًا على الأقل");
      return;
    }
    box.hidden = true;
    state.data = { savedAt: Date.now(), pairs: res.pairs, audience: {}, demo: false, source: "manual" };
    writeJSON(KEY_DATA, state.data);
    analyzeAndRender();
    showView("home");
    toast(`تم تحليل ${res.pairs.length} منشورًا`);
  }

  function analyzeAndRender() {
    if (!state.data) {
      state.analysis = null;
      renderHome();
      renderWeak();
      return;
    }
    try {
      state.analysis = A.analyzePairs(state.data.pairs, state.data.audience, state.settings.tz);
    } catch (e) {
      state.analysis = null;
      toast("تعذّر تحليل البيانات: " + e.message);
    }
    $("status").textContent = updatedLabel();
    renderHome();
    renderWeak();
    updateNext();
  }

  // ---------- الصفحة الرئيسية ----------
  function renderHome() {
    const box = $("home-body");
    box.replaceChildren();
    if (!state.data) {
      box.append(card(
        h("h2", { text: "لا توجد بيانات بعد" }),
        h("p", { class: "muted", text: "اضغط «تحديث البيانات» بعد إدخال حسابك في الإعدادات، أو جرّب بيانات تجريبية من الإعدادات." })
      ));
      return;
    }
    const an = state.analysis;
    if (!an) {
      box.append(card(h("p", { text: "لا توجد منشورات كافية خلال آخر 60 يومًا لتحليلها." })));
      return;
    }

    box.append(h("section", { class: "card hero" },
      h("p", { class: "muted", text: "أقرب وقت مقترح للنشر" }),
      h("p", { class: "big", id: "next-when" }),
      h("p", { class: "countdown", id: "countdown" }),
      h("p", { class: "muted", id: "evidence" }),
      h("div", { class: "actions" },
        h("button", { class: "btn primary", id: "btn-ics", onclick: exportIcs, text: "أضف التذكيرات إلى التقويم" })
      )
    ));

    const hoursCard = card(h("h2", { text: "أفضل ساعات النشر" }));
    if (an.bestHours.length) {
      hoursCard.append(h("div", { class: "chips" },
        an.bestHours.map((hr) => h("span", { class: "chip", text: `${String(hr).padStart(2, "0")}:00` }))
      ));
      if (an.bestDays) {
        hoursCard.append(h("p", { class: "muted", text: "أفضل الأيام: " + an.bestDays.map((d) => A.WEEKDAYS_AR[d]).join("، ") }));
      }
    } else {
      hoursCard.append(h("p", { class: "muted", text: "لا يوجد توقيت متفوق بوضوح في بياناتك حتى الآن. استمر في النشر بأوقات متنوعة لجمع بيانات أوضح." }));
    }
    box.append(hoursCard);

    const types = Object.entries(an.types).map(([t, v]) =>
      h("p", { class: "metric", text: `متوسط أداء ${t === "REELS" ? "الريلز" : "المنشورات"}: ${Math.round(v.avg).toLocaleString("ar")} (${v.count} منشور)` })
    );
    box.append(card(
      h("h2", { text: "ملخص" }),
      h("p", { class: "muted", text: `المنشورات المحللة: ${an.n} خلال آخر ${A.C.ANALYZE_DAYS} يومًا` }),
      types,
      h("p", { class: "muted small", text: "هذه توصيات مبنية على بياناتك، لا وعود بالوصول. جرّب كل تعديل على منشورين متتاليين على الأقل." })
    ));
    updateNext();
  }

  function updateNext() {
    const an = state.analysis;
    const whenEl = $("next-when");
    if (!an || !whenEl) return;
    const tz = state.settings.tz;
    const now = Date.now();
    const slots = an.bestHours.length ? A.nextSlots(now, tz, an.bestHours, an.bestDays, 7) : [];
    if (!slots.length) {
      whenEl.textContent = "لا يوجد وقت متفوق بوضوح بعد";
      $("countdown").textContent = "";
      $("evidence").textContent = "";
      state.nextSlot = null;
      return;
    }
    const next = slots[0];
    state.nextSlot = next;
    whenEl.textContent = A.formatWhen(next, tz);
    const minutes = (next - now) / 60000;
    $("countdown").textContent = countdownText(minutes);
    $("evidence").textContent = `مصدر التوصية: ${an.evidence}`;

    if (minutes > 0 && minutes <= state.settings.lead && !state.alerted.has(next)) {
      state.alerted.add(next);
      alertUser(next);
    }
  }

  function alertUser(ms) {
    const text = `⏰ حان وقت النشر المقترح: ${A.formatWhen(ms, state.settings.tz)}`;
    const banner = $("alert-banner");
    banner.textContent = text;
    banner.hidden = false;
    setTimeout(() => { banner.hidden = true; }, 15000);
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification("مستشار النشر", { body: text });
    }
    if (navigator.vibrate) navigator.vibrate(200);
  }

  function exportIcs() {
    const an = state.analysis;
    if (!an || !an.bestHours.length) {
      toast("لا توجد أوقات مقترحة لإضافتها");
      return;
    }
    const slots = A.nextSlots(Date.now(), state.settings.tz, an.bestHours, an.bestDays, 28);
    const blob = new Blob([A.buildIcs(slots, Date.now())], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = h("a", { href: url, download: "post-times.ics" });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast(`تم تجهيز ${slots.length} تذكيرًا للأسابيع الأربعة القادمة`);
  }

  // ---------- المنشورات الضعيفة ----------
  function renderWeak() {
    const box = $("weak-body");
    box.replaceChildren();
    const an = state.analysis;
    if (!an) {
      box.append(card(h("p", { text: "لا توجد بيانات لعرضها بعد." })));
      return;
    }
    const weak = an.posts
      .filter((p) => p.ratio < A.C.LOW_RATIO)
      .sort((a, b) => a.ratio - b.ratio)
      .slice(0, 10);
    if (!weak.length) {
      box.append(card(h("p", { text: "لا توجد منشورات ضعيفة بشكل ملحوظ في الفترة المحللة." })));
      return;
    }
    weak.forEach((p) => box.append(weakCard(p)));
  }

  function weakCard(p) {
    const tz = state.settings.tz;
    const kind = p.type === "REELS" ? "ريلز" : "منشور";
    const pct = Math.round(p.ratio * 100);
    const children = [
      h("div", { class: "row" },
        h("span", { class: "badge", text: kind }),
        h("span", { class: "muted", text: A.formatWhen(p.ts.ms, tz) })
      ),
      h("p", { class: "metric", text: `الأداء: ${Math.round(A.perf(p)).toLocaleString("ar")} (${pct}% من معتادك في نوعه)` }),
      h("h3", { text: "الأسباب المحتملة" }),
      h("ul", null, p.reasons.map((r) => h("li", { text: r }))),
      h("h3", { text: "اقتراحات للتعديل" }),
      h("ul", null, p.tips.map((t) => h("li", { text: t }))),
    ];
    if (/^https:\/\//.test(p.link)) {
      children.push(h("a", { class: "btn ghost block", href: p.link, target: "_blank", rel: "noopener", text: "فتح المنشور" }));
    }
    return h("section", { class: "card" }, ...children);
  }

  // ---------- الإعدادات ----------
  function fillSettingsForm() {
    $("in-user").value = state.settings.userId || "";
    $("in-token").value = state.settings.token || "";
    $("in-tz").value = state.settings.tz || "Asia/Damascus";
    $("in-lead").value = state.settings.lead || 30;
  }

  async function onSave() {
    const userId = $("in-user").value.trim();
    const token = $("in-token").value.trim();
    const tz = $("in-tz").value.trim() || "Asia/Damascus";
    const lead = Math.max(5, Math.min(180, parseInt($("in-lead").value, 10) || 30));
    if (!/^\d+$/.test(userId)) return toast("معرّف الحساب يجب أن يكون أرقامًا فقط");
    if (!token) return toast("أدخل رمز الوصول");
    try {
      new Intl.DateTimeFormat("en", { timeZone: tz });
    } catch (e) {
      return toast("المنطقة الزمنية غير صحيحة، مثال: Asia/Damascus");
    }
    state.settings = { userId, token, tz, lead };
    writeJSON(KEY_SETTINGS, state.settings);
    await refresh();
    showView("home");
  }

  async function onNotify() {
    if (!("Notification" in window)) return toast("هذا المتصفح لا يدعم التنبيهات");
    const perm = await Notification.requestPermission();
    toast(perm === "granted" ? "تم تفعيل التنبيهات" : "لم تُفعّل التنبيهات");
  }

  function onClear() {
    if (!confirm("سيتم حذف الرمز وكل البيانات من هذا الهاتف. هل تريد المتابعة؟")) return;
    localStorage.removeItem(KEY_SETTINGS);
    localStorage.removeItem(KEY_DATA);
    location.reload();
  }

  // ---------- التهيئة ----------
  function bind() {
    document.querySelectorAll(".tab").forEach((t) => {
      t.addEventListener("click", () => showView(t.dataset.view));
    });
    $("btn-refresh").addEventListener("click", refresh);
    $("btn-save").addEventListener("click", onSave);
    $("btn-demo").addEventListener("click", loadDemo);
    $("btn-manual").addEventListener("click", onManual);
    $("btn-notify").addEventListener("click", onNotify);
    $("btn-clear").addEventListener("click", onClear);
  }

  function registerSW() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }
  }

  function init() {
    bind();
    fillSettingsForm();
    registerSW();
    analyzeAndRender();

    if (!state.data && !state.settings.userId) {
      showView("settings");
      toast("أدخل حسابك ورمز الوصول، أو جرّب بيانات تجريبية");
    } else {
      showView("home");
    }

    setInterval(updateNext, 30000);

    const stale = !state.data || Date.now() - state.data.savedAt > SIX_HOURS;
    const keepLocal = state.data && (state.data.demo || state.data.source === "manual");
    if (state.settings.userId && state.settings.token && stale && !keepLocal) {
      refresh();
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
