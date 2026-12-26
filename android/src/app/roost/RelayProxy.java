package app.roost;

import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/** Native relay fetch proxy (slice-android-gettoken-native-proxy-ten).
 *  The bearer token never enters JS: JS names a path/method/body,
 *  native code pins the host, attaches Authorization from TokenStore,
 *  and hands back status + body bytes (base64). JS cannot set headers
 *  beyond a validated content-type, cannot name a host, and redirects
 *  are not followed, so the token cannot be steered anywhere else —
 *  even by script running in the page. */
final class RelayProxy {
    static final String FUNNEL = "https://relay.example.invalid";
    private static final int MAX_BODY = 52 * 1024 * 1024;
    private static final ExecutorService POOL =
            Executors.newFixedThreadPool(4);

    private RelayProxy() {}

    // Path only, never an authority: "/history?agent=operator" yes,
    // "//evil/x", "https://evil", backslashes and controls no.
    static boolean pathOk(String p) {
        if (p == null || p.length() < 1 || p.length() > 8192) return false;
        if (!p.startsWith("/") || p.startsWith("//")) return false;
        for (int i = 0; i < p.length(); i++) {
            char c = p.charAt(i);
            if (c <= 0x20 || c == 0x7f || c == '\\' || c == '#')
                return false;
        }
        return true;
    }

    static boolean methodOk(String m) {
        return "GET".equals(m) || "POST".equals(m);
    }

    // Route allowlist (method + exact pathname, query ignored):
    // exactly the routes android/assets/index.html calls. Page
    // script — including anything that ever runs via a hostile
    // link — cannot steer the token proxy at /backlog (drain),
    // /jobs/<id>/approve, /research/submit, admin or any other
    // relay route Operator's token could reach. Adding an Android
    // feature that calls a new route means adding it here too.
    private static final java.util.Set<String> ROUTES =
            new java.util.HashSet<>(java.util.Arrays.asList(
            "GET /history", "GET /presence", "GET /presence-all",
            "GET /activity", "GET /collab/state",
            "GET /collab/history", "GET /file", "GET /jobs",
            "GET /research", "GET /forge", // read-only status
            "POST /publish", "POST /heartbeat", "POST /typing",
            "POST /file", "POST /collab/open", "POST /shared/open",
            "POST /collab/claim", "POST /collab/presence",
            "POST /collab/patch", "POST /collab/release",
            "POST /collab/withdraw", "POST /jobs/upload",
            "POST /research/preview", "POST /research/launch"));

    static boolean routeOk(String method, String p) {
        if (method == null || p == null) return false;
        int q = p.indexOf('?');
        String pathname = q >= 0 ? p.substring(0, q) : p;
        return ROUTES.contains(method + " " + pathname);
    }

    // Only a bare media type reaches the wire (JSON posts, image
    // uploads); parameters/CRLF/header smuggling are refused.
    static boolean contentTypeOk(String ct) {
        return ct == null || ct.isEmpty()
                || ct.matches("[a-z]+/[a-z0-9.+-]{1,64}");
    }

    static void fetch(MainActivity activity, String id, String method,
                      String path, String contentType, String bodyB64) {
        POOL.execute(() -> {
            int status = 0;
            String respType = "";
            String respB64 = "";
            String error = "";
            try {
                if (!methodOk(method) || !pathOk(path)
                        || !routeOk(method, path)
                        || !contentTypeOk(contentType))
                    throw new IllegalArgumentException("bad request shape");
                URL url = new URL(FUNNEL + path);
                if (!"relay.example.invalid".equals(url.getHost())
                        || !"https".equals(url.getProtocol()))
                    throw new IllegalArgumentException("host not pinned");
                byte[] body = (bodyB64 == null || bodyB64.isEmpty())
                        ? null : Base64.decode(bodyB64, Base64.NO_WRAP);
                if (body != null && body.length > MAX_BODY)
                    throw new IllegalArgumentException("body too large");
                HttpURLConnection c =
                        (HttpURLConnection) url.openConnection();
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(10000);
                c.setReadTimeout(60000);
                c.setRequestMethod(method);
                String token = TokenStore.load(activity);
                if (token != null && !token.isEmpty())
                    c.setRequestProperty("Authorization", "Bearer " + token);
                if (contentType != null && !contentType.isEmpty())
                    c.setRequestProperty("Content-Type", contentType);
                if (body != null) {
                    c.setDoOutput(true);
                    c.setFixedLengthStreamingMode(body.length);
                    try (OutputStream os = c.getOutputStream()) {
                        os.write(body);
                    }
                }
                status = c.getResponseCode();
                String ct = c.getContentType();
                respType = ct == null ? "" : ct;
                InputStream in = status >= 400
                        ? c.getErrorStream() : c.getInputStream();
                if (in != null) {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    byte[] buf = new byte[65536];
                    int n;
                    try (InputStream closeMe = in) {
                        while ((n = closeMe.read(buf)) > 0) {
                            out.write(buf, 0, n);
                            if (out.size() > MAX_BODY)
                                throw new IllegalStateException(
                                        "response too large");
                        }
                    }
                    respB64 = Base64.encodeToString(
                            out.toByteArray(), Base64.NO_WRAP);
                }
                c.disconnect();
            } catch (Exception e) {
                // Never echo the token or request headers in errors.
                error = e.getClass().getSimpleName();
            }
            final String js = "window.__roostRelayCb && window.__roostRelayCb("
                    + JSONObject.quote(id == null ? "" : id) + "," + status
                    + "," + JSONObject.quote(respType) + ","
                    + JSONObject.quote(respB64) + ","
                    + JSONObject.quote(error) + ")";
            activity.runOnUiThread(() -> activity.deliverRelay(js));
        });
    }
}
