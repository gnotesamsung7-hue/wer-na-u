package com.equimaps.capacitor_background_geolocation;

// Wer na U? driving reports and crash detection.
//
// Trips: a trip starts after two fixes faster than ~22 km/h and ends after 4 minutes without
// moving (so EDSA traffic doesn't split a trip). While driving, GPS runs every 3 s and we count:
//   hard braking (slowing faster than 3.4 m/s2), rapid acceleration (> 3.0 m/s2),
//   speeding (over the family's limit, default 80 km/h), and the phone being unlocked while moving.
// Finished trips go to trips/<circle>/<uid>.
//
// Crash detection runs only during a trip: the accelerometer watches for a jolt over 4 g.
// If the car was going over ~25 km/h and GPS then shows it stopped within 25 s, we show an
// "Are you okay?" alert. Nobody answers within 30 s -> an SOS goes to the family.

import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.location.Location;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;

import org.json.JSONObject;

final class WnuDrive {
    private static final float START_SPEED = 6f;      // m/s, about 22 km/h
    private static final float CREEP_SPEED = 1.5f;    // m/s, still inching forward in traffic
    private static final long END_AFTER_MS = 4 * 60_000L;
    private static final float CRASH_G = 4.0f;
    private static final float CRASH_MIN_SPEED = 7f;  // m/s, about 25 km/h
    private static final long CRASH_CONFIRM_MS = 25_000L;
    private static final long CRASH_COUNTDOWN_MS = 30_000L;
    private static final int CRASH_NOTIFICATION_ID = 28352;
    private static final String ACTION_OK = "com.markdave.wernau.CRASH_OK";
    private static final String ACTION_HELP = "com.markdave.wernau.CRASH_HELP";

    private static boolean inTrip;
    private static int fastCount;
    private static long tripStart, lastCreepAt, prevAt;
    private static double distM, speedSum;
    private static int speedN, hardBrakes, rapidAccel, speedingEvents, phoneEvents;
    private static long speedingMs, phoneMs, lastBrakeAt, lastAccelAt, lastPhoneAt;
    private static boolean wasSpeeding, wasPhone, prevHasSpeed;
    private static float maxSpeed, prevSpeed, lastSpeed;
    private static Location prev;

    private static SensorManager sensors;
    private static volatile long impactAt;
    private static volatile float impactSpeed;
    private static final SensorEventListener JOLT = new SensorEventListener() {
        @Override public void onSensorChanged(SensorEvent e) {
            float x = e.values[0], y = e.values[1], z = e.values[2];
            float g = (float) Math.sqrt(x * x + y * y + z * z) / SensorManager.GRAVITY_EARTH;
            if (g >= CRASH_G && impactAt == 0) { impactAt = System.currentTimeMillis(); impactSpeed = lastSpeed; }
        }
        @Override public void onAccuracyChanged(Sensor s, int a) {}
    };

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static Runnable pendingCrash;
    private static BroadcastReceiver crashReceiver;

    private WnuDrive() {}

    static boolean inTrip() { return inTrip; }

    static void onFix(Context c, JSONObject cfg, Location loc, float speed, long now, boolean saver) {
        lastSpeed = speed;
        if (saver) { // no GPS in battery saver, so no reliable speeds: skip trips
            if (inTrip) endTrip(c, cfg, now);
            fastCount = 0;
            remember(loc, now);
            return;
        }
        if (!inTrip) {
            fastCount = speed > START_SPEED ? fastCount + 1 : 0;
            if (fastCount >= 2) startTrip(c, now);
            else { remember(loc, now); return; }
        }

        if (speed > CREEP_SPEED) lastCreepAt = now;
        long dtMs = prev == null ? 0 : Math.min(now - prevAt, 10_000);
        if (prev != null && loc.getAccuracy() < 50) distM += prev.distanceTo(loc);
        if (speed > maxSpeed) maxSpeed = speed;
        if (speed > CREEP_SPEED) { speedSum += speed; speedN++; }

        if (prev != null && loc.hasSpeed() && prevHasSpeed) {
            float dt = (now - prevAt) / 1000f;
            if (dt > 0.5f && dt <= 5f) {
                float a = (loc.getSpeed() - prevSpeed) / dt;
                if (a < -3.4f && now - lastBrakeAt > 10_000) { hardBrakes++; lastBrakeAt = now; }
                if (a > 3.0f && now - lastAccelAt > 10_000) { rapidAccel++; lastAccelAt = now; }
            }
        }

        float limit = (float) cfg.optDouble("speedLimitKmh", 80) / 3.6f;
        boolean speeding = speed > limit;
        if (speeding) { speedingMs += dtMs; if (!wasSpeeding) speedingEvents++; }
        wasSpeeding = speeding;

        boolean phone = speed > 4f && phoneInUse(c);
        if (phone) {
            phoneMs += dtMs;
            if (!wasPhone && now - lastPhoneAt > 60_000) phoneEvents++;
            lastPhoneAt = now;
        }
        wasPhone = phone;

        checkCrash(c, cfg, loc, speed, now);
        remember(loc, now);
        if (now - lastCreepAt > END_AFTER_MS) endTrip(c, cfg, now);
    }

