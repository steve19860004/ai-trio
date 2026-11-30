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
    private final org.json.JSONArray pendingImgs = new org.json.JSONArray();
    private String cameraName = null;
    private static final int REQ_PICK = 11, REQ_CAM = 12;
    private static final int MAX_SIDE = 1600, THUMB = 220;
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
        String act = intent.getAction();
        if (Intent.ACTION_SEND.equals(act) || Intent.ACTION_SEND_MULTIPLE.equals(act)) {
            java.util.ArrayList<Uri> uris = new java.util.ArrayList<>();
            String type = intent.getType();
            if (type != null && type.startsWith("image/")) {
                try {
                    if (Intent.ACTION_SEND_MULTIPLE.equals(act)) {
                        java.util.ArrayList<Uri> l = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                        if (l != null) uris.addAll(l);
                    } else {
                        Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                        if (u != null) uris.add(u);
                    }
                } catch (Exception ignored) {
                }
            }
            String t = intent.getStringExtra(Intent.EXTRA_TEXT);
            if (uris.isEmpty() && t != null && !t.isEmpty()) pendingShare = t;
            if (!uris.isEmpty()) {
                final String caption = t;
                pool.execute(() -> {
                    org.json.JSONArray arr = importUris(uris, 4);
                    deliverImages(arr, "share", caption);
                });
            }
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
        synchronized (pendingImgs) {
            while (pendingImgs.length() > 0) {
                Object o = pendingImgs.remove(0);
                web.evaluateJavascript("window.onImagesPicked && window.onImagesPicked(" + o.toString() + ")", null);
            }
        }
        if (pendingAction != null) {
            final String a = pendingAction;
            pendingAction = null;
            web.evaluateJavascript("window.onLaunchAction && window.onLaunchAction(" + JSONObject.quote(a) + ")", null);
        }
    }

    // ---------- 圖片 ----------
    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req == REQ_PICK) {
            if (res != RESULT_OK || data == null) return;
            final java.util.ArrayList<Uri> uris = new java.util.ArrayList<>();
            if (data.getClipData() != null) {
                for (int i = 0; i < data.getClipData().getItemCount(); i++) uris.add(data.getClipData().getItemAt(i).getUri());
            } else if (data.getData() != null) uris.add(data.getData());
            pool.execute(() -> deliverImages(importUris(uris, 4), "pick", null));
        } else if (req == REQ_CAM) {
            final String name = cameraName;
            cameraName = null;
            if (res != RESULT_OK || name == null) {
                if (name != null) new java.io.File(ImgProvider.dir(this), name).delete();
                return;
            }
            pool.execute(() -> {
                org.json.JSONArray arr = new org.json.JSONArray();
                java.io.File raw = new java.io.File(ImgProvider.dir(this), name);
                JSONObject o = importUri(Uri.fromFile(raw));
                raw.delete();
                if (o != null) arr.put(o);
                deliverImages(arr, "camera", null);
            });
        }
    }

    private org.json.JSONArray importUris(java.util.List<Uri> uris, int max) {
        org.json.JSONArray arr = new org.json.JSONArray();
        for (Uri u : uris) {
            if (arr.length() >= max) break;
            JSONObject o = importUri(u);
            if (o != null) arr.put(o);
        }
        return arr;
    }

    private InputStream open(Uri u) throws Exception {
        if ("file".equals(u.getScheme())) return new java.io.FileInputStream(u.getPath());
        return getContentResolver().openInputStream(u);
    }

    /** 讀入圖片：轉正（EXIF）、縮到長邊 1600、存成 JPEG；回傳 {id, thumb} */
    private JSONObject importUri(Uri u) {
        try {
            android.graphics.BitmapFactory.Options b = new android.graphics.BitmapFactory.Options();
            b.inJustDecodeBounds = true;
            try (InputStream in = open(u)) { android.graphics.BitmapFactory.decodeStream(in, null, b); }
            if (b.outWidth <= 0 || b.outHeight <= 0) return null;
            int sample = 1;
            while (Math.max(b.outWidth, b.outHeight) / (sample * 2) >= MAX_SIDE) sample *= 2;
            android.graphics.BitmapFactory.Options o = new android.graphics.BitmapFactory.Options();
            o.inSampleSize = sample;
            android.graphics.Bitmap bm;
            try (InputStream in = open(u)) { bm = android.graphics.BitmapFactory.decodeStream(in, null, o); }
            if (bm == null) return null;
            int rot = 0;
            try (InputStream in = open(u)) {
                int ori = new android.media.ExifInterface(in).getAttributeInt(
                        android.media.ExifInterface.TAG_ORIENTATION, android.media.ExifInterface.ORIENTATION_NORMAL);
                rot = ori == android.media.ExifInterface.ORIENTATION_ROTATE_90 ? 90
                        : ori == android.media.ExifInterface.ORIENTATION_ROTATE_180 ? 180
                        : ori == android.media.ExifInterface.ORIENTATION_ROTATE_270 ? 270 : 0;
            } catch (Exception ignored) {
            }
            float sc = Math.min(1f, (float) MAX_SIDE / Math.max(bm.getWidth(), bm.getHeight()));
            android.graphics.Matrix mx = new android.graphics.Matrix();
            if (sc < 1f) mx.postScale(sc, sc);
            if (rot != 0) mx.postRotate(rot);
            if (sc < 1f || rot != 0) {
                android.graphics.Bitmap n = android.graphics.Bitmap.createBitmap(bm, 0, 0, bm.getWidth(), bm.getHeight(), mx, true);
                if (n != bm) bm.recycle();
                bm = n;
            }
            String id = "i" + System.currentTimeMillis() + (int) (Math.random() * 1000);
            java.io.File f = new java.io.File(ImgProvider.dir(this), id + ".jpg");
            try (java.io.FileOutputStream fo = new java.io.FileOutputStream(f)) {
                bm.compress(android.graphics.Bitmap.CompressFormat.JPEG, 85, fo);
            }
            float ts = (float) THUMB / Math.max(bm.getWidth(), bm.getHeight());
            android.graphics.Bitmap th = android.graphics.Bitmap.createScaledBitmap(bm,
                    Math.max(1, Math.round(bm.getWidth() * ts)), Math.max(1, Math.round(bm.getHeight() * ts)), true);
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            th.compress(android.graphics.Bitmap.CompressFormat.JPEG, 70, bo);
            if (th != bm) th.recycle();
            bm.recycle();
            JSONObject r = new JSONObject();
            r.put("id", id);
            r.put("thumb", "data:image/jpeg;base64," + android.util.Base64.encodeToString(bo.toByteArray(), android.util.Base64.NO_WRAP));
            return r;
        } catch (Throwable e) {
            return null;
        }
    }

    private void deliverImages(org.json.JSONArray arr, String from, String caption) {
        try {
            JSONObject o = new JSONObject();
            o.put("images", arr);
            o.put("from", from);
            if (caption != null) o.put("text", caption);
            synchronized (pendingImgs) { pendingImgs.put(o); }
        } catch (Exception ignored) {
        }
        runOnUiThread(this::flushShare);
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

        /** 從相簿選圖（Android 13+ 用系統相片挑選器，不需要權限） */
        @JavascriptInterface
        public void pickImages(int max) {
            runOnUiThread(() -> {
                int m = Math.max(1, Math.min(4, max));
                if (Build.VERSION.SDK_INT >= 33) {
                    try {
                        Intent i = new Intent(android.provider.MediaStore.ACTION_PICK_IMAGES);
                        i.setType("image/*");
                        if (m > 1) i.putExtra(android.provider.MediaStore.EXTRA_PICK_IMAGES_MAX, m);
                        startActivityForResult(i, REQ_PICK);
                        return;
                    } catch (Exception ignored) {
                    }
                }
                try {
                    Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                    i.setType("image/*");
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, m > 1);
                    startActivityForResult(Intent.createChooser(i, "選擇圖片"), REQ_PICK);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "找不到相簿 App", Toast.LENGTH_SHORT).show();
                }
            });
        }

        /** 用相機 App 拍照（照片直接寫進本 App，不需要相機權限） */
        @JavascriptInterface
        public void takePhoto() {
            runOnUiThread(() -> {
                try {
                    cameraName = "cam" + System.currentTimeMillis() + ".jpg";
                    Uri out = ImgProvider.uriFor(cameraName);
                    Intent i = new Intent(android.provider.MediaStore.ACTION_IMAGE_CAPTURE);
                    i.putExtra(android.provider.MediaStore.EXTRA_OUTPUT, out);
                    i.setClipData(ClipData.newRawUri("", out));
                    i.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    startActivityForResult(i, REQ_CAM);
                } catch (Exception e) {
                    cameraName = null;
                    Toast.makeText(MainActivity.this, "找不到相機 App", Toast.LENGTH_SHORT).show();
                }
            });
        }

        /** 給 API 用：圖片的 base64（不含 data: 開頭），找不到回傳空字串 */
        @JavascriptInterface
        public String imageBase64(String id) {
            try {
                if (id == null || !id.matches("[A-Za-z0-9_-]{1,60}")) return "";
                java.io.File f = new java.io.File(ImgProvider.dir(MainActivity.this), id + ".jpg");
                if (!f.exists()) return "";
                try (InputStream in = new java.io.FileInputStream(f)) {
                    ByteArrayOutputStream bo = new ByteArrayOutputStream();
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
                    return android.util.Base64.encodeToString(bo.toByteArray(), android.util.Base64.NO_WRAP);
                }
            } catch (Exception e) {
                return "";
            }
        }

        /** 刪掉沒被任何紀錄用到的圖片 */
        @JavascriptInterface
        public void cleanImages(String keepJson) {
            pool.execute(() -> {
                try {
                    org.json.JSONArray k = new org.json.JSONArray(keepJson);
                    java.util.HashSet<String> keep = new java.util.HashSet<>();
                    for (int i = 0; i < k.length(); i++) keep.add(k.getString(i) + ".jpg");
                    java.io.File[] fs = ImgProvider.dir(MainActivity.this).listFiles();
                    if (fs == null) return;
                    long old = System.currentTimeMillis() - 10 * 60 * 1000L;
                    for (java.io.File f : fs) if (!keep.contains(f.getName()) && f.lastModified() < old) f.delete();
                } catch (Exception ignored) {
                }
            });
        }

        /**
         * 帶圖片送到指定 App：提示詞先複製到剪貼簿（有些 App 收圖片時會忽略文字），
         * 再用「分享」把圖片＋文字一起送過去。回傳 shared / fail
         */
        @JavascriptInterface
        public String sendToAppImages(String pkg, String text, String idsJson) {
            setClip(text);
            try {
                org.json.JSONArray ids = new org.json.JSONArray(idsJson);
                java.util.ArrayList<Uri> uris = new java.util.ArrayList<>();
                for (int i = 0; i < ids.length(); i++) {
                    String id = ids.getString(i);
                    if (new java.io.File(ImgProvider.dir(MainActivity.this), id + ".jpg").exists()) uris.add(ImgProvider.uriFor(id + ".jpg"));
                }
                if (uris.isEmpty()) return "noimg";
                Intent send;
                if (uris.size() == 1) {
                    send = new Intent(Intent.ACTION_SEND);
                    send.putExtra(Intent.EXTRA_STREAM, uris.get(0));
                } else {
                    send = new Intent(Intent.ACTION_SEND_MULTIPLE);
                    send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
                }
                send.setType("image/jpeg");
                send.putExtra(Intent.EXTRA_TEXT, text);
                ClipData cd = ClipData.newRawUri("", uris.get(0));
                for (int i = 1; i < uris.size(); i++) cd.addItem(new ClipData.Item(uris.get(i)));
                send.setClipData(cd);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                if (pkg != null && !pkg.isEmpty()) {
                    send.setPackage(pkg);
                    if (send.resolveActivity(getPackageManager()) == null) return "fail";
                    startActivity(send);
                } else {
                    final Intent ch = Intent.createChooser(send, "送出圖片");
                    ch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(ch);
                }
                return "shared";
            } catch (Exception e) {
                return "fail";
            }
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
