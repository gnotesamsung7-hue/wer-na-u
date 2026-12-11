package com.equimaps.capacitor_background_geolocation;

// Wer na U? nearby network over Bluetooth Low Energy.
//
// Every phone with the app (and this option on) does two cheap things in the background:
//  1. Broadcasts a short anonymous ID over BLE. The ID changes every 15 minutes and is derived
//     from a secret only your family circle knows, so strangers can't tell whose phone it is or
//     follow it from one 15-minute window to the next.
//  2. Listens for other phones' IDs in low-power mode.
// When it hears:
//   - a family member: it records "seen near <my phone>" with this phone's location, so the family
//     can still find a phone that has no data or no GPS fix, as long as it's within Bluetooth range
//     (roughly 10 to 50 m) of another family phone.
//   - anyone else's ID: it can anonymously drop a rough (about 100 m) location under that ID.
//     Only that person's family can work out which IDs are theirs and look them up.
// Broadcast payload (manufacturer data, test company ID 0xFFFF): "WN", a flag byte, 16-byte ID.
// Flag 1 = normal, 2 = this phone sent an SOS but has no internet: any Wer na U? phone that hears it
// and has internet passes the SOS on (family phones directly, other people's phones through the
// cloud function that matches the ID to its family).
// The finder screen reads the signal strength of family phones heard here (no internet needed).

import android.app.Activity;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothManager;
import android.bluetooth.le.AdvertiseCallback;
import android.bluetooth.le.AdvertiseData;
import android.bluetooth.le.AdvertiseSettings;
import android.bluetooth.le.BluetoothLeAdvertiser;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.content.pm.PackageManager;
import android.location.Location;
import android.os.Build;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

final class WnuBle {
    private static final int COMPANY_ID = 0xFFFF; // reserved by the Bluetooth SIG for testing / non-commercial use
    private static final byte[] PREFIX = { 'W', 'N', 1 };
    private static final long EPOCH_MS = 15 * 60_000L;
    private static final long REPORT_EVERY_MS = 10 * 60_000L;
    private static final long SOS_RELAY_EVERY_MS = 2 * 60_000L;
    private static final byte FLAG_SOS = 2;

    private static volatile long sosUntil;
    private static volatile boolean advertisedSos, finder;
    private static final Map<String, double[]> heard = Collections.synchronizedMap(new HashMap<>()); // uid -> {smoothed rssi, last seen}

    private static boolean advertising, scanning;
    private static long advertisedEpoch = -1;
    private static BluetoothLeAdvertiser advertiser;
    private static BluetoothLeScanner scanner;
    private static Context app;
    private static volatile JSONObject cfg;
    private static final Map<String, Long> lastReported = Collections.synchronizedMap(new HashMap<>());
    private static volatile Map<String, String> familyTokens = new HashMap<>(); // token hex -> uid
    private static long familyTokensEpoch = -1;
    private static String familyTokensFor = "";

    private WnuBle() {}

    /* ---------- permissions (asked when sharing starts, only if the option is on) ---------- */

    static void askPermission(Activity a) {
        try {
            if (a == null || Build.VERSION.SDK_INT < 31) return;
            JSONObject c = WnuEngine.config(a.getApplicationContext());
            if (c == null || !c.optBoolean("ble", false) || hasPermission(a)) return;
            a.requestPermissions(new String[] { "android.permission.BLUETOOTH_SCAN", "android.permission.BLUETOOTH_ADVERTISE" }, 4711);
        } catch (Exception ignore) {}
    }

    private static boolean hasPermission(Context c) {
        if (Build.VERSION.SDK_INT < 31) return true; // older Android: covered by location permission
        return c.checkSelfPermission("android.permission.BLUETOOTH_SCAN") == PackageManager.PERMISSION_GRANTED
                && c.checkSelfPermission("android.permission.BLUETOOTH_ADVERTISE") == PackageManager.PERMISSION_GRANTED;
    }

    /* ---------- called on every location fix ---------- */

    static void sync(Context c, JSONObject config) {
        app = c.getApplicationContext();
        cfg = config;
        boolean want = config.optBoolean("sharing", true) && config.optBoolean("ble", false)
                && !config.optString("bleKey", "").isEmpty() && hasPermission(app);
        BluetoothAdapter adapter = adapter(app);
        if (!want || adapter == null || !adapter.isEnabled()) { stop(); return; }

        long epoch = System.currentTimeMillis() / EPOCH_MS;
        if (!advertising || epoch != advertisedEpoch || advertisedSos != sosOn()) startAdvertising(adapter, config, epoch);
        if (!scanning) startScanning(adapter);
        refreshFamilyTokens(config, epoch);
    }

