# Wer na U?

**How to use the app:** see [USER_GUIDE.md](USER_GUIDE.md).

<p align="center"><img src="resources/playstore-icon-512.png" width="128" alt="Wer na U? app icon"></p>

**Download for Android:** [wer-na-u.apk](https://github.com/gnotesamsung7-hue/wer-na-u/releases/download/latest/wer-na-u.apk) (or scan the code)

<p align="center"><img src="resources/share-qr.png" width="220" alt="QR code to download Wer na U?"></p>

Private family location sharing for Android: live family map, SOS panic button, invite codes.
Built with Capacitor + Firebase Realtime Database. The APK is built by GitHub Actions, so no Android Studio is needed.

## 1. Firebase (one time)
1. Go to console.firebase.google.com > Add project > name it `wer-na-u` (Analytics can stay off).
2. Build > Authentication > Get started > Sign-in method > **Anonymous** > Enable > Save.
3. Build > Realtime Database > Create database > location **Singapore (asia-southeast1)** > Start in **locked mode**.
4. In Realtime Database > **Rules**, replace everything with the contents of `firebase-rules.json` > Publish.
5. Project settings (gear icon) > Your apps > Web (`</>`) > register app `wer-na-u` > copy the `firebaseConfig` values into `www/firebase-config.js`.

The web API key is meant to be public; the database rules are what keep each family's data private.

## 2. GitHub
1. Create a repo named `wer-na-u`.
2. Add file > Upload files > drag in everything from this folder, including the `.github` folder > Commit.
   If `.github` doesn't upload, use Add file > Create new file, name it `.github/workflows/build-apk.yml`, and paste that file's contents.
3. Actions tab > Build APK > wait for the green check > open the run > download **wer-na-u-apk** under Artifacts. Unzip it to get `app-debug.apk`.

## 3. Install on each phone
1. Open the APK and allow installing from this source.
2. Open Wer na U?, enter a name, and create a circle (first person) or join with the 6-letter invite code (everyone else). The code is in Settings.
3. Tap **Turn on location sharing**, allow location ("While using the app" is enough) and notifications.
4. Recommended: Settings > Apps > Wer na U? > Battery > **Unrestricted**, so the phone doesn't stop sharing in the background.

## 4. Push notifications (alerts even when the app is fully closed)
Needs the Firebase **Blaze** (pay-as-you-go) plan because it uses Cloud Functions. At family scale it stays inside the free allowance; set a small budget alert to be safe.

1. Firebase console > Upgrade to Blaze. Then Settings > Usage and billing > Details & settings > set a budget alert (for example $1).
2. Project settings > Your apps > Add app > **Android**. Package name: `com.markdave.wernau`. Register, download **google-services.json**, and upload it to the top level of this repo (next to package.json). The next APK build turns push on by itself.
3. Deploy the cloud functions and database rules once, from the browser:
   - In this repo on GitHub: Code (green button) > Codespaces > Create codespace on main.
   - In the terminal at the bottom, run:
     ```
     cd functions && npm install && cd ..
     npx firebase-tools login --no-localhost
     npx firebase-tools deploy --only functions,database --project wer-na-u-2d99d
     ```
   - Follow the login link, paste the code back, and wait for "Deploy complete". Then stop the codespace (Codespaces menu > Stop) so it doesn't use your free hours.
   Run the deploy line again only if `functions/` or `firebase-rules.json` changes.

## Signing key (so updates install over the old app)
The APK is signed with a fixed key kept in GitHub Secrets: `KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`. Without them the build falls back to a debug key, and each new APK must be installed after removing the old one.

## What's in this version
- Places: add Home, School, Work on the map; everyone is alerted when someone arrives or leaves (detected on the phone, no extra battery)
- Driving reports: trips are recorded automatically; score, hard braking, rapid acceleration, speeding over 80 km/h, phone use while moving
- Crash detection: during drives, a hard jolt (over 4 g) followed by a stop asks "Are you okay?"; no answer in 30 s sends an SOS with the location
- Push notifications for SOS, crash alerts and place alerts, even when the app is closed (after step 4)
- Geofences: zones for Home, School, Soccer practice, Work or any place, each with its own size, arrive/leave choice and who to watch; "Here now" shows who's inside
- One-touch SOS: big red button, 5-second cancel window, then Call 911 / text your emergency contact. Also an SOS button on the always-on notification (works with the app closed) and an "SOS" shortcut when you long-press the app icon
- Check in: one tap from the top bar ("I'm OK", "I've arrived", "On my way", "Pick me up"…) with your location
- "Wer na U?" button next to each family member: asks them to check in; their phone sends a fresh location right away and opens a one-tap reply
- Low battery alert: the family is told once when someone's phone drops to 15%
- Emergency info (Settings): blood type, allergies, medicines, conditions and an emergency contact, shown to the family on an SOS or crash alert with a call button
- SOS without internet: texts the emergency number by SMS, and broadcasts a Bluetooth SOS that nearby Wer na U? phones with internet pass on (family phones directly, others through the `onSosSighting` cloud function)
- Find family nearby: Bluetooth signal-strength finder that works with no internet
- Bluetooth nearby network (Settings): phones broadcast a rotating anonymous Bluetooth ID; family phones nearby report where they saw a member's phone, and other Wer na U? phones leave rough anonymous sightings the family can look up. Tap a family member whose location is old to search it
- New app icon, notification icon and splash screen (`resources/`; regenerate with `resources/make-icons.py`)
- Live family map (OpenStreetMap), with name, speed while moving, battery, and last update
- Background sharing with a persistent notification; pause anytime
- SOS: hold the red button 3 seconds; everyone with the app running gets an alert and a notification
- Invite codes and leaving a circle
- Runs in the background, even after the app is swiped away (native engine in `native/WnuEngine.java`, patched into the location plugin at build time)
- Smart power: GPS every 15 s only while moving; after 5 minutes still it switches GPS off and uses Wi-Fi/cell location every 2 minutes
- Battery saver (below 20% battery, or switched on): no GPS at all, Wi-Fi/cell location every 1 to 5 minutes
- Low data use: live family updates only stream while the app is open, location is sent only after real movement, and "Use less mobile data" loads fewer map tiles
- Weak signal: shows a "No signal" banner, queues your newest location and any SOS until signal returns, and can text your SOS location to an emergency number

## Good to know
- Trips and crash detection need GPS, so they pause in battery saver.
- Phone use is counted when the phone is unlocked while the car is moving, so it can't tell a passenger from the driver.
- The Bluetooth network only includes phones running Wer na U? with the option on. It can't use Apple's or Google's own finding networks, which are closed to other apps. It needs the missing phone to still be switched on.
- Crash detection can be fooled by a hard pothole followed by a stop; that's what the 30-second "I'm okay" button is for.
