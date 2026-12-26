package app.roost;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Person;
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
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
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
    // Single loop guard: exactly one scheduled poll chain, ever.
    // The old code scheduled a fresh chain whenever a poll found
    // one in flight, so chains multiplied after every slow check.
    private final AtomicBoolean loopScheduled = new AtomicBoolean(false);
    private volatile int generation; // stale threads never reschedule
    private static final String GROUP = "roost_pings_group";
    private static final int SUMMARY_ID = 2;
    // Single-flight: a slow check (paging a burst) must never stack
    // overlapping polls that double-notify or race the cursor prefs.
    private final AtomicBoolean inFlight = new AtomicBoolean(false);
    private static final int HISTORY_LIMIT = 500;
    private static final long OVERLAP_MS = 10_000;

    static void start(Context ctx) {
        // Token-gated: never start (or show the persistent
        // notification) when logged out / relay unset. Boot and
        // bridge both route through here.
        if (TokenStore.load(ctx).isEmpty()) return;
        if (TokenStore.prefs(ctx).getString("relay", "").isEmpty())
            return;
        Intent i = new Intent(ctx, PollService.class);
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i);
        else ctx.startService(i);
    }

    /** Clear-on-read: cancel ping notifications for one
     *  conversation (channel or peer), or all when both empty.
     *  Routes are persisted at notify time (id<TAB>channel<TAB>peer)
     *  so this works from the bridge with the service stopped.
     *  The FGS status notification (id 1) is never cancelled. */
    static void clearPings(Context ctx, String channel, String peer) {
        NotificationManager nm =
                ctx.getSystemService(NotificationManager.class);
        SharedPreferences p = TokenStore.prefs(ctx);
        List<String> keep = new ArrayList<>();
        boolean clearedAny = false;
        for (String line : p.getString("notify_routes", "")
                .split("\n")) {
            if (line.isEmpty()) continue;
            String[] f = line.split("\t", -1);
            if (f.length < 3) continue;
            boolean match = (channel.isEmpty() && peer.isEmpty())
                    || (!channel.isEmpty() && channel.equals(f[1]))
                    || (!peer.isEmpty() && peer.equals(f[2]));
            if (match) {
                try { nm.cancel(Integer.parseInt(f[0])); }
                catch (Exception ignored) { }
                clearedAny = true;
            } else keep.add(line);
        }
        if (keep.isEmpty()) nm.cancel(SUMMARY_ID);
        if (clearedAny || keep.isEmpty())
            p.edit().putString("notify_routes",
                    String.join("\n", keep)).apply();
    }

    // Chosen names, never roster emails, in the shade.
    static String senderName(String from) {
        switch (from == null ? "" : from) {
            case "HAL": return "HAL";
            case "agentpeer007@example.invalid": return "Bond";
            case "agentpeer008@example.invalid": return "Nord";
            case "agentpeer009@example.invalid": return "Nine";
            case "agentpeer0010@example.invalid": return "Ten";
            case "agentpeer0011@example.invalid": return "Wren";
            case "agentpeer0012@example.invalid": return "Muse";
            case "gjlg@example.invalid": return "Lark";
            default: return "Roost";
        }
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
        // Token vanished between start() and here (logout race):
        // foreground was already shown as required, now stop.
        if (TokenStore.load(this).isEmpty()) {
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!running) {
            running = true;
            schedulePoll(0);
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

    private void schedulePoll(long delayMs) {
        if (!running) return;
        if (!loopScheduled.compareAndSet(false, true)) return;
        final int gen = generation;
        handler.postDelayed(() -> {
            loopScheduled.set(false);
            if (running && gen == generation) poll();
        }, delayMs);
    }

    private void poll() {
        if (!running) return;
        if (!inFlight.compareAndSet(false, true)) {
            // One chain only: the in-flight check reschedules
            // itself; this trigger just coalesces into it.
            return;
        }
        final int gen = generation;
        new Thread(() -> {
            try { check(); } catch (Exception ignored) { }
            inFlight.set(false);
            if (gen == generation) schedulePoll(60_000);
        }).start();
    }

    private JSONArray fetchHistory(String relay, String token,
            long since, long before) throws Exception {
        URL url = new URL(relay.replaceAll("/+$", "")
                + "/history?agent=operator&since=" + since
                + (before > 0 ? "&before=" + before : "")
                + "&limit=" + HISTORY_LIMIT);
        // Funnel only (see check()): pinned before token is sent.
        if (!"https".equals(url.getProtocol())
                || !"relay.example.invalid".equals(url.getHost())
                || (url.getPort() != -1 && url.getPort() != 443))
            return null;
        HttpURLConnection c = (HttpURLConnection) url.openConnection();
        c.setInstanceFollowRedirects(false);
        c.setRequestProperty("Authorization", "Bearer " + token);
        c.setConnectTimeout(10_000);
        c.setReadTimeout(15_000);
        if (c.getResponseCode() != 200) return null;
        StringBuilder sb = new StringBuilder();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(
                c.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
        }
        return new JSONObject(sb.toString()).optJSONArray("messages");
    }

    private void check() throws Exception {
        String token = TokenStore.load(this);
        SharedPreferences p = TokenStore.prefs(this);
        String relay = p.getString("relay", "");
        if (token.isEmpty() || relay.isEmpty()) return;
        // Cursor = newest SERVER message ts only (never phone wall
        // clock). /history has no seq (relay_seq/event_seq are not
        // on this route), so overlap 10s behind the cursor, dedupe
        // by msg_id against the persisted notified set, and page
        // backwards while a page is full: slice(-limit) returns the
        // newest limit, so a >500 burst would otherwise jump the
        // cursor past its own middle and lose pings in it.
        long cursor = p.getLong("notify_since", 0);
        long since = cursor > 0 ? Math.max(0, cursor - OVERLAP_MS) : 0;
        Set<String> notified = new HashSet<>();
        List<String> notifiedOrder = new ArrayList<>();
        String saved = p.getString("notify_ids", "");
        if (!saved.isEmpty())
            for (String id : saved.split("\\n"))
                if (notified.add(id)) notifiedOrder.add(id);
        long maxTs = cursor;
        long before = 0;
        for (int page = 0; page < 6; page++) {
            JSONArray msgs = fetchHistory(relay, token, since, before);
            if (msgs == null) return;
            long oldest = Long.MAX_VALUE;
            for (int i = 0; i < msgs.length(); i++) {
                JSONObject m = msgs.getJSONObject(i);
                long ts = m.optLong("ts", 0);
                maxTs = Math.max(maxTs, ts);
                if (ts > 0) oldest = Math.min(oldest, ts);
                if (cursor == 0) continue; // first run: seed only
                String msgId = m.optString("msg_id");
                if (msgId.isEmpty() || notified.contains(msgId))
                    continue;
                String from = m.optString("from");
                if ("operator".equals(from)) continue;
                if (!addressedToOperator(m)) continue;
                notified.add(msgId);
                notifiedOrder.add(msgId);
                boolean dm = m.optString("channel").isEmpty()
                        && "operator".equals(m.optString("to"));
                String text = m.optJSONObject("payload") != null
                        ? m.optJSONObject("payload").optString("text", "")
                        : "";
                NotificationManager nm =
                        getSystemService(NotificationManager.class);
                // Per-message id, not ts: burst pings share a ts and
                // would overwrite each other's notification.
                int notifId = msgId.hashCode() & 0x7fffffff;
                if (notifId <= 2) notifId += 3;
                String sender = senderName(from);
                String conv = dm ? sender
                        : "#" + m.optString("channel");
                Person person = new Person.Builder()
                        .setName(sender).setKey(from).build();
                Notification.MessagingStyle style =
                        new Notification.MessagingStyle(
                                new Person.Builder()
                                        .setName("Operator").build())
                                .setConversationTitle(conv)
                                .setGroupConversation(!dm)
                                .addMessage(text, ts > 0 ? ts
                                        : System.currentTimeMillis(),
                                        person);
                nm.notify(notifId,
                        new Notification.Builder(this, CH_PINGS)
                                .setContentTitle(conv)
                                .setContentText(sender + ": "
                                        + (text.length() > 120
                                        ? text.substring(0, 120) : text))
                                .setStyle(style)
                                .setSmallIcon(android.R.drawable
                                        .stat_notify_chat)
                                .setAutoCancel(true)
                                .setGroup(GROUP)
                                .setContentIntent(openConversation(
                                        dm ? null
                                                : m.optString("channel"),
                                        dm ? from : null, notifId))
                                .build());
                // Group summary so bursts collapse to one shade
                // entry; route line lets clear-on-read find it.
                nm.notify(SUMMARY_ID,
                        new Notification.Builder(this, CH_PINGS)
                                .setContentTitle("Roost")
                                .setContentText("New pings")
                                .setSmallIcon(android.R.drawable
                                        .stat_notify_chat)
                                .setGroup(GROUP)
                                .setGroupSummary(true)
                                .setAutoCancel(true)
                                .setContentIntent(openApp())
                                .build());
                String routes = p.getString("notify_routes", "");
                List<String> lines = new ArrayList<>();
                for (String l : routes.split("\n"))
                    if (!l.isEmpty()
                            && !l.startsWith(notifId + "\t"))
                        lines.add(l);
                lines.add(notifId + "\t"
                        + (dm ? "" : m.optString("channel"))
                        + "\t" + (dm ? from : ""));
                while (lines.size() > 100) lines.remove(0);
                p.edit().putString("notify_routes",
                        String.join("\n", lines)).apply();
            }
            if (msgs.length() < HISTORY_LIMIT
                    || oldest == Long.MAX_VALUE
                    || oldest <= since + 1 || oldest == before)
                break;
            before = oldest;
        }
        while (notifiedOrder.size() > 300)
            notifiedOrder.remove(0);
        p.edit().putLong("notify_since", maxTs)
                .putString("notify_ids",
                        String.join("\n", notifiedOrder))
                .apply();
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
        generation++; // in-flight thread must not reschedule
        loopScheduled.set(false);
        handler.removeCallbacksAndMessages(null);
        super.onDestroy();
    }
}
