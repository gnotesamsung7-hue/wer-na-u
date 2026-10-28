package com.equimaps.capacitor_background_geolocation;

// Wer na U? place alerts.
// Uses the location fixes the engine already receives, so geofences cost no extra battery.
// When you cross into or out of a family place, it adds an event under events/<circle>,
// and the cloud function turns that into a push notification for the rest of the family.

import android.content.Context;
import android.content.SharedPreferences;
import android.location.Location;

import org.json.JSONObject;

import java.util.Iterator;

final class WnuPlaces {
    private static final long REFRESH_MS = 15 * 60_000L;
    private static volatile JSONObject fetched;
    private static volatile long fetchedAt;
    private static volatile boolean fetching;

    private WnuPlaces() {}

    static void onFix(Context c, JSONObject cfg, Location loc, long now) {
        refreshIfOld(cfg, now);
        JSONObject places = fetched;
        long cfgAt = cfg.optLong("placesAt", 0);
        if (cfg.has("places") && (places == null || cfgAt > fetchedAt)) places = cfg.optJSONObject("places");
        if (places == null) return;

        SharedPreferences state = c.getSharedPreferences("wnu_places", Context.MODE_PRIVATE);
        SharedPreferences.Editor edit = state.edit();
        float acc = loc.hasAccuracy() ? loc.getAccuracy() : 100f;

        Iterator<String> keys = places.keys();
        while (keys.hasNext()) {
            String pid = keys.next();
            JSONObject p = places.optJSONObject(pid);
            if (p == null) continue;
            double radius = p.optDouble("radius", 150);
            if (acc > Math.max(150, radius)) continue; // too fuzzy to judge this one

            float[] d = new float[1];
            Location.distanceBetween(loc.getLatitude(), loc.getLongitude(), p.optDouble("lat"), p.optDouble("lng"), d);
            String key = "in_" + pid;
            String before = state.getString(key, null);
            String now_ = null;
            if (d[0] <= radius) now_ = "1";
            else if (d[0] > radius + Math.max(50, acc * 0.5)) now_ = "0"; // a little margin so it doesn't flicker
            if (now_ == null || now_.equals(before)) continue;

            edit.putString(key, now_);
            if (before == null) continue; // first look at this place: just remember, no alert

            // Each place chooses what to alert on (arrive, leave) and for whom.
            boolean arriving = now_.equals("1");
            if (arriving && !p.optBoolean("arrive", true)) continue;
            if (!arriving && !p.optBoolean("leave", true)) continue;
            JSONObject people = p.optJSONObject("people");
            if (people != null && people.length() > 0 && !people.optBoolean(cfg.optString("uid"), false)) continue;

            try {
                JSONObject ev = new JSONObject();
                ev.put("uid", cfg.getString("uid"));
                ev.put("name", cfg.optString("name", ""));
                ev.put("type", now_.equals("1") ? "arrive" : "leave");
                ev.put("place", p.optString("name", "a place"));
                ev.put("kind", p.optString("kind", "other"));
                ev.put("pid", pid);
                ev.put("ts", WnuEngine.serverTime());
                WnuEngine.post(cfg, "events/" + cfg.getString("cid"), ev);
            } catch (Exception ignore) {}
        }
        edit.apply();
    }

    private static void refreshIfOld(JSONObject cfg, long now) {
        if (fetching || now - fetchedAt < REFRESH_MS) return;
        fetching = true;
        WnuEngine.background(() -> {
            try {
                String raw = WnuEngine.get(cfg, "circles/" + cfg.getString("cid") + "/places");
                if (raw != null) {
                    fetched = raw.equals("null") ? new JSONObject() : new JSONObject(raw);
                    fetchedAt = System.currentTimeMillis();
                } else {
                    fetchedAt = System.currentTimeMillis() - REFRESH_MS + 120_000L; // try again in 2 min
                }
            } catch (Exception ignore) {
            } finally {
                fetching = false;
            }
        });
    }
}
