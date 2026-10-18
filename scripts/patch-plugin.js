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
fs.copyFileSync(path.join(__dirname, '..', 'native', 'WnuEngine.java'), path.join(dir, 'WnuEngine.java'));
console.log('Patched background location plugin: adaptive low-power tracking + native upload');
