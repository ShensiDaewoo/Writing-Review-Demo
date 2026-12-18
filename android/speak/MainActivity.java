package app.reviewwriting.speak;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.io.IOException;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;

public final class MainActivity extends Activity {
    // A virtual https origin gives the page a secure context for the microphone and a normal origin for the API.
    private static final String APP_ORIGIN = "https://appassets.androidplatform.net";
    private static final String APP_ROOT = APP_ORIGIN + "/";
    private static final String API_ROOT = "https://api.openai.com/";
    private static final int MIC_REQUEST = 8;
    private static final Map<String, String> ASSETS = new HashMap<>();
    static {
        ASSETS.put("index.html", "text/html");
        ASSETS.put("style.css", "text/css");
        ASSETS.put("coach-core.js", "application/javascript");
        ASSETS.put("speech.js", "application/javascript");
        ASSETS.put("coach-ui.js", "application/javascript");
        ASSETS.put("speak-app.js", "application/javascript");
        ASSETS.put("avatar.mp4", "video/mp4");
        ASSETS.put("avatar.jpg", "image/jpeg");
        ASSETS.put("manifest.webmanifest", "application/manifest+json");
        ASSETS.put("icon.png", "image/png");
    }

    private WebView webView;
    private PermissionRequest pendingMic;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        webView = new WebView(this);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setSaveFormData(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        webView.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return assetName(request.getUrl()) == null;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String name = assetName(uri);
                if (name != null) {
                    try {
                        Map<String, String> headers = new HashMap<>();
                        headers.put("Cache-Control", "no-store");
                        return new WebResourceResponse(ASSETS.get(name), "UTF-8", 200, "OK", headers, getAssets().open(name));
                    } catch (IOException error) {
                        return forbidden();
                    }
                }
                if (uri.toString().startsWith(API_ROOT)) {
                    return null;
                }
                return forbidden();
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        handlePermission(request);
                    }
                });
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                if (request == pendingMic) {
                    pendingMic = null;
                }
            }
        });
        setContentView(webView);
        webView.loadUrl(APP_ROOT + "index.html");
    }

    // Speaking app: only the microphone is ever granted, and only to the app's own page.
    // Camera requests, alone or together with the microphone, are denied.
    private void handlePermission(PermissionRequest request) {
        String origin = request.getOrigin() == null ? "" : request.getOrigin().toString();
        boolean ownPage = origin.startsWith(APP_ORIGIN);
        boolean micOnly = Arrays.equals(request.getResources(), new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
        if (!ownPage || !micOnly) {
            request.deny();
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
            return;
        }
        if (pendingMic != null) {
            pendingMic.deny();
        }
        pendingMic = request;
        requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, MIC_REQUEST);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode != MIC_REQUEST || pendingMic == null) {
            return;
        }
        PermissionRequest request = pendingMic;
        pendingMic = null;
        if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
        } else {
            request.deny();
        }
    }

    private static String assetName(Uri uri) {
        if (!uri.toString().startsWith(APP_ROOT)) {
            return null;
        }
        String path = uri.getPath() == null ? "" : uri.getPath().replaceFirst("^/", "");
        return ASSETS.containsKey(path) ? path : null;
    }

    private static WebResourceResponse forbidden() {
        return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", new HashMap<String, String>(), null);
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            // Close the microphone before the app leaves the screen.
            webView.evaluateJavascript("window.CoachApp && window.CoachApp.pause && window.CoachApp.pause()", null);
            webView.onPause();
        }
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.onResume();
        }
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