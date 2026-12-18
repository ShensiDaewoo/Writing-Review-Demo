package app.reviewwriting.demo;

import android.app.Activity;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Set;

public final class MainActivity extends Activity {
    private static final String ASSET_ROOT = "file:///android_asset/";
    private static final Set<String> ASSETS = new HashSet<>(Arrays.asList(
            "index.html", "style.css", "review.js", "app.js", "manifest.webmanifest", "icon.png"));

    private WebView webView;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        webView = new WebView(this);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(false);
        // file:///android_asset/ stays readable even when general file access is off.
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setSaveFormData(false);
        webView.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !isAllowed(request.getUrl());
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (isAllowed(request.getUrl())) {
                    return null;
                }
                return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", new HashMap<String, String>(), null);
            }
        });
        setContentView(webView);
        webView.loadUrl(ASSET_ROOT + "index.html");
    }

    private static boolean isAllowed(Uri uri) {
        String url = uri.toString();
        if (!url.startsWith(ASSET_ROOT)) {
            return false;
        }
        String name = uri.getPath() == null ? "" : uri.getPath().replaceFirst("^/android_asset/", "");
        return ASSETS.contains(name);
    }

    @Override
    public void onBackPressed() {
        // The writing lives only in memory, so Back keeps the app alive instead of discarding it.
        moveTaskToBack(true);
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}