    private static void remember(Location loc, long now) {
        prev = loc; prevAt = now; prevSpeed = loc.getSpeed(); prevHasSpeed = loc.hasSpeed();
    }

    private static void startTrip(Context c, long now) {
        inTrip = true;
        tripStart = now; lastCreepAt = now;
        distM = 0; speedSum = 0; speedN = 0; maxSpeed = 0;
        hardBrakes = 0; rapidAccel = 0; speedingEvents = 0; phoneEvents = 0;
        speedingMs = 0; phoneMs = 0; wasSpeeding = false; wasPhone = false;
        lastBrakeAt = 0; lastAccelAt = 0; lastPhoneAt = 0;
        startSensor(c);
    }

    private static void endTrip(Context c, JSONObject cfg, long now) {
        inTrip = false;
        fastCount = 0;
        stopSensor();
        if (distM < 500) return; // too short to count as a drive
        int score = 100 - 6 * hardBrakes - 4 * rapidAccel - 8 * phoneEvents
                - (int) Math.min(30, speedingMs / 60_000L * 3);
        score = Math.max(0, Math.min(100, score));
        try {
            JSONObject t = new JSONObject();
            t.put("start", tripStart);
            t.put("end", lastCreepAt);
            t.put("km", Math.round(distM / 100.0) / 10.0);
            t.put("maxKmh", Math.round(maxSpeed * 3.6));
            t.put("avgKmh", speedN == 0 ? 0 : Math.round(speedSum / speedN * 3.6));
            t.put("hardBrakes", hardBrakes);
            t.put("rapidAccel", rapidAccel);
            t.put("speeding", speedingEvents);
            t.put("speedingMin", Math.round(speedingMs / 60_000.0));
            t.put("phoneUse", phoneEvents);
            t.put("score", score);
            WnuEngine.post(cfg, "trips/" + cfg.getString("cid") + "/" + cfg.getString("uid"), t);
        } catch (Exception ignore) {}
    }

    private static boolean phoneInUse(Context c) {
        try {
            PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
            KeyguardManager km = (KeyguardManager) c.getSystemService(Context.KEYGUARD_SERVICE);
            boolean screenOn = Build.VERSION.SDK_INT >= 20 ? pm.isInteractive() : pm.isScreenOn();
            return screenOn && !km.isKeyguardLocked();
        } catch (Exception e) {
            return false;
        }
    }

    /* ---------------- Crash detection ---------------- */

    private static void startSensor(Context c) {
        try {
            sensors = (SensorManager) c.getSystemService(Context.SENSOR_SERVICE);
            Sensor acc = sensors == null ? null : sensors.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
            if (acc != null) sensors.registerListener(JOLT, acc, SensorManager.SENSOR_DELAY_GAME);
        } catch (Exception ignore) {}
        impactAt = 0;
    }

    private static void stopSensor() {
        try { if (sensors != null) sensors.unregisterListener(JOLT); } catch (Exception ignore) {}
        impactAt = 0;
    }

    private static void checkCrash(Context c, JSONObject cfg, Location loc, float speed, long now) {
        long at = impactAt;
        if (at == 0) return;
        if (impactSpeed < CRASH_MIN_SPEED || now - at > CRASH_CONFIRM_MS) { impactAt = 0; return; } // a bump or a dropped phone
        if (speed < 2f) {
            impactAt = 0;
            askAreYouOk(c.getApplicationContext(), cfg, loc);
        }
    }

