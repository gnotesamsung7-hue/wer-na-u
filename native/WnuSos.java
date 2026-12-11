package com.equimaps.capacitor_background_geolocation;

// Wer na U? one-touch SOS from the notification shade.
// The "Wer na U? is sharing" notification gets an "SOS" button that works even when the app
// is closed. Tapping it shows "Sending SOS in 5 seconds" with a Cancel button (so a stray tap
// in a pocket can be undone), then sends the SOS with your last location.

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.location.Location;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONObject;

final class WnuSos {
    private static final String ACTION_SOS = "com.markdave.wernau.SOS_NOW";
    private static final String ACTION_CANCEL = "com.markdave.wernau.SOS_CANCEL";
    private static final String ACTION_SEND = "com.markdave.wernau.SOS_SEND";
    private static final int NOTIFICATION_ID = 28353;
    private static final long COUNTDOWN_MS = 5_000L;

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static BroadcastReceiver receiver;
    private static Runnable pending;

    private WnuSos() {}

    // Called while the app builds its sharing notification.
    static void addAction(Context ctx, Notification.Builder b) {
        Context c = ctx.getApplicationContext();
        register(c);
        b.addAction(new Notification.Action.Builder(0, "SOS: alert my family", intent(c, ACTION_SOS, 21)).build());
    }

    private static synchronized void register(Context c) {
        if (receiver != null) return;
        receiver = new BroadcastReceiver() {
            @Override public void onReceive(Context x, Intent i) {
                String a = i.getAction();
                if (ACTION_SOS.equals(a)) startCountdown(c);
                else if (ACTION_SEND.equals(a)) send(c);
                else if (ACTION_CANCEL.equals(a)) cancel(c);
            }
        };
        IntentFilter f = new IntentFilter();
        f.addAction(ACTION_SOS);
        f.addAction(ACTION_SEND);
        f.addAction(ACTION_CANCEL);
        if (Build.VERSION.SDK_INT >= 33) c.registerReceiver(receiver, f, 4 /* RECEIVER_NOT_EXPORTED */);
        else c.registerReceiver(receiver, f);
    }

    private static void startCountdown(Context c) {
        if (pending != null) return;
        // Close the notification shade so the countdown heads-up is visible.
        if (Build.VERSION.SDK_INT < 31) {
            try { c.sendBroadcast(new Intent(Intent.ACTION_CLOSE_SYSTEM_DIALOGS)); } catch (Exception ignore) {}
        }
        show(c, "Sending SOS in 5 seconds", "Your family will get an alert and your location. Tap Cancel if this was a mistake.", true);
        pending = () -> send(c);
        MAIN.postDelayed(pending, COUNTDOWN_MS);
    }

    private static void cancel(Context c) {
        if (pending != null) MAIN.removeCallbacks(pending);
        pending = null;
        manager(c).cancel(NOTIFICATION_ID);
    }

    private static void send(Context c) {
        if (pending == null) return; // already sent or cancelled
        MAIN.removeCallbacks(pending);
        pending = null;
        JSONObject cfg = WnuEngine.config(c);
        if (cfg == null) { manager(c).cancel(NOTIFICATION_ID); return; }
        try {
            JSONObject sos = new JSONObject();
            sos.put("uid", cfg.getString("uid"));
            sos.put("name", cfg.optString("name", ""));
            sos.put("type", "sos");
            sos.put("active", true);
            Location fix = WnuEngine.lastFix();
            if (fix != null) { sos.put("lat", fix.getLatitude()); sos.put("lng", fix.getLongitude()); }
            sos.put("ts", WnuEngine.serverTime());
            WnuEngine.post(cfg, "sos/" + cfg.getString("cid"), sos);
            JSONObject r = WnuOffline.help(c, cfg, fix, "sos");
            if (r.optBoolean("offline")) {
                show(c, "No internet: SOS will send when signal returns",
                        (r.optBoolean("sms") ? "A text with your location was sent to your emergency number. " : "")
                        + (r.optBoolean("ble") ? "Wer na U? phones nearby will pass it on over Bluetooth." : ""), false);
                return;
            }
        } catch (Exception ignore) {}
        show(c, "SOS sent to your family", "They can see where you are. Open Wer na U? to cancel it or call 911.", false);
    }

    private static void show(Context c, String title, String text, boolean countdown) {
        NotificationManager nm = manager(c);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel("sos") == null) {
            NotificationChannel ch = new NotificationChannel("sos", "SOS and crash alerts", NotificationManager.IMPORTANCE_HIGH);
            ch.enableVibration(true);
            nm.createNotificationChannel(ch);
        }
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(c, "sos") : new Notification.Builder(c);
        int icon = c.getResources().getIdentifier("ic_stat_notify", "drawable", c.getPackageName());
        b.setSmallIcon(icon != 0 ? icon : android.R.drawable.stat_sys_warning)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setCategory(Notification.CATEGORY_ALARM)
                .setColor(0xFFC92A2A)
                .setAutoCancel(!countdown)
                .setOngoing(countdown);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_MAX).setVibrate(new long[] { 0, 400, 200, 400 });
        if (countdown) {
            if (Build.VERSION.SDK_INT >= 24) {
                b.setUsesChronometer(true).setChronometerCountDown(true).setWhen(System.currentTimeMillis() + COUNTDOWN_MS);
            }
            b.addAction(new Notification.Action.Builder(0, "Cancel", intent(c, ACTION_CANCEL, 22)).build());
            b.addAction(new Notification.Action.Builder(0, "Send now", intent(c, ACTION_SEND, 23)).build());
        }
        Intent open = c.getPackageManager().getLaunchIntentForPackage(c.getPackageName());
        if (open != null) b.setContentIntent(PendingIntent.getActivity(c, 24, open, flags()));
        nm.notify(NOTIFICATION_ID, b.build());
    }

    private static NotificationManager manager(Context c) {
        return (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
    }

    private static PendingIntent intent(Context c, String action, int code) {
        return PendingIntent.getBroadcast(c, code, new Intent(action).setPackage(c.getPackageName()), flags());
    }

    private static int flags() {
        return Build.VERSION.SDK_INT >= 23
                ? PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
                : PendingIntent.FLAG_UPDATE_CURRENT;
    }
}
