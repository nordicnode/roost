package app.roost;

import android.app.Activity;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import org.json.JSONObject;
import android.webkit.ValueCallback;
import android.webkit.WebSettings;
import android.webkit.WebView;

/** Roost Android shell: a native WebView over the bundled UI in
 *  assets/index.html. The UI talks ONLY to the relay funnel
 *  (8766 on Operator's PC, HTTPS) with a bearer token Operator types in;
 *  it never touches the desktop app on 8765 (which acts as Operator
 *  and must never be exposed). No token is baked into the APK. */
public class MainActivity extends Activity {
    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private Uri sharedImage; // staged share-intent image, taken by JS once
    private String pendingChannel; // notification route, until page loads
    private String pendingPeer;
    boolean pageLoaded;
    private static final int FILE_PICK = 42;
    private static final long MAX_IMAGE_BYTES = 50L * 1024 * 1024;

    void onFileChooser(ValueCallback<Uri[]> cb) {
        if (fileCallback != null) fileCallback.onReceiveValue(null);
        fileCallback = cb;
        Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
        pick.setType("*/*");
        pick.putExtra(Intent.EXTRA_MIME_TYPES,
                new String[] {"image/*", "text/plain", "application/pdf"});
        startActivityForResult(Intent.createChooser(pick, "Attach"), FILE_PICK);
    }

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        // Relay traffic goes through the native RelayProxy (token
        // never in JS), so the file origin needs no universal access.
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setAllowContentAccess(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.addJavascriptInterface(new RoostBridge(this), "RoostNative");
        web.setWebViewClient(new RoostWebViewClient(this));
        web.setWebChromeClient(new RoostChromeClient(this));
        setContentView(web);
        handleShareIntent(getIntent());
        handleNotificationIntent(getIntent());
        web.loadUrl("file:///android_asset/index.html");
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleShareIntent(intent);
        handleNotificationIntent(intent);
        if (web != null) web.evaluateJavascript(
                "window.roostShared && window.roostShared()", null);
        deliverNotificationRoute();
    }

    // Notification tap: extras from PollService route to the
    // conversation via window.roostOpenNotification(channel, peer).
    // Cold start: stashed until onPageFinished, so the call cannot
    // land before the page defines the function.
    private void handleNotificationIntent(Intent intent) {
        if (intent == null) return;
        String ch = intent.getStringExtra("roost_channel");
        String peer = intent.getStringExtra("roost_peer");
        if (ch != null || peer != null) {
            pendingChannel = ch;
            pendingPeer = peer;
        }
    }

    void deliverNotificationRoute() {
        if (!pageLoaded || web == null
                || (pendingChannel == null && pendingPeer == null)) return;
        String ch = pendingChannel, peer = pendingPeer;
        pendingChannel = null;
        pendingPeer = null;
        web.evaluateJavascript("window.roostOpenNotification && "
                + "window.roostOpenNotification("
                + JSONObject.quote(ch == null ? "" : ch) + ","
                + JSONObject.quote(peer == null ? "" : peer) + ")", null);
    }

    // ACTION_SEND / SEND_MULTIPLE image/* (manifest share target).
    // Grant is transient: keep the Uri only until JS takes it right
    // after load / onNewIntent; bytes are read then, never logged.
    // Multiple: first image stages (single pendingFile today).
    private void handleShareIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (uri != null) sharedImage = uri;
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> uris =
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (uris != null && !uris.isEmpty()) sharedImage = uris.get(0);
        }
    }

    // Bridge: JSON {name,mime,base64} or {error}. Size-capped before
    // reading; JS sniffs MIME + strips EXIF, claimed type untrusted.
    String takeSharedImage() {
        Uri uri = sharedImage;
        sharedImage = null;
        if (uri == null) return "";
        try {
            String name = "shared-image";
            long size = -1;
            try (Cursor c = getContentResolver().query(uri,
                    new String[] {OpenableColumns.DISPLAY_NAME,
                                  OpenableColumns.SIZE}, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    if (!c.isNull(0)) name = c.getString(0);
                    if (!c.isNull(1)) size = c.getLong(1);
                }
            }
            if (size > MAX_IMAGE_BYTES)
                return new JSONObject().put("error", "image over 50MiB").toString();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            try (InputStream in = getContentResolver().openInputStream(uri)) {
                if (in == null) throw new java.io.IOException("unreadable");
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    if (out.size() > MAX_IMAGE_BYTES)
                        return new JSONObject()
                                .put("error", "image over 50MiB").toString();
                }
            }
            String mime = getContentResolver().getType(uri);
            return new JSONObject()
                    .put("name", name)
                    .put("mime", mime == null ? "" : mime)
                    .put("base64", Base64.encodeToString(
                            out.toByteArray(), Base64.NO_WRAP))
                    .toString();
        } catch (Exception e) {
            return "{\"error\":\"could not read shared image\"}";
        }
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code != FILE_PICK || fileCallback == null) return;
        Uri[] uris = null;
        if (result == RESULT_OK && data != null && data.getData() != null) {
            uris = new Uri[] {data.getData()};
        }
        fileCallback.onReceiveValue(uris);
        fileCallback = null;
    }

    @Override public void onBackPressed() {
        web.evaluateJavascript("window.roostBack && window.roostBack()",
                new BackCallback(this));
    }

    // RelayProxy callback delivery (UI thread, asset page only:
    // RoostClients strips the bridge and stops off-asset loads).
    void deliverRelay(String js) {
        if (web != null) web.evaluateJavascript(js, null);
    }

    void finishIfNotHandled(String value) {
        if (!"true".equals(value)) finish();
    }
}
