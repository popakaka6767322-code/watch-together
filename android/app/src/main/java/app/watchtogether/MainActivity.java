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
import android.widget.FrameLayout;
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
    private String shared;  // video link from another app's "Share", waiting for the page
    private boolean loaded; // the page has finished loading and can take it

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true); // keeps the room password and chat name
        s.setMediaPlaybackRequiresUserGesture(false);
        web.addJavascriptInterface(new Bridge(), "Android");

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
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                loaded = true;
                deliverShared();
            }
        });
        chrome = new WebChromeClient() {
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
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFF0F1115);
        root.addView(web);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            getWindow().setStatusBarColor(0);
            getWindow().setNavigationBarColor(0);
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets i = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
                v.setPadding(i.left, i.top, i.right, i.bottom);
                return WindowInsets.CONSUMED;
            });
        }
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

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @Override
    public void onBackPressed() {
        if (fullscreen != null) chrome.onHideCustomView();
        else if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    // window.Android in the page: navigator.share does not exist in a WebView.
    class Bridge {
        @JavascriptInterface
        public void share(String url) {
            Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url);
            runOnUiThread(() -> startActivity(Intent.createChooser(send, "Пригласить")));
        }
    }
}
