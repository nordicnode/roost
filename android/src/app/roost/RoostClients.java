package app.roost;

import android.content.Intent;
import android.net.Uri;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/** Top-level WebView clients (see RoostBridge for why not inner). */
class RoostWebViewClient extends WebViewClient {
    private final MainActivity activity;
    RoostWebViewClient(MainActivity activity) { this.activity = activity; }

    @Override public void onPageStarted(
            WebView v, String url, android.graphics.Bitmap favicon) {
        if (url == null || !url.startsWith("file:///android_asset/")) {
            v.removeJavascriptInterface("RoostNative");
            v.stopLoading();
        }
    }

    @Override public void onPageFinished(WebView v, String url) {
        activity.pageLoaded = true;
        activity.deliverNotificationRoute();
    }

    @Override public boolean shouldOverrideUrlLoading(
            WebView v, WebResourceRequest req) {
        String url = req.getUrl().toString();
        if (url.startsWith("file:///android_asset/")) return false;
        // https only leaves the app. javascript:/data:/blob:/
        // file:/http: navigations are swallowed here, never
        // executed in the page and never handed to another app.
        // (Link rendering is https-only too; this is the net.)
        if (url.startsWith("https://"))
            activity.startActivity(
                    new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        return true;
    }
}

class RoostChromeClient extends WebChromeClient {
    private final MainActivity activity;
    RoostChromeClient(MainActivity activity) { this.activity = activity; }

    @Override public boolean onShowFileChooser(WebView v,
            ValueCallback<Uri[]> cb, FileChooserParams params) {
        activity.onFileChooser(cb);
        return true;
    }
}
