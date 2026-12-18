package app.reviewwriting.demo;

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
    // A virtual https origin gives the page a secure context for the camera and a normal origin for the API.
    private static final String APP_ORIGIN = "https://appassets.androidplatform.net";
    private static final String APP_ROOT = APP_ORIGIN + "/";
    private static final String API_ROOT = "https://api.openai.com/";
    private static final int CAMERA_REQUEST = 7;
    private static final int MIC_REQUEST = 8;
    private static final Map<String, String> ASSETS = new HashMap<>();
    static {
        ASSETS.put("index.html", "text/html");
        ASSETS.put("style.css", "text/css");
        ASSETS.put("coach-core.js", "application/javascript");
        ASSETS.put("paper.js", "application/javascript");
        ASSETS.put("speech.js", "application/javascript");
        ASSETS.put("app.js", "application/javascript");
        ASSETS.put("manifest.webmanifest", "application/manifest+json");
        ASSETS.put("icon.png", "image/png");
    }

    private WebView webView;
    private PermissionRequest pendingCamera;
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
                if (request == pendingCamera) {
                    pendingCamera = null;
                }
                if (request == pendingMic) {
                    pendingMic = null;
                }
            }
        });
        setContentView(webView);
        webView.loadUrl(APP_ROOT + "index.html");
    }

    // Only the app's own page may ask, and only for the camera alone (paper) or the microphone
    // alone (speech). Any other request, including camera and microphone together, is denied.
    private void handlePermission(PermissionRequest request) {
        String origin = request.getOrigin() == null ? "" : request.getOrigin().toString();
        boolean ownPage = origin.startsWith(APP_ORIGIN);
        String[] resources = request.getResources();
        boolean cameraOnly = Arrays.equals(resources, new String[] { PermissionRequest.RESOURCE_VIDEO_CAPTURE });
        boolean micOnly = Arrays.equals(resources, new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
        if (!ownPage || !(cameraOnly || micOnly)) {
            request.deny();
            return;
        }
        String permission = cameraOnly ? Manifest.permission.CAMERA : Manifest.permission.RECORD_AUDIO;
        String resource = cameraOnly ? PermissionRequest.RESOURCE_VIDEO_CAPTURE : PermissionRequest.RESOURCE_AUDIO_CAPTURE;
        if (checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[] { resource });
            return;
        }
        if (cameraOnly) {
            if (pendingCamera != null) {
                pendingCamera.deny();
            }
            pendingCamera = request;
            requestPermissions(new String[] { permission }, CAMERA_REQUEST);
        } else {
            if (pendingMic != null) {
                pendingMic.deny();
            }
            pendingMic = request;
            requestPermissions(new String[] { permission }, MIC_REQUEST);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        PermissionRequest request;
        String resource;
        if (requestCode == CAMERA_REQUEST) {
            request = pendingCamera;
            pendingCamera = null;
            resource = PermissionRequest.RESOURCE_VIDEO_CAPTURE;
        } else if (requestCode == MIC_REQUEST) {
            request = pendingMic;
            pendingMic = null;
            resource = PermissionRequest.RESOURCE_AUDIO_CAPTURE;
        } else {
            return;
        }
        if (request == null) {
            return;
        }
        if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[] { resource });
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
            // Close the camera and microphone before the app leaves the screen.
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