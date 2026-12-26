package app.roost;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Restart ping polling after reboot / APK update. Token-gated:
 *  a logged-out phone never starts the foreground service (and
 *  never shows its persistent notification). BOOT_COMPLETED is
 *  exempt from Android 12+ foreground-service start restrictions. */
public class BootReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context ctx, Intent intent) {
        String a = intent == null ? "" : intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(a)
                && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(a)) return;
        if (TokenStore.load(ctx).isEmpty()) return;
        if (TokenStore.prefs(ctx).getString("relay", "").isEmpty())
            return;
        PollService.start(ctx);
    }
}
