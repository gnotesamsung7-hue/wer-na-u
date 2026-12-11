# Notes

- Package name: `com.markdave.wernau`. Do not change it (installed copies would need removing).
- Version: `const VERSION` in `www/app.js`. Android versionCode = GitHub run number.
- Signing: fixed release key from GitHub Secrets (`KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`). Key file is kept off the repo. Debug fallback if the secrets are missing.
- Download link (QR): https://github.com/gnotesamsung7-hue/wer-na-u/releases/download/latest/wer-na-u.apk — needs the repo to be public. A private repo gives 404.
- Native code lives in `native/`, copied into the background-geolocation plugin (v1.2.26, pinned) by `scripts/patch-plugin.js`.
- Bluetooth payload: "WN", flag (1 normal, 2 SOS without internet), 16-byte rotating ID = HMAC-SHA256(circle bleKey, "uid:15-minute window"). Same formula in WnuBle.java, app.js and functions/index.js.
- Relayed SOS records: `sos/<circle>/ble_<uid>_<id8>`; the app shows one banner per person.
- Auto SMS needs the SEND_SMS permission (fine for this APK; Google Play restricts it).
- Not tested on a real phone yet (as of 1.5.0): auto SMS, Bluetooth SOS relay, finder signal levels.
