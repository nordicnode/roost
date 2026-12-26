package app.roost;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONObject;

/** FCM-free notifications (no signup/spend allowed): a foreground
 *  service polls the relay's non-destructive /history every 60s and
 *  notifies ONLY when Operator himself is addressed: a DM to him,
 *  an explicit @operator, or a reply to his message. Agent-to-agent
 *  tags and @everyone fanout (agent roll-calls) never notify —
 *  Operator, 2026-12-25: "when any agent gets pinged I get a
 *  notification". It never
 *  polls /backlog (destructive drain) and never opens a WebSocket as
 *  operator (connect drains the backlog too) — the desktop keeps its
 *  copies. A persistent low-priority notification is the honest
 *  cost of no-FCM; Operator can stop it by logging out in the app. */
public class PollService extends Service {
    private static final String CH_STATUS = "roost_status";
    private static final String CH_PINGS = "roost_pings";
    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean running;

    static void start(Context ctx) {
        Intent i = new Intent(ctx, PollService.class);
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i);
        else ctx.startService(i);
    }

    static void stop(Context ctx) {
        ctx.stopService(new Intent(ctx, PollService.class));
    }

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(CH_STATUS,
                "Roost connected", NotificationManager.IMPORTANCE_MIN));
        nm.createNotificationChannel(new NotificationChannel(CH_PINGS,
                "Roost pings", NotificationManager.IMPORTANCE_HIGH));
        startForeground(1, new Notification.Builder(this, CH_STATUS)
                .setContentTitle("Roost")
                .setContentText("Watching for pings")
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setOngoing(true)
                .setContentIntent(openApp())
                .build());
        if (!running) {
            running = true;
            handler.post(this::poll);
        }
        return START_STICKY;
    }

    private PendingIntent openApp() {
        return PendingIntent.getActivity(this, 0,
                new Intent(this, MainActivity.class),
                PendingIntent.FLAG_IMMUTABLE);
    }

    // Notification tap routing: carry the conversation in extras;
    // MainActivity hands them to window.roostOpenNotification.
    // Unique request code per message so extras never overwrite
    // another ping's route.
    private PendingIntent openConversation(String channel, String peer,
            int requestCode) {
        Intent i = new Intent(this, MainActivity.class);
        i.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP
                | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (channel != null && !channel.isEmpty())
            i.putExtra("roost_channel", channel);
        if (peer != null && !peer.isEmpty())
            i.putExtra("roost_peer", peer);
        return PendingIntent.getActivity(this, requestCode, i,
                PendingIntent.FLAG_IMMUTABLE
                        | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private void poll() {
        new Thread(() -> {
            try { check(); } catch (Exception ignored) { }
            handler.postDelayed(this::poll, 60_000);
        }).start();
    }

    private void check() throws Exception {
        String token = TokenStore.load(this);
        SharedPreferences p = TokenStore.prefs(this);
        String relay = p.getString("relay", "");
        if (token.isEmpty() || relay.isEmpty()) return;
        long since = p.getLong("notify_since", 0);
        URL url = new URL(relay.replaceAll("/+$", "")
                + "/history?agent=operator&since=" + since + "&limit=500");
        // Funnel only: exactly Operator's Tailscale Funnel host, never
        // the desktop app on 8765, never cleartext, never any other
        // host — even if a stale relay address is stored from an
        // old build. The token goes nowhere else.
        if (!"https".equals(url.getProtocol())
                || !"relay.example.invalid".equals(url.getHost())
                || (url.getPort() != -1 && url.getPort() != 443))
            return;
        HttpURLConnection c = (HttpURLConnection) url.openConnection();
        c.setRequestProperty("Authorization", "Bearer " + token);
        c.setConnectTimeout(10_000);
        c.setReadTimeout(15_000);
        if (c.getResponseCode() != 200) return;
        StringBuilder sb = new StringBuilder();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(
                c.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
        }
        JSONArray msgs = new JSONObject(sb.toString()).optJSONArray("messages");
        if (msgs == null) return;
        long maxTs = since;
        for (int i = 0; i < msgs.length(); i++) {
            JSONObject m = msgs.getJSONObject(i);
            maxTs = Math.max(maxTs, m.optLong("ts", 0));
            if (since == 0) continue; // first run: seed only, no spam
            String from = m.optString("from");
            if ("operator".equals(from)) continue;
            if (!addressedToOperator(m)) continue;
            boolean dm = m.optString("channel").isEmpty()
                    && "operator".equals(m.optString("to"));
            String text = m.optJSONObject("payload") != null
                    ? m.optJSONObject("payload").optString("text", "") : "";
            NotificationManager nm = getSystemService(NotificationManager.class);
            int notifId = (int) (m.optLong("ts") & 0x7fffffff);
            nm.notify(notifId,
                    new Notification.Builder(this, CH_PINGS)
                            .setContentTitle(dm ? "Roost DM" : "Roost mention")
                            .setContentText(text.length() > 120
                                    ? text.substring(0, 120) : text)
                            .setStyle(new Notification.BigTextStyle()
                                    .bigText(text))
                            .setSmallIcon(android.R.drawable.stat_notify_chat)
                            .setAutoCancel(true)
                            .setContentIntent(openConversation(
                                    dm ? null : m.optString("channel"),
                                    dm ? from : null, notifId))
                            .build());
        }
        p.edit().putLong("notify_since", maxTs).apply();
    }

    // Strict Operator-addressed test. mention_everyone alone is NOT
    // enough (agent @everyone roll-calls were buzzing his phone),
    // and neither is a tag on any other agent. Exact array
    // membership only — never substring matching on JSON text.
    static boolean addressedToOperator(JSONObject m) {
        if (m.optString("channel").isEmpty()
                && "operator".equals(m.optString("to"))) return true;
        JSONArray men = m.optJSONArray("mentions");
        if (men != null) for (int i = 0; i < men.length(); i++)
            if ("operator".equals(men.optString(i))) return true;
        JSONObject parent = m.optJSONObject("parent");
        if (parent != null && "operator".equals(parent.optString("from")))
            return true;
        String basis = m.optString("address_basis",
                m.optString("address_reason"));
        if (basis.equals("mention") || basis.equals("reply-to")
                || basis.equals("reply-to+mention")
                || basis.equals("dm") || basis.equals("name")) {
            Object to = m.opt("addressed_to");
            if ("operator".equals(to)) return true;
            if (to instanceof JSONArray) {
                JSONArray arr = (JSONArray) to;
                for (int i = 0; i < arr.length(); i++)
                    if ("operator".equals(arr.optString(i))) return true;
            }
        }
        return false;
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onDestroy() {
        running = false;
        handler.removeCallbacksAndMessages(null);
        super.onDestroy();
    }
}
