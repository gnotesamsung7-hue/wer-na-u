// Wer na U?: patches the background location plugin (v1.2.26) at build time so that
//  - GPS is only used while you're moving; when still it drops to Wi-Fi/cell location (native/WnuEngine.java)
//  - your location keeps uploading to Firebase even after the app is swiped away
//  - reopening the app never starts a second tracker
const fs = require('fs');
const path = require('path');

const dir = 'node_modules/@capacitor-community/background-geolocation/android/src/main/java/com/equimaps/capacitor_background_geolocation';
const file = path.join(dir, 'BackgroundGeolocationService.java');
let src = fs.readFileSync(file, 'utf8');

if (src.includes('WnuEngine')) { console.log('Plugin already patched'); process.exit(0); }

function replace(from, to, label) {
  if (!src.includes(from)) { console.error(`Patch failed (${label}): plugin code changed. Is the plugin still version 1.2.26?`); process.exit(1); }
  src = src.replace(from, to);
}

// 1. Don't stop tracking when the app's screen is closed; only stop when nothing is being watched.
replace(
`        for (Watcher watcher : watchers) {
            watcher.client.removeLocationUpdates(watcher.locationCallback);
        }
        watchers = new HashSet<Watcher>();
        stopSelf();
        return false;`,
`        if (watchers.isEmpty()) stopSelf();
        return false;`,
'keep running');

// 2. One tracker at a time, keep the service alive on its own, and start with the adaptive engine.
replace(
`            LocationRequest locationRequest = new LocationRequest();
            locationRequest.setMaxWaitTime(1000);
            locationRequest.setInterval(1000);
            locationRequest.setPriority(LocationRequest.PRIORITY_HIGH_ACCURACY);
            locationRequest.setSmallestDisplacement(distanceFilter);`,
`            for (Watcher old : watchers) { old.client.removeLocationUpdates(old.locationCallback); }
            watchers.clear();
            WnuEngine.start(getApplicationContext());
            try {
                BackgroundGeolocationService.this.startService(new Intent(BackgroundGeolocationService.this, BackgroundGeolocationService.class));
            } catch (Exception ignore) {}
            LocationRequest locationRequest = WnuEngine.request(getApplicationContext(), WnuEngine.MODE_ACTIVE);`,
'location request');

// 3. Every fix goes through the engine (power switching + upload), then on to the app as before.
replace(
`                    Location location = locationResult.getLastLocation();`,
`                    Location location = locationResult.getLastLocation();
                    WnuEngine.onLocation(getApplicationContext(), location, client, this);`,
'location callback');

// 4. When sharing is turned off, stop the engine and let the service end.
replace(
`                    if (getNotification() == null) {
                        stopForeground(true);
                    }`,
`                    if (getNotification() == null) {
                        stopForeground(true);
                    }
                    if (watchers.isEmpty()) {
                        WnuEngine.stop(getApplicationContext());
                        BackgroundGeolocationService.this.stopSelf();
                    }`,
'remove watcher');

// 5. Closing the app only ends the service if sharing is already off.
replace(
`            BackgroundGeolocationService.this.stopSelf();
        }`,
`            if (watchers.isEmpty()) BackgroundGeolocationService.this.stopSelf();
        }`,
'stop service');

fs.writeFileSync(file, src);

// 6. One-touch SOS button on the always-on sharing notification.
const pluginFile = path.join(dir, 'BackgroundGeolocation.java');
let plug = fs.readFileSync(pluginFile, 'utf8');
const at = '            backgroundNotification = builder.build();';
if (!plug.includes(at)) { console.error('Patch failed (notification SOS): plugin code changed.'); process.exit(1); }
plug = plug.replace(at, '            WnuSos.addAction(getContext(), builder);\n' + at);
// Methods the app calls for offline SOS, SMS permission and the Bluetooth finder.
const methodsAt = '    @PluginMethod()\n    public void openSettings(';
if (!plug.includes(methodsAt)) { console.error('Patch failed (app methods): plugin code changed.'); process.exit(1); }
plug = plug.replace(methodsAt, `    @PluginMethod()
    public void wnuOfflineSos(PluginCall call) {
        Location loc = null;
        if (call.getDouble("lat") != null && call.getDouble("lng") != null) {
            loc = new Location("app");
            loc.setLatitude(call.getDouble("lat"));
            loc.setLongitude(call.getDouble("lng"));
        }
        JSONObject r = WnuOffline.help(getContext(), WnuEngine.config(getContext()), loc, call.getString("kind", "sos"));
        try { call.resolve(JSObject.fromJSONObject(r)); } catch (Exception e) { call.resolve(); }
    }

    @PluginMethod()
    public void wnuSosStop(PluginCall call) {
        WnuOffline.stop(getContext());
        call.resolve();
    }

    @PluginMethod()
    public void wnuAskSms(PluginCall call) {
        if (!WnuOffline.canText(getContext()) && getActivity() != null) {
            getActivity().requestPermissions(new String[] { "android.permission.SEND_SMS" }, 4712);
        }
        JSObject r = new JSObject();
        r.put("granted", WnuOffline.canText(getContext()));
        call.resolve(r);
    }

    @PluginMethod()
    public void wnuFinder(PluginCall call) {
        WnuBle.setFinder(getContext(), Boolean.TRUE.equals(call.getBoolean("on", false)));
        call.resolve();
    }

    @PluginMethod()
    public void wnuNearby(PluginCall call) {
        JSObject r = new JSObject();
        r.put("listening", WnuBle.listening());
        try { r.put("nearby", JSObject.fromJSONObject(WnuBle.nearby())); } catch (Exception e) { r.put("nearby", new JSObject()); }
        call.resolve(r);
    }

` + methodsAt);
const addAt = '        service.addWatcher(';
if (!plug.includes(addAt)) { console.error('Patch failed (bluetooth permission): plugin code changed.'); process.exit(1); }
plug = plug.replace(addAt, '        WnuBle.askPermission(getActivity());\n' + addAt);
fs.writeFileSync(pluginFile, plug);
const nativeDir = path.join(__dirname, '..', 'native');
for (const f of fs.readdirSync(nativeDir).filter((n) => n.endsWith('.java'))) {
  fs.copyFileSync(path.join(nativeDir, f), path.join(dir, f));
}
console.log('Patched background location plugin: low-power tracking, places, trips, crash detection');
