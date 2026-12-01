package tw.local.aitrio;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 外殼：一個全螢幕 WebView 載入 assets/index.html。
 * 所有對 AI 的連線都由 Java 代發（Native.http），避開瀏覽器跨網域限制，
 * 設定與歷史紀錄存在 SharedPreferences。
 */
public class MainActivity extends Activity {

    private WebView web;
    private SharedPreferences prefs;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private String pendingShare = null;
    private String pendingAction = null;
    private String pendingExport = null;
    private static final int REQ_EXPORT = 21, REQ_IMPORT = 22, REQ_FILES = 23;
    static final String EXTRA_ACTION = "tw.local.aitrio.ACTION";
    private boolean pageReady = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences("aitrio", MODE_PRIVATE);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#1E2A47"));
        web = new WebView(this);
        root.addView(web, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);

        // 一律畫到系統列底下，再用 insets 自己留白（Android 15 預設就是這樣）
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
        } else {
            root.setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime());
                v.setPadding(i.left, i.top, i.right, i.bottom);
                return WindowInsets.CONSUMED;
            } else {
                v.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
                return insets.consumeSystemWindowInsets();
            }
        });

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setTextZoom(100);
        web.addJavascriptInterface(new Bridge(), "Native");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                String u = req.getUrl().toString();
                if (u.startsWith("http://") || u.startsWith("https://")) {
                    openExternal(u);
                    return true;
                }
                return false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                flushShare();
            }
        });
        handleIntent(getIntent());
        web.loadUrl("file:///android_asset/index.html");
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleIntent(intent);
        flushShare();
    }

    /** 其他 App「分享」文字過來；或從快速設定磚／桌面捷徑開啟 */
    private void handleIntent(Intent intent) {
        if (intent == null) return;
        if (Intent.ACTION_SEND.equals(intent.getAction())) {
            String t = intent.getStringExtra(Intent.EXTRA_TEXT);
            if (t != null && !t.isEmpty()) pendingShare = t;
        }
        String a = intent.getStringExtra(EXTRA_ACTION);
        if (a != null && !a.isEmpty()) {
            pendingAction = a;
            intent.removeExtra(EXTRA_ACTION);
        }
    }

    private void flushShare() {
        if (!pageReady) return;
        if (pendingShare != null) {
            final String t = pendingShare;
            pendingShare = null;
            web.evaluateJavascript("window.onSharedText && window.onSharedText(" + JSONObject.quote(t) + ")", null);
        }
        if (pendingAction != null) {
            final String a = pendingAction;
            pendingAction = null;
            web.evaluateJavascript("window.onLaunchAction && window.onLaunchAction(" + JSONObject.quote(a) + ")", null);
        }
    }

    // ---------- 備份檔（用系統的「存檔／選檔」畫面，不需要儲存權限） ----------
    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req == REQ_EXPORT) {
            final String text = pendingExport;
            pendingExport = null;
            if (res != RESULT_OK || data == null || data.getData() == null || text == null) return;
            final Uri u = data.getData();
            pool.execute(() -> {
                boolean ok = false;
                try (OutputStream os = getContentResolver().openOutputStream(u, "wt")) {
                    os.write(text.getBytes(StandardCharsets.UTF_8));
                    ok = true;
                } catch (Exception ignored) {
                }
                final boolean fok = ok;
                runOnUiThread(() -> Toast.makeText(this, fok ? "備份已儲存" : "儲存失敗，請換個位置再試", Toast.LENGTH_LONG).show());
            });
        } else if (req == REQ_FILES) {
            if (res != RESULT_OK || data == null) return;
            final java.util.ArrayList<Uri> uris = new java.util.ArrayList<>();
            if (data.getClipData() != null) {
                for (int i = 0; i < data.getClipData().getItemCount(); i++) uris.add(data.getClipData().getItemAt(i).getUri());
            } else if (data.getData() != null) uris.add(data.getData());
            pool.execute(() -> {
                org.json.JSONArray arr = new org.json.JSONArray();
                for (Uri u : uris) {
                    if (arr.length() >= 5) break;
                    JSONObject o = new JSONObject();
                    try {
                        String name = "檔案";
                        try (android.database.Cursor c = getContentResolver().query(u, new String[]{android.provider.OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                            if (c != null && c.moveToFirst() && c.getString(0) != null) name = c.getString(0);
                        } catch (Exception ignored) {
                        }
                        o.put("name", name);
                        try (InputStream in = getContentResolver().openInputStream(u)) {
                            ByteArrayOutputStream bo = new ByteArrayOutputStream();
                            byte[] buf = new byte[16384];
                            int n;
                            while ((n = in.read(buf)) > 0) {
                                bo.write(buf, 0, n);
                                if (bo.size() > 8 * 1024 * 1024) throw new Exception("檔案太大（超過 8MB）");
                            }
                            o.put("b64", android.util.Base64.encodeToString(bo.toByteArray(), android.util.Base64.NO_WRAP));
                        }
                    } catch (Exception e) {
                        try { o.put("err", e.getMessage() == null ? "讀不到這個檔案" : e.getMessage()); } catch (Exception ignored) { }
                    }
                    arr.put(o);
                }
                final String js = "window.onFilesPicked && window.onFilesPicked(" + arr + ")";
                web.post(() -> web.evaluateJavascript(js, null));
            });
        } else if (req == REQ_IMPORT) {
            if (res != RESULT_OK || data == null || data.getData() == null) return;
            final Uri u = data.getData();
            pool.execute(() -> {
                String text;
                try (InputStream in = getContentResolver().openInputStream(u)) {
                    text = readAll(in);
                } catch (Exception e) {
                    text = "";
                }
                final String js = "window.onBackupFile && window.onBackupFile(" + JSONObject.quote(text) + ")";
                web.post(() -> web.evaluateJavascript(js, null));
            });
        }
    }

    private Intent actionIntent(String action) {
        Intent i = new Intent(this, MainActivity.class);
        i.setAction(Intent.ACTION_VIEW);
        i.putExtra(EXTRA_ACTION, action);
        return i;
    }

    /** 桌面長按 App 圖示出現的捷徑：新問題、接續進度、前 3 個快捷技能 */
    private void updateShortcuts(String json) {
        if (Build.VERSION.SDK_INT < 25) return;
        try {
            android.content.pm.ShortcutManager sm = getSystemService(android.content.pm.ShortcutManager.class);
            if (sm == null) return;
            java.util.List<android.content.pm.ShortcutInfo> list = new java.util.ArrayList<>();
            android.graphics.drawable.Icon icon = android.graphics.drawable.Icon.createWithResource(this, R.mipmap.ic_launcher);
            list.add(new android.content.pm.ShortcutInfo.Builder(this, "new").setShortLabel("新問題")
                    .setIcon(icon).setIntent(actionIntent("new")).setRank(0).build());
            list.add(new android.content.pm.ShortcutInfo.Builder(this, "resume").setShortLabel("接續進度")
                    .setIcon(icon).setIntent(actionIntent("resume")).setRank(1).build());
            org.json.JSONArray arr = new org.json.JSONArray(json == null || json.isEmpty() ? "[]" : json);
            int max = Math.max(2, sm.getMaxShortcutCountPerActivity());
            for (int k = 0; k < arr.length() && list.size() < max; k++) {
                JSONObject o = arr.getJSONObject(k);
                String label = o.optString("label", "技能");
                list.add(new android.content.pm.ShortcutInfo.Builder(this, "skill_" + o.optString("id"))
                        .setShortLabel(label.length() > 12 ? label.substring(0, 12) : label)
                        .setLongLabel(label.length() > 25 ? label.substring(0, 25) : label)
                        .setIcon(icon).setIntent(actionIntent("skill:" + o.optString("id"))).setRank(list.size()).build());
            }
            sm.setDynamicShortcuts(list);
        } catch (Exception ignored) {
        }
    }

    private void openExternal(String u) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(u)));
        } catch (Exception e) {
            Toast.makeText(this, "無法開啟連結", Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        web.evaluateJavascript("window.onAndroidBack ? window.onAndroidBack() : false", r -> {
            if (!"true".equals(r)) finish();
        });
    }

    @Override
    protected void onDestroy() {
        pool.shutdownNow();
        if (web != null) web.destroy();
        super.onDestroy();
    }

    private void setClip(String t) {
        final java.util.concurrent.CountDownLatch latch = new java.util.concurrent.CountDownLatch(1);
        runOnUiThread(() -> {
            try {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                cm.setPrimaryClip(ClipData.newPlainText("AI", t));
            } catch (Exception ignored) {
            }
            latch.countDown();
        });
        try {
            latch.await(2, java.util.concurrent.TimeUnit.SECONDS);
        } catch (InterruptedException ignored) {
        }
    }

    /** 從別的 App 切回來、真正拿到焦點時，通知網頁檢查剪貼簿 */
    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && pageReady && web != null) {
            web.evaluateJavascript("window.onAppFocus && window.onAppFocus()", null);
        }
    }

    private void deliver(String id, int code, String body) {
        final String js = "window.__httpDone(" + JSONObject.quote(id) + "," + code + "," + JSONObject.quote(body) + ")";
        web.post(() -> web.evaluateJavascript(js, null));
    }

    private static String readAll(InputStream in) throws Exception {
        if (in == null) return "";
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
        in.close();
        return bo.toString("UTF-8");
    }

    class Bridge {
        /** 非同步 HTTP；完成後呼叫 window.__httpDone(id, status, body)。status 0 = 連線失敗 */
        @JavascriptInterface
        public void http(final String id, final String method, final String url,
                         final String headersJson, final String body, final int timeoutSec) {
            pool.execute(() -> {
                HttpURLConnection c = null;
                try {
                    c = (HttpURLConnection) new URL(url).openConnection();
                    c.setRequestMethod(method);
                    c.setConnectTimeout(20000);
                    c.setReadTimeout(Math.max(10, timeoutSec) * 1000);
                    if (headersJson != null && !headersJson.isEmpty()) {
                        JSONObject h = new JSONObject(headersJson);
                        Iterator<String> it = h.keys();
                        while (it.hasNext()) {
                            String k = it.next();
                            c.setRequestProperty(k, h.getString(k));
                        }
                    }
                    if (body != null && !body.isEmpty() && !"GET".equals(method)) {
                        c.setDoOutput(true);
                        byte[] b = body.getBytes(StandardCharsets.UTF_8);
                        c.setFixedLengthStreamingMode(b.length);
                        OutputStream os = c.getOutputStream();
                        os.write(b);
                        os.close();
                    }
                    int code = c.getResponseCode();
                    String resp = readAll(code >= 400 ? c.getErrorStream() : c.getInputStream());
                    deliver(id, code, resp);
                } catch (java.net.SocketTimeoutException e) {
                    deliver(id, 0, "逾時：AI 太久沒回應");
                } catch (Exception e) {
                    deliver(id, 0, "連線失敗：" + e.getClass().getSimpleName() + " " + (e.getMessage() == null ? "" : e.getMessage()));
                } finally {
                    if (c != null) c.disconnect();
                }
            });
        }

        @JavascriptInterface
        public String getPref(String k) {
            return prefs.getString(k, "");
        }

        @JavascriptInterface
        public void setPref(String k, String v) {
            prefs.edit().putString(k, v).apply();
        }

        @JavascriptInterface
        public void copy(String t) {
            setClip(t);
            if (Build.VERSION.SDK_INT < 33) toast("已複製");
        }

        @JavascriptInterface
        public void toast(String t) {
            runOnUiThread(() -> Toast.makeText(MainActivity.this, t, Toast.LENGTH_SHORT).show());
        }

        @JavascriptInterface
        public void share(String t) {
            runOnUiThread(() -> {
                Intent i = new Intent(Intent.ACTION_SEND);
                i.setType("text/plain");
                i.putExtra(Intent.EXTRA_TEXT, t);
                startActivity(Intent.createChooser(i, "分享答案"));
            });
        }

        @JavascriptInterface
        public void openUrl(String u) {
            runOnUiThread(() -> openExternal(u));
        }

        /**
         * 把提示詞送到指定 App：
         * 先複製到剪貼簿（保底），再試「分享」直接帶進輸入框；
         * App 不吃分享就直接打開它（使用者長按貼上）；沒裝就開網頁版。
         * 回傳 shared / opened / web / fail
         */
        @JavascriptInterface
        public String sendToApp(String pkg, String text, String webUrl) {
            setClip(text);
            PackageManager pm = getPackageManager();
            try {
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType("text/plain");
                send.putExtra(Intent.EXTRA_TEXT, text);
                send.setPackage(pkg);
                send.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                if (send.resolveActivity(pm) != null) {
                    startActivity(send);
                    return "shared";
                }
            } catch (Exception ignored) {
            }
            try {
                Intent launch = pm.getLaunchIntentForPackage(pkg);
                if (launch != null) {
                    launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(launch);
                    return "opened";
                }
            } catch (Exception ignored) {
            }
            if (webUrl != null && !webUrl.isEmpty()) {
                runOnUiThread(() -> openExternal(webUrl));
                return "web";
            }
            return "fail";
        }

        @JavascriptInterface
        public boolean isInstalled(String pkg) {
            try {
                getPackageManager().getPackageInfo(pkg, 0);
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        /** 讀剪貼簿（App 在前景時才讀得到） */
        @JavascriptInterface
        public String readClipboard() {
            try {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm == null || !cm.hasPrimaryClip()) return "";
                ClipData cd = cm.getPrimaryClip();
                if (cd == null || cd.getItemCount() == 0) return "";
                CharSequence t = cd.getItemAt(0).coerceToText(MainActivity.this);
                return t == null ? "" : t.toString();
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public void exportFile(String name, String text) {
            runOnUiThread(() -> {
                try {
                    pendingExport = text;
                    Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    i.setType("application/json");
                    i.putExtra(Intent.EXTRA_TITLE, name);
                    startActivityForResult(i, REQ_EXPORT);
                } catch (Exception e) {
                    pendingExport = null;
                    Toast.makeText(MainActivity.this, "打不開存檔畫面，改用「複製備份」", Toast.LENGTH_LONG).show();
                }
            });
        }

        /** 匯入檔案給 AI 參考（系統選檔畫面，不需要權限） */
        @JavascriptInterface
        public void pickFiles() {
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    i.setType("*/*");
                    i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    startActivityForResult(i, REQ_FILES);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "打不開選檔畫面", Toast.LENGTH_SHORT).show();
                }
            });
        }

        @JavascriptInterface
        public void importFile() {
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    i.setType("*/*");
                    startActivityForResult(i, REQ_IMPORT);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "打不開選檔畫面，改用「貼上備份」", Toast.LENGTH_LONG).show();
                }
            });
        }

        @JavascriptInterface
        public void setShortcuts(String json) {
            pool.execute(() -> updateShortcuts(json));
        }

        @JavascriptInterface
        public String version() {
            try {
                PackageInfo p = getPackageManager().getPackageInfo(getPackageName(), 0);
                return p.versionName;
            } catch (Exception e) {
                return "";
            }
        }
    }
}
