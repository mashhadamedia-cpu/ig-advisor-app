package com.mashhadamedia.igadvisor;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;

/**
 * يعرض تطبيق "مستشار النشر" داخل WebView، ويفتح الروابط الخارجية في المتصفح.
 * مشاركة الصور تمر عبر AndroidBridge فتفتح نافذة المشاركة في أندرويد (Instagram وغيره).
 */
public class MainActivity extends Activity {

    private static final String APP_URL = "https://mashhadamedia-cpu.github.io/ig-advisor-app/";
    private static final String APP_HOST = "mashhadamedia-cpu.github.io";
    private static final int REQ_PICK_IMAGE = 1001;

    private WebView web;
    private ValueCallback<Uri[]> pendingFileCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        web = new WebView(this);
        setContentView(web);

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);   // localStorage: الإعدادات والبيانات المحلية
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);

        web.addJavascriptInterface(new ShareBridge(), "AndroidBridge");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                Uri uri = Uri.parse(url);
                if (APP_HOST.equals(uri.getHost())) {
                    return false;
                }
                // أي رابط خارج التطبيق يُفتح في المتصفح
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
                return true;
            }
        });

        // يتيح زر اختيار الصورة في نموذج الجدول (input type=file)
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (pendingFileCallback != null) {
                    pendingFileCallback.onReceiveValue(null);
                }
                pendingFileCallback = callback;
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("image/*");
                try {
                    startActivityForResult(pick, REQ_PICK_IMAGE);
                } catch (Exception e) {
                    pendingFileCallback.onReceiveValue(null);
                    pendingFileCallback = null;
                    return false;
                }
                return true;
            }
        });

        web.loadUrl(APP_URL);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_PICK_IMAGE && pendingFileCallback != null) {
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
            pendingFileCallback.onReceiveValue(result);
            pendingFileCallback = null;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onPause() {
        web.onPause();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
    }

    private void copyToClipboard(String text) {
        if (text == null || text.length() == 0) {
            return;
        }
        ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null) {
            cm.setPrimaryClip(ClipData.newPlainText("منشور", text));
        }
    }

    private static String safeName(String name) {
        String clean = (name == null || name.length() == 0) ? "post.jpg" : name;
        clean = clean.replaceAll("[^A-Za-z0-9._-]", "_");
        if (clean.startsWith(".") || clean.length() == 0) {
            clean = "post_" + clean;
        }
        return clean;
    }

    /** يُستدعى من app.js: window.AndroidBridge.shareImage(dataUrl, name, mime, text) */
    public class ShareBridge {

        @JavascriptInterface
        public void shareImage(String dataUrl, String fileName, String mimeType, final String text) {
            try {
                int comma = dataUrl.indexOf(',');
                byte[] bytes = Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT);

                File dir = new File(getCacheDir(), "shared");
                if (!dir.isDirectory() && !dir.mkdirs()) {
                    throw new IllegalStateException("cannot create share dir");
                }
                File[] old = dir.listFiles();
                if (old != null) {
                    for (File f : old) {
                        f.delete();
                    }
                }
                File out = new File(dir, safeName(fileName));
                FileOutputStream fos = new FileOutputStream(out);
                try {
                    fos.write(bytes);
                } finally {
                    fos.close();
                }

                Uri uri = new Uri.Builder()
                        .scheme("content")
                        .authority(ShareProvider.AUTHORITY)
                        .appendPath(out.getName())
                        .build();

                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType((mimeType == null || mimeType.length() == 0) ? "image/jpeg" : mimeType);
                send.putExtra(Intent.EXTRA_STREAM, uri);
                send.putExtra(Intent.EXTRA_TEXT, text);
                send.setClipData(ClipData.newRawUri("صورة المنشور", uri));
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

                final Intent chooser = Intent.createChooser(send, "شارك المنشور");
                chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        copyToClipboard(text);
                        try {
                            startActivity(chooser);
                        } catch (Exception e) {
                            Toast.makeText(MainActivity.this,
                                    "لا يوجد تطبيق لمشاركة الصورة", Toast.LENGTH_LONG).show();
                        }
                    }
                });
            } catch (Exception e) {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        Toast.makeText(MainActivity.this,
                                "تعذر تجهيز الصورة للمشاركة", Toast.LENGTH_LONG).show();
                    }
                });
            }
        }
    }
}
