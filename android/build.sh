#!/usr/bin/env bash
# يبني ملف APK للتطبيق بدون Gradle، باستخدام أدوات Android من الحزم الرسمية:
#   JDK 17 (javac)، android.jar من platform 23، aapt، dx، zipalign، apksigner.
#
# الاستخدام:
#   KEYSTORE=/path/to/android.keystore KEY_PASS_FILE=/path/to/password.txt ./build.sh
#
# ملف كلمة المرور يبقى خارج المستودع. المفتاح نفسه لا يُرفع أبدًا.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/build"
JDK_HOME="${JDK_HOME:-/usr/lib/jvm/java-17-openjdk-amd64}"
ANDROID_JAR="${ANDROID_JAR:-/usr/lib/android-sdk/platforms/android-23/android.jar}"
KEYSTORE="${KEYSTORE:?اضبط KEYSTORE على مسار ملف المفاتيح}"
KEY_ALIAS="${KEY_ALIAS:-igadvisor}"
KEY_PASS_FILE="${KEY_PASS_FILE:?اضبط KEY_PASS_FILE على ملف يحتوي كلمة المرور}"
APK_NAME="${APK_NAME:-igadvisor-1.0.0.apk}"

rm -rf "$OUT"
mkdir -p "$OUT/gen" "$OUT/obj" "$OUT/dex"

# 1) توليد R.java والموارد
aapt package -f -m -J "$OUT/gen" -M "$HERE/AndroidManifest.xml" \
    -S "$HERE/res" -I "$ANDROID_JAR" -F "$OUT/resources.apk"

# 2) تجميع الكود بمستوى Java 8 (الكود لا يستخدم ميزات أحدث)
find "$HERE/src" "$OUT/gen" -name '*.java' > "$OUT/sources.txt"
"$JDK_HOME/bin/javac" -encoding UTF-8 -source 8 -target 8 \
    -bootclasspath "$ANDROID_JAR" -classpath "$ANDROID_JAR" \
    -d "$OUT/obj" @"$OUT/sources.txt"

# 3) تحويل الفئات إلى dex (dx من حزمة dalvik-exchange)
DX="${DX:-/usr/bin/dalvik-exchange}"
"$DX" --dex --output="$OUT/dex/classes.dex" "$OUT/obj"

# 4) إضافة classes.dex إلى حزمة الموارد
cp "$OUT/resources.apk" "$OUT/app-unsigned.apk"
(cd "$OUT/dex" && aapt add "$OUT/app-unsigned.apk" classes.dex >/dev/null)

# 5) محاذاة ثم توقيع
zipalign -f -p 4 "$OUT/app-unsigned.apk" "$OUT/app-aligned.apk"
export KS_PASS="$(cat "$KEY_PASS_FILE")"
apksigner sign --ks "$KEYSTORE" --ks-key-alias "$KEY_ALIAS" \
    --ks-pass env:KS_PASS --key-pass env:KS_PASS \
    --out "$OUT/$APK_NAME" "$OUT/app-aligned.apk"
apksigner verify --verbose "$OUT/$APK_NAME"

echo "APK جاهز: $OUT/$APK_NAME"