    static void stop() {
        try { if (advertiser != null && advertising) advertiser.stopAdvertising(ADVERTISE); } catch (Exception ignore) {}
        try { if (scanner != null && scanning) scanner.stopScan(SCAN); } catch (Exception ignore) {}
        advertising = false;
        scanning = false;
        advertisedEpoch = -1;
    }

    /* ---------- SOS without internet ---------- */

    static boolean startSos(Context c, long untilMs) {
        sosUntil = untilMs;
        JSONObject config = WnuEngine.config(c);
        if (config == null) return false;
        sync(c, config);
        return advertising && advertisedSos;
    }

    static void stopSos(Context c) {
        sosUntil = 0;
        JSONObject config = WnuEngine.config(c);
        if (config != null) sync(c, config);
    }

    private static boolean sosOn() { return System.currentTimeMillis() < sosUntil; }

    /* ---------- finder (family phones in Bluetooth range) ---------- */

    static void setFinder(Context c, boolean on) {
        finder = on;
        try { if (scanner != null && scanning) scanner.stopScan(SCAN); } catch (Exception ignore) {}
        scanning = false;
        JSONObject config = WnuEngine.config(c);
        if (config != null) sync(c, config);
    }

    static boolean listening() { return scanning; }

    // uid -> {"rssi": smoothed signal, "ago": ms since last heard}
    static JSONObject nearby() {
        JSONObject out = new JSONObject();
        long now = System.currentTimeMillis();
        synchronized (heard) {
            for (Map.Entry<String, double[]> e : heard.entrySet()) {
                if (now - e.getValue()[1] > 60_000) continue;
                try {
                    JSONObject o = new JSONObject();
                    o.put("rssi", Math.round(e.getValue()[0]));
                    o.put("ago", now - (long) e.getValue()[1]);
                    out.put(e.getKey(), o);
                } catch (Exception ignore) {}
            }
        }
        return out;
    }

    private static BluetoothAdapter adapter(Context c) {
        BluetoothManager bm = (BluetoothManager) c.getSystemService(Context.BLUETOOTH_SERVICE);
        return bm == null ? null : bm.getAdapter();
    }

    /* ---------- broadcasting ---------- */

    private static final AdvertiseCallback ADVERTISE = new AdvertiseCallback() {
        @Override public void onStartFailure(int errorCode) { advertising = false; advertisedEpoch = -1; }
    };

