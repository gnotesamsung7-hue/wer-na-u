package com.equimaps.capacitor_background_geolocation;

// Wer na U? SOS when the phone has no internet.
// Called for every SOS (the in-app button, the notification button, crash detection).
// If the phone is online it does nothing: the normal SOS already reached the family.
// If not:
//   1. Texts the emergency number (regular SMS: works on 2G, needs only cell signal).
//   2. Turns on the Bluetooth SOS flag for 30 minutes, so any Wer na U? phone nearby that has
//      internet passes the SOS on (see WnuBle).

import android.content.Context;
import android.content.pm.PackageManager;
import android.location.Location;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.telephony.SmsManager;

import org.json.JSONObject;

import java.util.ArrayList;

final class WnuOffline {
    private static final long BLE_SOS_MS = 30 * 60_000L;
    private static long lastSmsAt;

    private WnuOffline() {}

    static boolean online(Context c) {
        try {
            ConnectivityManager cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            if (Build.VERSION.SDK_INT >= 23) {
                Network n = cm.getActiveNetwork();
                NetworkCapabilities nc = n == null ? null : cm.getNetworkCapabilities(n);
                return nc != null && nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
            }
            android.net.NetworkInfo ni = cm.getActiveNetworkInfo();
            return ni != null && ni.isConnected();
        } catch (Exception e) {
            return true; // can't tell: don't text by mistake
        }
    }

    // Returns {offline, sms, ble} so the app can tell the person what happened.
    static JSONObject help(Context ctx, JSONObject cfg, Location loc, String kind) {
        Context c = ctx.getApplicationContext();
        JSONObject res = new JSONObject();
        boolean offline = !online(c);
        boolean sms = false, ble = false;
        if (offline && cfg != null) {
            sms = sendSms(c, cfg, loc, kind);
            ble = WnuBle.startSos(c, System.currentTimeMillis() + BLE_SOS_MS);
        }
        try {
            res.put("offline", offline);
            res.put("sms", sms);
            res.put("ble", ble);
        } catch (Exception ignore) {}
        return res;
    }

    static void stop(Context c) {
        WnuBle.stopSos(c.getApplicationContext());
    }

    static boolean canText(Context c) {
        return c.checkSelfPermission("android.permission.SEND_SMS") == PackageManager.PERMISSION_GRANTED;
    }

    private static boolean sendSms(Context c, JSONObject cfg, Location loc, String kind) {
        String number = cfg.optString("smsNumber", "").replaceAll("[^\\d+]", "");
        if (number.length() < 7 || !canText(c)) return false;
        if (System.currentTimeMillis() - lastSmsAt < 60_000) return true; // already sent for this SOS
        String name = cfg.optString("name", "");
        String what = "crash".equals(kind)
                ? "Wer na U?: " + name + "'s phone detected a possible crash and got no answer."
                : "SOS from " + name + " (Wer na U?). I need help.";
        String where = loc == null ? " Location unknown."
                : String.format(java.util.Locale.US, " My location: https://maps.google.com/?q=%.6f,%.6f", loc.getLatitude(), loc.getLongitude());
        try {
            SmsManager sm = SmsManager.getDefault();
            ArrayList<String> parts = sm.divideMessage(what + where + " (sent without internet)");
            sm.sendMultipartTextMessage(number, null, parts, null, null);
            lastSmsAt = System.currentTimeMillis();
            return true;
        } catch (Exception e) {
            return false;
        }
    }
}
