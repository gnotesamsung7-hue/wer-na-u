package com.equimaps.capacitor_background_geolocation;

// Wer na U? background engine.
// Copied into the background-geolocation plugin at build time by scripts/patch-plugin.js.
//
// What it does, all on the native side so it keeps working after the app is swiped away:
//  1. Picks the cheapest location mode that still makes sense:
//       moving         -> GPS every 15 s
//       still 5+ min   -> Wi-Fi/cell location every 2 min (GPS off)
//       battery saver  -> Wi-Fi/cell only: every 60 s moving, every 5 min still
//  2. Sends your location straight to Firebase only when it matters
//     (regularly while moving, after a real change of place, or a check-in every 10-20 min).

import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.location.Location;
import android.os.BatteryManager;
import android.os.Looper;

import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationCallback;
import com.google.android.gms.location.LocationRequest;

import org.json.JSONObject;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Scanner;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class WnuEngine {
    static final int MODE_ACTIVE = 0;
    static final int MODE_IDLE = 1;
    static final int MODE_SAVER_MOVING = 2;
    static final int MODE_SAVER_IDLE = 3;

    private static final long STILL_AFTER_MS = 5 * 60_000L;
    private static final float LOW_BATTERY = 0.20f;

    private static volatile int mode = -1;
    private static Location lastFix;
    private static long lastFixAt;
    private static long lastMovingAt;
    private static volatile Location lastSent;
    private static volatile long lastSentAt;

    private static String idToken;
    private static long idTokenExpiresAt;
    private static final ExecutorService NET = Executors.newSingleThreadExecutor();

    private WnuEngine() {}

    static void start(Context c) {
        lastMovingAt = System.currentTimeMillis();
        lastFix = null;
        lastSent = null;
        lastSentAt = 0;
    }

    static void stop(Context c) {
        mode = -1;
    }

    static LocationRequest request(Context c, int m) {
        long interval, fastest;
        int priority;
        switch (m) {
            case MODE_IDLE:         interval = 120_000; fastest = 60_000; priority = LocationRequest.PRIORITY_BALANCED_POWER_ACCURACY; break;
            case MODE_SAVER_MOVING: interval = 60_000;  fastest = 30_000; priority = LocationRequest.PRIORITY_BALANCED_POWER_ACCURACY; break;
            case MODE_SAVER_IDLE:   interval = 300_000; fastest = 120_000; priority = LocationRequest.PRIORITY_BALANCED_POWER_ACCURACY; break;
            default:                interval = 15_000;  fastest = 5_000;  priority = LocationRequest.PRIORITY_HIGH_ACCURACY; break;
        }
        LocationRequest r = new LocationRequest();
        r.setInterval(interval);
        r.setFastestInterval(fastest);
        r.setMaxWaitTime(interval);
        r.setPriority(priority);
        r.setSmallestDisplacement(0f);
        mode = m;
        return r;
    }

    static void onLocation(Context c, Location loc, FusedLocationProviderClient client, LocationCallback cb) {
        if (loc == null || mode < 0) return;
        long now = System.currentTimeMillis();

        // Speed: use the phone's value, or work it out from the last two fixes (Wi-Fi/cell fixes have no speed).
        float speed = loc.hasSpeed() ? loc.getSpeed() : 0f;
        if (lastFix != null && speed <= 0f) {
            float d = lastFix.distanceTo(loc);
            long dt = now - lastFixAt;
            if (dt > 0 && d > Math.max(80f, loc.getAccuracy())) speed = d / (dt / 1000f);
        }
        lastFix = loc;
        lastFixAt = now;
        boolean moving = speed > 2.5f;
        if (moving) lastMovingAt = now;

        JSONObject cfg = config(c);
        if (cfg == null || !cfg.optBoolean("sharing", true)) return;
        boolean saver = cfg.optBoolean("saver", false) || batteryLow(c);
        boolean still = now - lastMovingAt > STILL_AFTER_MS;

        int want = saver ? (still ? MODE_SAVER_IDLE : MODE_SAVER_MOVING) : (still ? MODE_IDLE : MODE_ACTIVE);
        if (want != mode) {
            try {
                client.removeLocationUpdates(cb);
                client.requestLocationUpdates(request(c, want), cb, Looper.getMainLooper());
            } catch (SecurityException ignore) {}
        }

        long since = now - lastSentAt;
        Location prev = lastSent;
        float moved = prev == null ? Float.MAX_VALUE : prev.distanceTo(loc);
        boolean send = prev == null
                || (moving && since >= (saver ? 60_000 : 20_000))
                || (!moving && moved >= (saver ? 150f : 50f) && since >= 15_000)
                || since >= (saver ? 20 * 60_000 : 10 * 60_000);
        if (!send) return;

        lastSent = loc;
        lastSentAt = now;
        upload(c, cfg, loc, moving ? speed : 0f, saver);
    }

    private static JSONObject config(Context c) {
        try {
            SharedPreferences p = c.getSharedPreferences("CapacitorStorage", Context.MODE_PRIVATE);
            String raw = p.getString("wnu_cfg", null);
            return raw == null ? null : new JSONObject(raw);
        } catch (Exception e) {
            return null;
        }
    }

    private static float[] battery(Context c) {
        try {
            Intent i = c.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (i == null) return null;
            int level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
            int scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
            int status = i.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
            boolean charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL;
            if (level < 0 || scale <= 0) return null;
            return new float[] { level / (float) scale, charging ? 1f : 0f };
        } catch (Exception e) {
            return null;
        }
    }

    private static boolean batteryLow(Context c) {
        float[] b = battery(c);
        return b != null && b[0] <= LOW_BATTERY && b[1] == 0f;
    }

    private static void upload(Context c, JSONObject cfg, Location loc, float speed, boolean saver) {
        final float[] b = battery(c);
        NET.execute(() -> {
            try {
                String token = token(cfg);
                if (token == null) { lastSentAt = 0; return; }
                JSONObject body = new JSONObject();
                body.put("lat", loc.getLatitude());
                body.put("lng", loc.getLongitude());
                body.put("acc", Math.round(loc.getAccuracy()));
                body.put("speed", speed);
                body.put("sharing", true);
                body.put("saver", saver);
                if (b != null) { body.put("battery", b[0]); body.put("charging", b[1] == 1f); }
                JSONObject ts = new JSONObject();
                ts.put(".sv", "timestamp");
                body.put("ts", ts);

                URL url = new URL(cfg.getString("db") + "/" + cfg.getString("path") + ".json?auth=" + URLEncoder.encode(token, "UTF-8"));
                int code = send(url, "PUT", "application/json", body.toString(), null);
                if (code == 401) idToken = null;
                if (code < 200 || code >= 300) lastSentAt = 0; // try again on the next fix
            } catch (Exception e) {
                lastSentAt = 0; // no signal: try again on the next fix
            }
        });
    }

    // Swaps the long-lived refresh token for a short-lived ID token that Firebase accepts.
    private static synchronized String token(JSONObject cfg) throws Exception {
        long now = System.currentTimeMillis();
        if (idToken != null && now < idTokenExpiresAt - 60_000) return idToken;
        String rt = cfg.optString("refreshToken", "");
        String key = cfg.optString("apiKey", "");
        if (rt.isEmpty() || key.isEmpty()) return null;
        URL url = new URL("https://securetoken.googleapis.com/v1/token?key=" + URLEncoder.encode(key, "UTF-8"));
        String form = "grant_type=refresh_token&refresh_token=" + URLEncoder.encode(rt, "UTF-8");
        StringBuilder out = new StringBuilder();
        int code = send(url, "POST", "application/x-www-form-urlencoded", form, out);
        if (code != 200) return null;
        JSONObject res = new JSONObject(out.toString());
        idToken = res.getString("id_token");
        idTokenExpiresAt = now + res.optLong("expires_in", 3600) * 1000L;
        return idToken;
    }

    private static int send(URL url, String method, String type, String body, StringBuilder out) throws Exception {
        HttpURLConnection con = (HttpURLConnection) url.openConnection();
        con.setConnectTimeout(15_000);
        con.setReadTimeout(15_000);
        con.setRequestMethod(method);
        con.setDoOutput(true);
        con.setRequestProperty("Content-Type", type);
        try (OutputStream os = con.getOutputStream()) {
            os.write(body.getBytes(StandardCharsets.UTF_8));
        }
        int code = con.getResponseCode();
        if (out != null && code == 200) {
            try (InputStream is = con.getInputStream(); Scanner s = new Scanner(is, "UTF-8").useDelimiter("\\A")) {
                out.append(s.hasNext() ? s.next() : "");
            }
        }
        con.disconnect();
        return code;
    }
}