    private static void startAdvertising(BluetoothAdapter adapter, JSONObject config, long epoch) {
        try {
            advertiser = adapter.getBluetoothLeAdvertiser();
            if (advertiser == null) return; // this phone can't broadcast; it can still listen
            if (advertising) advertiser.stopAdvertising(ADVERTISE);
            byte[] token = token(config.getString("bleKey"), config.getString("uid"), epoch);
            byte[] payload = new byte[PREFIX.length + token.length];
            System.arraycopy(PREFIX, 0, payload, 0, PREFIX.length);
            boolean sos = sosOn();
            if (sos) payload[2] = FLAG_SOS;
            System.arraycopy(token, 0, payload, PREFIX.length, token.length);
            AdvertiseSettings settings = new AdvertiseSettings.Builder()
                    .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_POWER)   // about once a second
                    .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
                    .setConnectable(false)
                    .build();
            AdvertiseData data = new AdvertiseData.Builder()
                    .setIncludeDeviceName(false)
                    .setIncludeTxPowerLevel(false)
                    .addManufacturerData(COMPANY_ID, payload)
                    .build();
            advertiser.startAdvertising(settings, data, ADVERTISE);
            advertising = true;
            advertisedEpoch = epoch;
            advertisedSos = sos;
        } catch (Exception e) {
            advertising = false;
        }
    }

    /* ---------- listening ---------- */

    private static final ScanCallback SCAN = new ScanCallback() {
        @Override public void onScanResult(int type, ScanResult r) { handle(r); }
        @Override public void onBatchScanResults(List<ScanResult> results) { for (ScanResult r : results) handle(r); }
        @Override public void onScanFailed(int errorCode) { scanning = false; }
    };

    private static void startScanning(BluetoothAdapter adapter) {
        try {
            scanner = adapter.getBluetoothLeScanner();
            if (scanner == null) return;
            byte[] mask = new byte[] { (byte) 0xFF, (byte) 0xFF, 0 }; // any flag
            List<ScanFilter> filters = new ArrayList<>();
            filters.add(new ScanFilter.Builder().setManufacturerData(COMPANY_ID, PREFIX, mask).build());
            ScanSettings settings = new ScanSettings.Builder()
                    .setScanMode(finder ? ScanSettings.SCAN_MODE_LOW_LATENCY : ScanSettings.SCAN_MODE_LOW_POWER)
                    .setReportDelay(0)
                    .build();
            scanner.startScan(filters, settings, SCAN);
            scanning = true;
        } catch (Exception e) {
            scanning = false;
        }
    }

    private static void handle(ScanResult r) {
        try {
            JSONObject c = cfg;
            if (c == null || r.getScanRecord() == null) return;
            byte[] d = r.getScanRecord().getManufacturerSpecificData(COMPANY_ID);
            if (d == null || d.length < PREFIX.length + 16 || d[0] != 'W' || d[1] != 'N') return;
            StringBuilder hex = new StringBuilder();
            for (int i = PREFIX.length; i < PREFIX.length + 16; i++) hex.append(String.format("%02x", d[i]));
            String tok = hex.toString();
            boolean sos = d[2] == FLAG_SOS;
            long now = System.currentTimeMillis();
            String member = familyTokens.get(tok);

            // Remember how strong each family phone's signal is, for the finder (works offline).
            if (member != null && !member.equals(c.optString("uid"))) {
                synchronized (heard) {
                    double[] h = heard.get(member);
                    double rssi = r.getRssi();
                    if (h == null || now - h[1] > 10_000) heard.put(member, new double[] { rssi, now });
                    else { h[0] = h[0] * 0.7 + rssi * 0.3; h[1] = now; }
                }
            }

            String key = (sos ? "sos:" : "") + tok;
            Long last = lastReported.get(key);
            if (last != null && now - last < (sos ? SOS_RELAY_EVERY_MS : REPORT_EVERY_MS)) return;
            Location here = WnuEngine.lastFix();
            if (here == null || now - here.getTime() > 30 * 60_000L) return; // we don't know where we are either
            lastReported.put(key, now);
            if (lastReported.size() > 500) lastReported.clear();

            if (member != null && sos && !member.equals(c.optString("uid"))) {
                // A family member's phone is asking for help and has no internet: send their SOS for them.
                JSONObject s = new JSONObject();
                s.put("uid", member);
                s.put("name", c.optJSONObject("names") != null ? c.optJSONObject("names").optString(member, "") : "");
                s.put("type", "sos");
                s.put("active", true);
                s.put("relayed", true);
                s.put("relayedBy", c.optString("name", ""));
                s.put("lat", here.getLatitude());
                s.put("lng", here.getLongitude());
                s.put("ts", WnuEngine.serverTime());
                WnuEngine.put(c, "sos/" + c.getString("cid") + "/ble_" + member + "_" + tok.substring(0, 8), s);
            }
            if (member != null) {
                if (member.equals(c.optString("uid"))) return;
                JSONObject seen = new JSONObject();
                seen.put("by", c.getString("uid"));
                seen.put("byName", c.optString("name", ""));
                seen.put("lat", here.getLatitude());
                seen.put("lng", here.getLongitude());
                seen.put("rssi", r.getRssi());
                seen.put("ts", WnuEngine.serverTime());
                WnuEngine.put(c, "nearby/" + c.getString("cid") + "/" + member, seen);
            } else if (c.optBoolean("relay", true)) {
                // A stranger's phone: leave a rough, anonymous location under their rotating ID.
                // For an SOS, a closer location (about 10 m) helps the family find them.
                double round = sos ? 10000 : 1000;
                JSONObject s = new JSONObject();
                s.put("lat", Math.round(here.getLatitude() * round) / round);
                s.put("lng", Math.round(here.getLongitude() * round) / round);
                if (sos) s.put("sos", true);
                s.put("ts", WnuEngine.serverTime());
                WnuEngine.post(c, "sightings/" + tok, s);
            }
        } catch (Exception ignore) {}
    }

    /* ---------- IDs ---------- */

    // Recognise family members' IDs for this 15-minute window and the one before (clocks drift).
    private static void refreshFamilyTokens(JSONObject config, long epoch) {
        try {
            JSONArray members = config.optJSONArray("members");
            String key = config.getString("bleKey");
            String sig = key + "|" + (members == null ? "" : members.toString());
            if (epoch == familyTokensEpoch && sig.equals(familyTokensFor)) return;
            Map<String, String> next = new HashMap<>();
            if (members != null) {
                for (int i = 0; i < members.length(); i++) {
                    String uid = members.getString(i);
                    for (long e = epoch - 1; e <= epoch; e++) next.put(hex(token(key, uid, e)), uid);
                }
            }
            familyTokens = next;
            familyTokensEpoch = epoch;
            familyTokensFor = sig;
        } catch (Exception ignore) {}
    }

    // First 16 bytes of HMAC-SHA256(circle key, "<uid>:<15-minute window>").
    static byte[] token(String keyB64, String uid, long epoch) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(Base64.decode(keyB64, Base64.DEFAULT), "HmacSHA256"));
        byte[] full = mac.doFinal((uid + ":" + epoch).getBytes(StandardCharsets.UTF_8));
        byte[] out = new byte[16];
        System.arraycopy(full, 0, out, 0, 16);
        return out;
    }

    private static String hex(byte[] b) {
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(String.format("%02x", x));
        return s.toString();
    }
}
