package app.roost;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Relay token at rest: AES-256-GCM, key in Android Keystore (never
 *  leaves the device), ciphertext+IV in private SharedPreferences.
 *  The token is entered by Operator in the app; it is never baked into
 *  the APK, the repo, or chat. allowBackup=false in the manifest. */
final class TokenStore {
    private static final String ALIAS = "roost_relay_token";
    private static final String PREFS = "roost_secure";

    private TokenStore() {}

    private static SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (ks.containsAlias(ALIAS)) {
            return ((KeyStore.SecretKeyEntry) ks.getEntry(ALIAS, null)).getSecretKey();
        }
        KeyGenerator gen = KeyGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        gen.init(new KeyGenParameterSpec.Builder(ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return gen.generateKey();
    }

    static void save(Context ctx, String token) {
        try {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, key());
            byte[] ct = c.doFinal(token.getBytes(StandardCharsets.UTF_8));
            prefs(ctx).edit()
                    .putString("iv", Base64.encodeToString(c.getIV(), Base64.NO_WRAP))
                    .putString("ct", Base64.encodeToString(ct, Base64.NO_WRAP))
                    .apply();
        } catch (Exception e) {
            throw new IllegalStateException("token store failed", e);
        }
    }

    static String load(Context ctx) {
        try {
            SharedPreferences p = prefs(ctx);
            String iv = p.getString("iv", null);
            String ct = p.getString("ct", null);
            if (iv == null || ct == null) return "";
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, key(),
                    new GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)));
            return new String(c.doFinal(Base64.decode(ct, Base64.NO_WRAP)),
                    StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "";
        }
    }

    static void clear(Context ctx) {
        // Logout also resets the notification cursor: the next
        // login (possibly a different token) reseeds from now
        // instead of bursting stale pings or leaking the old
        // account's notified-id set.
        prefs(ctx).edit().remove("iv").remove("ct")
                .remove("notify_since").remove("notify_ids")
                .remove("notify_routes").apply();
    }

    /** Token replaced (not first save): reset notify cursor. */
    static void resetNotify(Context ctx) {
        prefs(ctx).edit().remove("notify_since")
                .remove("notify_ids").remove("notify_routes")
                .apply();
    }

    static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}
