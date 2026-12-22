package app.watchtogether;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.io.InputStream;
import java.util.Collections;
import java.util.Scanner;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONObject;

// The app is the watch-together site in a WebView, plus what a browser tab lacks:
// native fullscreen video, the system share sheet, and the back button.
public class MainActivity extends Activity {
    private WebView web;
    private View fullscreen;
    private WebChromeClient.CustomViewCallback exitFullscreen;
    private WebChromeClient chrome; // WebView.getWebChromeClient() needs Android 8+
    private android.webkit.PermissionRequest micAsk; // the room page wants the microphone; waiting for Android's answer
    private String shared;  // video link from another app's "Share", waiting for the page
    private boolean loaded; // the page has finished loading and can take it
    // "any site" mode: a second browser for the film's site; the room page drives its video
    private WebView site;
    private View siteBox;
    private TextView siteTitle;
    private String siteUrl;
    private Button chatToggle, fitToggle;
    private View handle; // drag it to share the screen between the film and the chat
    private float split;  // the film's share of the screen the viewer chose (0: not chosen yet), kept between runs
    private boolean browsing; // picking a video on YouTube etc.: the browser takes the whole screen
    // a video page of the services the picker opens; tapping a video there sends it to the room
    private static final Pattern VIDEO_PAGE = Pattern.compile(
            "https://(?:(?:(?:www|m|music)\\.)?youtube\\.com/(?:watch\\?(?:.*&)?v=|shorts/|live/)[\\w-]{11}"
            + "|youtu\\.be/[\\w-]{11}|rutube\\.ru/video/[0-9a-f]{32}|(?:vkvideo\\.ru|(?:m\\.)?vk\\.com)/video-?\\d+_\\d+).*");
    private View siteBar;
    private boolean fit, fitTried;  // "video only": the site's player fills the top of the screen
    private double aspect = 16 / 9.0; // of the film, so the top part fits it without black bars
    private final String fitKey = java.util.UUID.randomUUID().toString(); // proves the stretch request comes from the app
    private boolean chatSmall; // the room under the site is folded to reactions and the message field
    private JavaScriptReplyProxy target; // the frame with the longest video
    private double targetDur;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true); // keeps the room password and chat name
        s.setMediaPlaybackRequiresUserGesture(false);
        web.addJavascriptInterface(new Bridge(), "Android");
        // The room page knows this phone by a lasting id, so a ban survives clearing the app's data (and friends do too).
        // Given only to our own site, never to frames of other sites; without this WebView feature the page makes up its own id.
        String id = deviceId();
        if (id != null && WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            Uri own = Uri.parse(BuildConfig.SERVER_URL);
            WebViewCompat.addDocumentStartJavaScript(web, "localStorage.dev = '" + id + "';",
                    Collections.singleton(own.getScheme() + "://" + own.getAuthority()));
        }

        String host = Uri.parse(BuildConfig.SERVER_URL).getHost();
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (host.equals(request.getUrl().getHost())) return false; // our server stays in the app
                startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl()));
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                loaded = false; // a page that is still loading would lose the link
                showSite(false); // a new room page starts without the split screen
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                loaded = true;
                deliverShared();
            }
        });
        chrome = new WebChromeClient() {
            // voice chat: only our own room page gets the microphone, never the film sites
            @Override
            public void onPermissionRequest(android.webkit.PermissionRequest req) {
                String audio = android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE;
                if (!host.equals(req.getOrigin().getHost()) || !java.util.Arrays.asList(req.getResources()).contains(audio)) {
                    req.deny();
                } else if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    req.grant(new String[] {audio});
                } else {
                    micAsk = req;
                    requestPermissions(new String[] {android.Manifest.permission.RECORD_AUDIO}, 1);
                }
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                fullscreen = view;
                exitFullscreen = callback;
                ((ViewGroup) getWindow().getDecorView()).addView(view, new FrameLayout.LayoutParams(-1, -1));
                getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            }

            @Override
            public void onHideCustomView() {
                if (fullscreen == null) return;
                ((ViewGroup) getWindow().getDecorView()).removeView(fullscreen);
                fullscreen = null;
                getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                exitFullscreen.onCustomViewHidden();
            }
        };
        web.setWebChromeClient(chrome);
        // Android 15 draws apps under the status/navigation bars and keyboard: pad the page out of them.
        // The film's site and the room share the screen: site above, room (chat, reactions) below.
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(0xFF0F1115);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            getWindow().setStatusBarColor(0);
            getWindow().setNavigationBarColor(0);
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets i = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
                v.setPadding(i.left, i.top, i.right, i.bottom);
                if (siteBox != null && siteBox.getVisibility() == View.VISIBLE) v.post(() -> showSite(true)); // the keyboard took or gave back room
                return WindowInsets.CONSUMED;
            });
        }
        buildSite(root);
        root.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(root);
        if (saved == null) takeShared(getIntent()); // started from another app's "Share"
        if (getIntent().getData() != null) web.loadUrl(getIntent().getDataString()); // opened from an invite link
        else if (saved != null) web.restoreState(saved);
        else web.loadUrl(BuildConfig.SERVER_URL + "/");
    }

    @Override
    protected void onNewIntent(Intent intent) { // invite link tapped while the app is already open
        super.onNewIntent(intent);
        if (intent.getData() != null) web.loadUrl(intent.getDataString());
        takeShared(intent);
        deliverShared();
    }

    // Android gives every app its own code for the phone (nothing to do with the number, SIM or IMEI); it changes
    // only with a factory reset. Only its hash leaves the phone.
    private String deviceId() {
        String code = android.provider.Settings.Secure.getString(getContentResolver(), android.provider.Settings.Secure.ANDROID_ID);
        if (code == null || code.isEmpty()) return null;
        try {
            byte[] h = java.security.MessageDigest.getInstance("SHA-256").digest(("wt-device:" + code).getBytes("UTF-8"));
            StringBuilder hex = new StringBuilder();
            for (byte b : h) hex.append(String.format("%02x", b));
            return hex.toString();
        } catch (java.security.NoSuchAlgorithmException | java.io.UnsupportedEncodingException e) {
            throw new RuntimeException(e); // every Android has both
        }
    }

    // Apps share "Title https://..." or just the link: keep the first link.
    private void takeShared(Intent intent) {
        if (!Intent.ACTION_SEND.equals(intent.getAction())) return;
        Matcher m = Pattern.compile("https?://\\S+").matcher(String.valueOf(intent.getStringExtra(Intent.EXTRA_TEXT)));
        if (m.find()) shared = m.group();
    }

    private void deliverShared() {
        if (shared == null || !loaded) return;
        web.evaluateJavascript("window.shareIn && shareIn(" + JSONObject.quote(shared) + ")", null);
        shared = null;
    }

    private void buildSite(LinearLayout root) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setBackgroundColor(0xFF0F1115);
        LinearLayout bar = new LinearLayout(this);
        bar.setGravity(android.view.Gravity.CENTER_VERTICAL);
        Button back = new Button(this);
        back.setText("◀ Комната");
        back.setOnClickListener(v -> showSite(false));
        siteTitle = new TextView(this);
        siteTitle.setTextColor(0xFFE9ECF1);
        siteTitle.setSingleLine(true);
        siteTitle.setEllipsize(android.text.TextUtils.TruncateAt.END);
        siteTitle.setPadding(24, 0, 24, 0);
        fitToggle = new Button(this);
        fitToggle.setOnClickListener(v -> setFit(!fit));
        chatToggle = new Button(this);
        chatToggle.setOnClickListener(v -> { chatSmall = !chatSmall; showSite(true); });
        bar.addView(back);
        bar.addView(siteTitle, new LinearLayout.LayoutParams(0, -2, 1));
        bar.addView(fitToggle);
        bar.addView(chatToggle);
        siteBar = bar;

        site = new WebView(this);
        WebSettings s = site.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false); // the room starts playback for everyone
        site.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String scheme = request.getUrl().getScheme();
                return !"http".equals(scheme) && !"https".equals(scheme); // no jumps into other apps or stores
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                picked(url); // YouTube changes pages without loading them, so watch the address instead
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                if (picked(url)) return;
                target = null; // frames of the previous page are gone
                targetDur = 0;
                fit = fitTried = false;
                if (siteBox.getVisibility() == View.VISIBLE) showSite(true);
            }
        });
        site.setWebChromeClient(chrome); // fullscreen video works the same as in the room
        box.addView(bar);
        box.addView(site, new LinearLayout.LayoutParams(-1, 0, 1));
        box.setVisibility(View.GONE);
        root.addView(box, new LinearLayout.LayoutParams(-1, 0, 1.4f)); // the site gets ~60% of the height
        siteBox = box;

        TextView grip = new TextView(this);
        grip.setText("━━━");
        grip.setTextColor(0xFF5A6478);
        grip.setGravity(android.view.Gravity.CENTER);
        grip.setBackgroundColor(0xFF0F1115);
        grip.setContentDescription("Потяните вверх или вниз, чтобы изменить размер видео и чата");
        grip.setVisibility(View.GONE);
        split = getPreferences(MODE_PRIVATE).getFloat("split", 0);
        grip.setOnTouchListener((v, e) -> {
            int content = content();
            if (content <= 0) return true;
            int[] at = new int[2];
            siteBox.getLocationOnScreen(at);
            if (e.getActionMasked() == android.view.MotionEvent.ACTION_DOWN) chatSmall = false;
            split = clampBox(Math.round(e.getRawY() - at[1] - v.getHeight() / 2f), content) / (float) content;
            if (e.getActionMasked() == android.view.MotionEvent.ACTION_UP) {
                getPreferences(MODE_PRIVATE).edit().putFloat("split", split).apply();
                v.performClick();
            }
            showSite(true);
            return true;
        });
        handle = grip;
        root.addView(grip, new LinearLayout.LayoutParams(-1, dp(26)));
        // keyboard, rotation: the screen changed size, so lay the two parts out again
        root.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
            if (b - t != ob - ot && siteBox.getVisibility() == View.VISIBLE) v.post(() -> showSite(true));
        });

        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
                || !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return;
        Set<String> anyOrigin = Collections.singleton("*"); // films play in frames of other sites
        WebViewCompat.addWebMessageListener(site, "wtSync", anyOrigin,
                (view, message, origin, isMainFrame, reply) -> fromSite(message.getData(), reply));
        try (InputStream in = getAssets().open("sync.js"); Scanner sc = new Scanner(in, "UTF-8").useDelimiter("\\A")) {
            WebViewCompat.addDocumentStartJavaScript(site, sc.next(), anyOrigin);
        } catch (java.io.IOException e) {
            throw new RuntimeException(e);
        }
    }

    // A report from a frame of the film's site. The site is not trusted: only clean numbers reach the room page.
    private void fromSite(String data, JavaScriptReplyProxy reply) {
        if (data == null || browsing) return; // previews on YouTube's home page are not the room's film
        try {
            JSONObject m = new JSONObject(data);
            double t = m.getDouble("t"), dur = m.optDouble("dur", 0);
            if (!Double.isFinite(t) || !Double.isFinite(dur)) return;
            if (reply != target && target != null && dur <= targetDur) return; // a shorter video: an ad
            target = reply;
            targetDur = dur;
            double w = m.optDouble("w", 0), h = m.optDouble("h", 0);
            if (w > 0 && h > 0 && Double.isFinite(w / h)) aspect = Math.max(0.5, Math.min(3, w / h));
            String ev = m.optString("ev");
            if (ev.equals("play") && !fitTried) { fitTried = true; setFit(true); } // the film started: show just the film
            JSONObject out = new JSONObject()
                    .put("ev", ev.equals("play") || ev.equals("pause") || ev.equals("seeked") ? ev : "status")
                    .put("t", t).put("paused", m.optBoolean("paused", true)).put("dur", dur)
                    .put("ready", m.optBoolean("ready", true)); // false: the film is loading, the room may wait
            web.evaluateJavascript("window.siteIn && siteIn(" + out + ")", null);
        } catch (org.json.JSONException ignored) {
            // not our message
        }
    }

    private void showSite(boolean show) {
        if (siteBox == null) return;
        siteBox.setVisibility(show ? View.VISIBLE : View.GONE);
        if (!show && browsing) { // left the service without picking: stop whatever it plays
            browsing = false;
            site.loadUrl("about:blank");
        }
        chatToggle.setVisibility(browsing ? View.GONE : View.VISIBLE);
        fitToggle.setVisibility(browsing ? View.GONE : View.VISIBLE);
        chatToggle.setText(chatSmall ? "Чат ▴" : "Чат ▾");
        chatToggle.setContentDescription(chatSmall ? "Развернуть чат" : "Свернуть чат");
        fitToggle.setText(fit ? "Сайт" : "⛶ Видео");
        fitToggle.setContentDescription(fit ? "Показать сайт целиком" : "Растянуть видео");
        handle.setVisibility(show && !browsing ? View.VISIBLE : View.GONE);
        // the size the viewer dragged to; else in video only as tall as the film needs (up to 3/4), the room gets the rest
        int content = content();
        int tall = siteBar.getHeight() + (int) Math.round(site.getWidth() / aspect);
        siteBox.setLayoutParams(browsing || chatSmall || content <= 0 ? new LinearLayout.LayoutParams(-1, 0, 1.4f)
                : split > 0 ? new LinearLayout.LayoutParams(-1, clampBox(Math.round(split * content), content))
                : fit && site.getWidth() > 0 ? new LinearLayout.LayoutParams(-1, Math.min(tall, content * 3 / 4))
                : new LinearLayout.LayoutParams(-1, 0, 1.4f));
        // folded: just the reactions row and the message field of the room page (about 120 CSS px)
        int small = dp(120);
        web.setLayoutParams(show && browsing ? new LinearLayout.LayoutParams(-1, 0) // kept running, just out of sight
                : show && chatSmall ? new LinearLayout.LayoutParams(-1, small) : new LinearLayout.LayoutParams(-1, 0, 1));
        web.evaluateJavascript("document.body && document.body.classList.toggle('split', " + show + ")", null);
    }

    // While browsing: a video page was opened. Hand it to the room page and leave the browser.
    private boolean picked(String url) {
        if (!browsing || url == null || !VIDEO_PAGE.matcher(url).matches()) return false;
        web.evaluateJavascript("window.shareIn && shareIn(" + JSONObject.quote(url) + ")", null);
        site.stopLoading();
        siteUrl = null;
        showSite(false); // also blanks the browser, which stops the video YouTube may have started
        return true;
    }

    private void setFit(boolean on) {
        if (target == null) {
            Toast.makeText(this, "Сначала включите видео на сайте", Toast.LENGTH_SHORT).show();
            return;
        }
        fit = on;
        site.evaluateJavascript("window.wtFitKey=" + JSONObject.quote(fitKey), null);
        target.postMessage("{\"fit\":" + on + ",\"key\":" + JSONObject.quote(fitKey) + "}");
        showSite(true);
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    // the screen height the site and the room share (bars and keyboard taken out)
    private int content() {
        View root = (View) siteBox.getParent();
        return root.getHeight() - root.getPaddingTop() - root.getPaddingBottom() - dp(26); // the handle
    }

    // the site keeps its bar and a bit of film; the room keeps its reactions and message field
    private int clampBox(int h, int content) {
        return Math.max(siteBar.getHeight() + dp(80), Math.min(h, content - dp(120)));
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        if (micAsk == null) return;
        if (results.length > 0 && results[0] == android.content.pm.PackageManager.PERMISSION_GRANTED)
            micAsk.grant(new String[] {android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        else micAsk.deny();
        micAsk = null;
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @Override
    public void onBackPressed() {
        if (fullscreen != null) chrome.onHideCustomView();
        else if (siteBox.getVisibility() == View.VISIBLE) {
            if (site.canGoBack()) site.goBack();
            else showSite(false);
        } else if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    // window.Android in the page: navigator.share does not exist in a WebView.
    class Bridge {
        @JavascriptInterface
        public void share(String url) {
            Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url);
            runOnUiThread(() -> startActivity(Intent.createChooser(send, "Пригласить")));
        }

        @JavascriptInterface
        public void openSite(String url) {
            runOnUiThread(() -> {
                if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER))
                    Toast.makeText(MainActivity.this, "Обновите «Android System WebView» в Google Play, иначе сайт не будет синхронизироваться", Toast.LENGTH_LONG).show();
                if (!url.equals(siteUrl)) {
                    siteUrl = url;
                    site.loadUrl(url);
                    siteTitle.setText(Uri.parse(url).getHost());
                }
                showSite(true);
            });
        }

        @JavascriptInterface
        public void browse(String url) { // the picker's YouTube / Rutube / VK tile
            runOnUiThread(() -> {
                browsing = true;
                siteUrl = null;
                site.loadUrl(url);
                siteTitle.setText("Выберите видео");
                showSite(true);
            });
        }

        @JavascriptInterface
        public void closeSite() {
            runOnUiThread(() -> {
                showSite(false);
                if (siteUrl != null) site.loadUrl("about:blank");
                siteUrl = null;
            });
        }

        @JavascriptInterface
        public void siteCmd(String json) { // play / pause / seek from the room
            runOnUiThread(() -> { if (target != null) target.postMessage(json); });
        }
    }
}