    private static void askAreYouOk(Context c, JSONObject cfg, Location loc) {
        if (pendingCrash != null) return;
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel("crash") == null) {
            NotificationChannel ch = new NotificationChannel("crash", "Crash detection", NotificationManager.IMPORTANCE_HIGH);
            ch.setDescription("Asks if you're okay after a possible crash");
            ch.enableVibration(true);
            ch.setVibrationPattern(new long[] { 0, 600, 300, 600, 300, 600 });
            nm.createNotificationChannel(ch);
        }

        crashReceiver = new BroadcastReceiver() {
            @Override public void onReceive(Context ctx, Intent intent) {
                if (ACTION_HELP.equals(intent.getAction())) sendCrashSos(c, cfg, loc, nm);
                else cancelCrash(c, nm);
            }
        };
        IntentFilter f = new IntentFilter();
        f.addAction(ACTION_OK);
        f.addAction(ACTION_HELP);
        if (Build.VERSION.SDK_INT >= 33) c.registerReceiver(crashReceiver, f, 4 /* RECEIVER_NOT_EXPORTED */);
        else c.registerReceiver(crashReceiver, f);

        nm.notify(CRASH_NOTIFICATION_ID, build(c, "Possible crash detected",
                "Are you okay? Your family will be alerted in 30 seconds.", true));
        pendingCrash = () -> sendCrashSos(c, cfg, loc, nm);
        MAIN.postDelayed(pendingCrash, CRASH_COUNTDOWN_MS);
    }

    private static Notification build(Context c, String title, String text, boolean ask) {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(c, "crash") : new Notification.Builder(c);
        int icon = c.getResources().getIdentifier("ic_stat_notify", "drawable", c.getPackageName());
        b.setSmallIcon(icon != 0 ? icon : android.R.drawable.stat_sys_warning)
                .setContentTitle(title)
                .setContentText(text)
                .setCategory(Notification.CATEGORY_ALARM)
                .setAutoCancel(!ask)
                .setOngoing(ask);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_MAX).setVibrate(new long[] { 0, 600, 300, 600 });
        Intent open = c.getPackageManager().getLaunchIntentForPackage(c.getPackageName());
        if (open != null) b.setContentIntent(PendingIntent.getActivity(c, 10, open, flags()));
        if (ask) {
            b.addAction(new Notification.Action.Builder(0, "I'm okay", broadcast(c, ACTION_OK, 11)).build());
            b.addAction(new Notification.Action.Builder(0, "Send help now", broadcast(c, ACTION_HELP, 12)).build());
        }
        return b.build();
    }

    private static PendingIntent broadcast(Context c, String action, int code) {
        Intent i = new Intent(action).setPackage(c.getPackageName());
        return PendingIntent.getBroadcast(c, code, i, flags());
    }

    private static int flags() {
        return Build.VERSION.SDK_INT >= 23
                ? PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
                : PendingIntent.FLAG_UPDATE_CURRENT;
    }

    private static void cleanup(Context c) {
        if (pendingCrash != null) MAIN.removeCallbacks(pendingCrash);
        pendingCrash = null;
        try { if (crashReceiver != null) c.unregisterReceiver(crashReceiver); } catch (Exception ignore) {}
        crashReceiver = null;
    }

    private static void cancelCrash(Context c, NotificationManager nm) {
        cleanup(c);
        nm.cancel(CRASH_NOTIFICATION_ID);
    }

    private static void sendCrashSos(Context c, JSONObject cfg, Location loc, NotificationManager nm) {
        if (pendingCrash == null) return; // already handled
        cleanup(c);
        try {
            JSONObject sos = new JSONObject();
            sos.put("uid", cfg.getString("uid"));
            sos.put("name", cfg.optString("name", ""));
            sos.put("type", "crash");
            sos.put("active", true);
            sos.put("lat", loc.getLatitude());
            sos.put("lng", loc.getLongitude());
            sos.put("ts", WnuEngine.serverTime());
            WnuEngine.post(cfg, "sos/" + cfg.getString("cid"), sos);
            WnuOffline.help(c, cfg, loc, "crash");
        } catch (Exception ignore) {}
        nm.notify(CRASH_NOTIFICATION_ID, build(c, "Your family has been alerted",
                "They can see where you are. Open Wer na U? to cancel the SOS.", false));
    }
}
