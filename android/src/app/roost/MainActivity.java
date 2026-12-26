package app.roost;

import android.app.Activity;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.util.Base64;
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
        // Process-death restore: notification route + staged share
        // survive recreation when the relaunch intent is bare.
        if (saved != null) {
            if (pendingChannel == null && pendingPeer == null) {
                pendingChannel = saved.getString("roost_channel");
                pendingPeer = saved.getString("roost_peer");
            }
            String shared = saved.getString("roost_shared");
            if (sharedImage == null && shared != null) {
                Uri u = Uri.parse(shared);
                if (isForeignContent(u)) sharedImage = u;
            }
        }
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

    // Only foreign content:// URIs are share input: file://,
    // http(s):, data:, and our own provider authorities are
    // refused, so a crafted intent cannot make the app read its
    // own private files or arbitrary paths as a "shared image".
    private boolean isForeignContent(Uri uri) {
        if (uri == null || !"content".equals(uri.getScheme()))
            return false;
        String auth = uri.getAuthority();
        if (auth == null || auth.isEmpty()) return false;
        String pkg = getPackageName();
        return !auth.equals(pkg) && !auth.startsWith(pkg + ".");
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (pendingChannel != null)
            out.putString("roost_channel", pendingChannel);
        if (pendingPeer != null)
            out.putString("roost_peer", pendingPeer);
        if (sharedImage != null)
            out.putString("roost_shared", sharedImage.toString());
    }

    @Override protected void onDestroy() {
        if (fileCallback != null) {
            fileCallback.onReceiveValue(null);
            fileCallback = null;
        }
        if (web != null) { web.destroy(); web = null; }
        super.onDestroy();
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
            if (isForeignContent(uri)) sharedImage = uri;
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> uris =
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (uris != null) for (Uri u : uris)
                if (isForeignContent(u)) { sharedImage = u; break; }
        }
    }

    // Bridge: JSON {name,mime,base64} or {error}. Size-capped before
    // reading; JS sniffs MIME + strips EXIF, claimed type untrusted.
    String takeSharedImage() {
        Uri uri = sharedImage;
        sharedImage = null;
        if (uri == null) return "";
        if (!isForeignContent(uri))
            return "{\"error\":\"shared image refused\"}";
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
            // Streamed base64 in 3-byte-aligned chunks: the cap is
            // enforced while reading and the file is never held as
            // a second whole byte[] copy next to the string.
            StringBuilder b64 = new StringBuilder();
            long total = 0;
            try (InputStream in = getContentResolver().openInputStream(uri)) {
                if (in == null) throw new java.io.IOException("unreadable");
                byte[] buf = new byte[49152]; // divisible by 3
                int carry = 0;
                int n;
                while ((n = in.read(buf, carry, buf.length - carry)) > 0) {
                    total += n;
                    if (total > MAX_IMAGE_BYTES)
                        return new JSONObject()
                                .put("error", "image over 50MiB").toString();
                    int avail = carry + n;
                    int aligned = avail - (avail % 3);
                    if (aligned > 0) {
                        b64.append(Base64.encodeToString(buf, 0,
                                aligned, Base64.NO_WRAP));
                        System.arraycopy(buf, aligned, buf, 0,
                                avail - aligned);
                    }
                    carry = avail - aligned;
                }
                if (carry > 0)
                    b64.append(Base64.encodeToString(buf, 0, carry,
                            Base64.NO_WRAP));
            }
            String mime = getContentResolver().getType(uri);
            return new JSONObject()
                    .put("name", name)
                    .put("mime", mime == null ? "" : mime)
                    .put("base64", b64.toString())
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
