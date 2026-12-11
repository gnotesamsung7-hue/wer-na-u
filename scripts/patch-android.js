// Prepares the generated Android project. Runs in GitHub Actions after `npx cap add android`.
//  - permissions, app icon, splash screen, notification icon
//  - push notifications when google-services.json is in the repo
const fs = require('fs');
const path = require('path');

const app = 'android/app';
const manifestFile = `${app}/src/main/AndroidManifest.xml`;
let xml = fs.readFileSync(manifestFile, 'utf8');

// 1. Permissions
const perms = [
  'android.permission.ACCESS_COARSE_LOCATION',
  'android.permission.ACCESS_FINE_LOCATION',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_LOCATION',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.VIBRATE',
  'android.permission.WAKE_LOCK',
  'android.permission.BLUETOOTH_SCAN',
  'android.permission.BLUETOOTH_ADVERTISE',
  'android.permission.SEND_SMS'
];
const missing = perms.filter((p) => !xml.includes(`"${p}"`));
if (missing.length) {
  xml = xml.replace('</manifest>', missing.map((p) => `    <uses-permission android:name="${p}" />`).join('\n') + '\n</manifest>');
}
// Bluetooth on Android 11 and older
if (!xml.includes('"android.permission.BLUETOOTH"')) {
  xml = xml.replace('</manifest>', `    <uses-permission android:name="android.permission.BLUETOOTH" android:maxSdkVersion="30" />
    <uses-permission android:name="android.permission.BLUETOOTH_ADMIN" android:maxSdkVersion="30" />
    <uses-feature android:name="android.hardware.bluetooth_le" android:required="false" />
</manifest>`);
}

// 2. Default look for push notifications
if (!xml.includes('default_notification_icon')) {
  xml = xml.replace('<application', '<application').replace(/(<application[^>]*>)/, `$1
        <meta-data android:name="com.google.firebase.messaging.default_notification_icon" android:resource="@drawable/ic_stat_notify" />
        <meta-data android:name="com.google.firebase.messaging.default_notification_color" android:resource="@color/ic_launcher_background" />
        <meta-data android:name="com.google.firebase.messaging.default_notification_channel_id" android:value="sos" />`);
}
// 3. Long-press the app icon -> "SOS" shortcut, and wernau://sos links open the SOS countdown
if (!xml.includes('android.app.shortcuts')) {
  xml = xml.replace(/(<activity[\s\S]*?android:name="\.MainActivity"[\s\S]*?>)/, `$1
            <meta-data android:name="android.app.shortcuts" android:resource="@xml/shortcuts" />
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:scheme="wernau" android:host="sos" />
            </intent-filter>`);
}
fs.writeFileSync(manifestFile, xml);

// 3. App icon, notification icon and splash images
function copyDir(from, to) {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const s = path.join(from, entry.name), d = path.join(to, entry.name);
    if (entry.isDirectory()) { fs.mkdirSync(d, { recursive: true }); copyDir(s, d); }
    else fs.copyFileSync(s, d);
  }
}
copyDir('resources/android/res', `${app}/src/main/res`);

// 4. Android 12+ splash: orange with the app icon
const stylesFile = `${app}/src/main/res/values/styles.xml`;
let styles = fs.readFileSync(stylesFile, 'utf8');
if (!styles.includes('windowSplashScreenBackground')) {
  styles = styles.replace(
    '<item name="android:background">@drawable/splash</item>',
    `<item name="android:background">@drawable/splash</item>
        <item name="windowSplashScreenBackground">#D9480F</item>
        <item name="windowSplashScreenAnimatedIcon">@mipmap/ic_launcher_foreground</item>
        <item name="postSplashScreenTheme">@style/AppTheme.NoActionBar</item>`);
  fs.writeFileSync(stylesFile, styles);
}

// 5. Push notifications (Firebase Cloud Messaging) if google-services.json was added to the repo
const push = fs.existsSync('google-services.json');
if (push) fs.copyFileSync('google-services.json', `${app}/google-services.json`);
fs.writeFileSync('www/push-config.js', `export const PUSH_ENABLED = ${push};\n`);

// 6. Version shown in Android settings: name from www/app.js, number goes up with every build
const gradleFile = `${app}/build.gradle`;
let gradle = fs.readFileSync(gradleFile, 'utf8');
const version = (fs.readFileSync('www/app.js', 'utf8').match(/const VERSION = "([^"]+)"/) || [])[1] || '1.0';
gradle = gradle.replace(/versionCode \d+/, `versionCode ${parseInt(process.env.GITHUB_RUN_NUMBER || '1', 10)}`)
               .replace(/versionName "[^"]*"/, `versionName "${version}"`);

// 7. Sign with the fixed release key from GitHub Secrets, so new versions install over old ones.
//    The key itself never goes in the repo.
const signed = !!process.env.KEYSTORE_BASE64;
if (signed) {
  fs.writeFileSync(`${app}/release.jks`, Buffer.from(process.env.KEYSTORE_BASE64, 'base64'));
  gradle = gradle.replace(/buildTypes \{/, `signingConfigs {
        release {
            storeFile file('release.jks')
            storePassword System.getenv('KEYSTORE_PASSWORD')
            keyAlias System.getenv('KEY_ALIAS')
            keyPassword System.getenv('KEY_PASSWORD')
        }
    }
    buildTypes {`).replace(/release \{\s*minifyEnabled false/, `release {
            signingConfig signingConfigs.release
            minifyEnabled false`);
}
fs.writeFileSync(gradleFile, gradle);

console.log('Android project ready. Added permissions:', missing.join(', ') || 'none', '| push:', push ? 'on' : 'off (no google-services.json)', '| version:', version, '| signing:', signed ? 'release key' : 'debug key (add the GitHub Secrets)');
