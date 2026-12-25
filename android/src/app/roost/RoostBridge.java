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
    @JavascriptInterface public String getToken() {
        return TokenStore.load(activity);
    }
    @JavascriptInterface public void clearToken() {
        TokenStore.clear(activity);
        PollService.stop(activity);
    }
    @JavascriptInterface public void saveRelay(String url) {
        TokenStore.prefs(activity).edit()
                .putString("relay", url == null ? "" : url.trim()).apply();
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
