package app.roost;

import android.os.Build;
import android.webkit.JavascriptInterface;

/** JS bridge exposed as window.RoostNative. Top-level class (not an
 *  inner class) because d8 in build-tools 34 NPEs on MainActivity's
 *  inner classes compiled by JDK 21. */
public class RoostBridge {
    private final MainActivity activity;

    RoostBridge(MainActivity activity) { this.activity = activity; }

    @JavascriptInterface public void saveToken(String token) {
        TokenStore.save(activity, token == null ? "" : token.trim());
    }
    // No getToken: the token never enters JS. hasToken is a boolean
    // for the startup check; relayFetch proxies via RelayProxy, which
    // attaches Authorization natively, pinned to the funnel.
    @JavascriptInterface public boolean hasToken() {
        String t = TokenStore.load(activity);
        return t != null && !t.isEmpty();
    }
    @JavascriptInterface public void relayFetch(String id, String method,
            String path, String contentType, String bodyB64) {
        RelayProxy.fetch(activity, id, method, path, contentType, bodyB64);
    }
    @JavascriptInterface public void clearToken() {
        TokenStore.clear(activity);
        PollService.stop(activity);
    }
    @JavascriptInterface public void saveRelay(String url) {
        String u = url == null ? "" : url.trim();
        if (!u.equals("https://relay.example.invalid")
                && !u.equals("https://relay.example.invalid/"))
            return; // token only ever goes to the funnel
        TokenStore.prefs(activity).edit().putString("relay", u).apply();
    }
    @JavascriptInterface public String getRelay() {
        return TokenStore.prefs(activity).getString("relay", "");
    }
    @JavascriptInterface public String takeSharedImage() {
        return activity.takeSharedImage();
    }
    @JavascriptInterface public void startNotifications() {
        if (Build.VERSION.SDK_INT >= 33) {
            activity.requestPermissions(
                    new String[] {"android.permission.POST_NOTIFICATIONS"}, 7);
        }
        PollService.start(activity);
    }
}
