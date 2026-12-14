#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
اختبار واجهة الهاتف: يشغّل التطبيق في Chrome بمحاكاة iPhone 13، ويحاكي استجابات Meta.
التشغيل: python3 tests/ui_test.py   (يحتاج Playwright و Chrome)
لقطات الشاشة تُحفظ في tests/shots/
"""
import json
import os
import subprocess
import sys
import time
import urllib.parse
from datetime import datetime, timedelta, timezone

from playwright.sync_api import sync_playwright

APP = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SHOTS = os.path.join(os.path.dirname(__file__), "shots")
PORT = 8765
os.makedirs(SHOTS, exist_ok=True)

MEDIA = []
for i in range(16):
    reel = i % 2 == 0
    hour = 19 if i % 3 else 9
    ts = (datetime.now(timezone.utc) - timedelta(days=2 * i + 1)).replace(hour=(hour - 3) % 24, minute=0, second=0, microsecond=0)
    MEDIA.append({
        "id": f"m{i}",
        "media_product_type": "REELS" if reel else "FEED",
        "timestamp": ts.strftime("%Y-%m-%dT%H:%M:%S+0000"),
        "permalink": f"https://www.instagram.com/p/mock{i}/",
    })


def insights_for(media_id):
    idx = int(media_id[1:])
    m = MEDIA[idx]
    base = 900 if (m["media_product_type"] == "REELS") else 500
    if idx % 4 == 1:
        base = int(base * 0.3)  # منشورات ضعيفة للاختبار
    vals = {"reach": base, "views": int(base * 1.4), "likes": base // 15, "saved": base // 60,
            "shares": base // 120, "comments": base // 200}
    if m["media_product_type"] == "REELS":
        vals["reels_skip_rate"] = 0.7 if idx % 4 == 1 else 0.35
        vals["ig_reels_avg_watch_time"] = 4.0 if idx % 4 == 1 else 9.0
    return {"data": [{"name": k, "period": "lifetime", "values": [{"value": v}]} for k, v in vals.items()]}


def fake_graph(route, request):
    url = urllib.parse.urlparse(request.url)
    query = urllib.parse.parse_qs(url.query)
    headers = {"Access-Control-Allow-Origin": "*", "Content-Type": "application/json"}
    if url.path.endswith("/media"):
        body = {"data": MEDIA}
    elif url.path.endswith("/insights") and query.get("metric", [""])[0] == "online_followers":
        body = {"data": [{"name": "online_followers", "period": "lifetime",
                          "values": [{"value": {str(h): (200 if h in (19, 20, 21) else 60) for h in range(24)}}]}]}
    elif url.path.endswith("/insights"):
        media_id = url.path.strip("/").split("/")[1]
        body = insights_for(media_id)
    else:
        return route.fulfill(status=404, headers=headers, body=json.dumps({"error": {"message": "unknown"}}))
    route.fulfill(status=200, headers=headers, body=json.dumps(body))


def start_server():
    return subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
                            cwd=APP, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def main():
    server = start_server()
    time.sleep(1)
    failures = []
    errors = []

    def check(cond, msg):
        print(("  ok   " if cond else "  FAIL ") + msg)
        if not cond:
            failures.append(msg)

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path="/usr/bin/google-chrome", headless=True,
                                        args=["--no-sandbox"])
            device = p.devices["iPhone 13"]
            ctx = browser.new_context(**device, locale="ar-SA")
            ctx.route("https://graph.facebook.com/**", fake_graph)
            page = ctx.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)

            print("1) أول تشغيل بلا بيانات")
            page.goto(f"http://127.0.0.1:{PORT}/index.html")
            page.wait_for_load_state("networkidle")
            check(page.is_visible("#view-settings"), "تظهر شاشة الإعدادات أولًا")
            check(not page.is_visible("#view-home"), "الرئيسية مخفية قبل وجود بيانات")
            page.screenshot(path=os.path.join(SHOTS, "01_settings.png"), full_page=True)

            print("2) بيانات تجريبية والرئيسية")
            page.click("#btn-demo")
            page.wait_for_selector("#next-when")
            when = page.inner_text("#next-when")
            check(bool(when.strip()), f"أقرب وقت مقترح يظهر: {when!r}")
            check(page.is_visible("#view-home"), "تنتقل إلى الرئيسية بعد التجربة")
            check(page.locator(".chip").count() >= 1, "تظهر شرائح أفضل الساعات")
            check(page.is_visible("#btn-ics"), "زر التقويم ظاهر")
            overflow = page.evaluate("document.documentElement.scrollWidth - window.innerWidth")
            check(overflow <= 1, f"لا تمرير أفقي على الهاتف (الفرق {overflow}px)")
            page.screenshot(path=os.path.join(SHOTS, "02_home.png"), full_page=True)

            print("3) المنشورات الضعيفة")
            page.click(".tab[data-view='weak']")
            page.wait_for_timeout(300)
            cards = page.locator("#weak-body .card").count()
            check(cards >= 1, f"تظهر بطاقات المنشورات الضعيفة: {cards}")
            check(page.locator("#weak-body li").count() >= 1, "تظهر الأسباب والاقتراحات")
            page.screenshot(path=os.path.join(SHOTS, "03_weak.png"), full_page=True)

            print("4) حساب حقيقي (محاكى)")
            page.click(".tab[data-view='settings']")
            page.fill("#in-user", "17841400000000000")
            page.fill("#in-token", "TEST_TOKEN_NOT_REAL")
            page.click("#btn-save")
            page.wait_for_function("document.getElementById('status').textContent.includes('آخر تحديث')", timeout=20000)
            check(page.is_visible("#view-home"), "بعد الحفظ تعود الرئيسية")
            check(page.inner_text("#status").startswith("آخر تحديث"), "الحالة تظهر وقت آخر تحديث")
            check(page.locator(".chip").count() >= 1, "التوصيات تُحسب من بيانات الحساب")
            page.screenshot(path=os.path.join(SHOTS, "04_live.png"), full_page=True)

            print("5) تصدير التذكيرات")
            with page.expect_download(timeout=10000) as dl:
                page.click("#btn-ics")
            download = dl.value
            check(download.suggested_filename == "post-times.ics", "يُنزَّل ملف post-times.ics")
            path = download.path()
            with open(path, encoding="utf-8") as f:
                ics = f.read()
            check("BEGIN:VCALENDAR" in ics and "BEGIN:VEVENT" in ics, "الملف صالح بصيغة التقويم")

            print("6) الإدخال اليدوي")
            page.click(".tab[data-view='settings']")
            page.fill("#in-manual", "2026-12-01 20:30 | ريل | 320 | 12\n")  # ريل بلا مشاهدات
            page.click("#btn-manual")
            page.wait_for_selector("#manual-errors:not([hidden])", timeout=5000)
            check(page.locator("#manual-errors li").count() == 1, "الخطأ يُذكر برقم السطر")
            lines = []
            for i in range(12):
                day = (datetime.now(timezone.utc) - timedelta(days=3 * i + 1)).strftime("%Y-%m-%d")
                hour = 19 if i % 3 else 9
                kind = "ريل" if i % 2 == 0 else "صورة"
                views = f" | {900 + i * 10}" if kind == "ريل" else ""
                lines.append(f"{day} {hour:02d}:00 | {kind} | {40 + i} | {3 + i % 4}{views}")
            page.fill("#in-manual", "\n".join(lines))
            page.click("#btn-manual")
            page.wait_for_selector("#view-home:not([hidden])", timeout=5000)
            check(page.inner_text("#status") == "إدخال يدوي", "الحالة تُظهر: إدخال يدوي")
            check("المنشورات المحللة: 12" in page.inner_text("#home-body"), "يحلل المنشورات الـ12")
            page.screenshot(path=os.path.join(SHOTS, "05_manual.png"), full_page=True)

            print("7) جدول المنشورات")
            page.click(".tab[data-view='queue']")
            page.set_input_files("#q-file", os.path.join(APP, "icon-192.png"))
            page.fill("#q-text", "منشور اختبار")
            page.fill("#q-when", "2026-12-01T20:30")  # موعد ماضٍ ليصبح مستحقًا بعد الموافقة
            page.click("#btn-q-add")
            page.wait_for_selector("#queue-body .badge", timeout=5000)
            check(page.inner_text("#queue-body .badge") == "بانتظار موافقتك", "المنشور يُضاف بانتظار الموافقة")
            page.click("button:has-text('موافقة على النشر')")
            page.wait_for_selector("#alert-banner:not([hidden])", timeout=5000)
            check(page.inner_text("#queue-body .badge") == "جاهز للنشر", "بعد الموافقة يصبح جاهزًا للنشر")
            check("حان موعد نشر" in page.inner_text("#alert-banner"), "يظهر تنبيه الموعد")
            check(page.locator("button:has-text('شارك الصورة والنص')").count() == 1, "زر المشاركة يظهر للمنشور الجاهز")
            # جسر أندرويد: نحاكيه في المتصفح ونتحقق من وصول الصورة والنص إليه
            page.evaluate("""() => {
              window.__shared = null;
              window.AndroidBridge = {
                shareImage: (d, n, t, x) => { window.__shared = { n, t, x, ok: d.startsWith('data:image/') }; }
              };
            }""")
            page.click("button:has-text('شارك الصورة والنص')")
            page.wait_for_function("window.__shared !== null", timeout=5000)
            shared = page.evaluate("window.__shared")
            check(shared["ok"] and shared["n"] == "icon-192.png" and shared["x"] == "منشور اختبار",
                  "المشاركة داخل التطبيق تمر عبر الجسر بالصورة والنص")
            page.click("button:has-text('تم النشر')")
            check(page.inner_text("#queue-body .badge") == "منشور", "بعد التسجيل تصبح الحالة منشور")
            page.screenshot(path=os.path.join(SHOTS, "06_queue.png"), full_page=True)

            print("8) أخطاء المتصفح")
            real_errors = [e for e in errors if "favicon" not in e.lower() and "404" not in e]
            check(not real_errors, f"لا أخطاء في وحدة التحكم: {real_errors[:3]}")
            browser.close()
    finally:
        server.terminate()

    print("\nالنتيجة:", "نجح كل شيء" if not failures else f"{len(failures)} فشل")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
