import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getDatabase, ref, get, set, update, remove, push, onValue, off,
  query, orderByChild, startAt, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { firebaseConfig } from "./firebase-config.js";
import { PUSH_ENABLED } from "./push-config.js";

/* ---------- Native plugins (Capacitor) with browser fallbacks ---------- */
const Cap = window.Capacitor;
const isNative = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());
const plugin = (name) => (isNative && Cap.registerPlugin ? Cap.registerPlugin(name) : null);
const BG = plugin("BackgroundGeolocation");
const Notify = plugin("LocalNotifications");
const Device = plugin("Device");
const Haptics = plugin("Haptics");
const Prefs = plugin("Preferences");
const Push = PUSH_ENABLED ? plugin("PushNotifications") : null;
const SPEED_LIMIT_KMH = 80;

const VERSION = "1.5.0";

/* ---------- Settings ---------- */
// Two power modes. The native plugin is patched (scripts/patch-plugin.js) so that a
// distanceFilter of 100 m or more switches the phone to low-power Wi-Fi/cell location.
const MODES = {
  normal: { distanceFilter: 30,  moveEvery: 20_000, stillMove: 50,  heartbeat: 10 * 60_000 },
  saver:  { distanceFilter: 100, moveEvery: 60_000, stillMove: 150, heartbeat: 20 * 60_000 },
};
const LOW_BATTERY = 0.20;
const BATTERY_CHECK_MS = 5 * 60_000;
const STALE_MS = 15 * 60_000;         // grey out pins older than this
const SOS_WINDOW_MS = 60 * 60_000;    // SOS alerts older than 1 hour are ignored
const PALETTE = ["#D9480F", "#0B7A75", "#1F5FA8", "#5B4B8A", "#B5367A", "#7A5C12", "#2F7D32", "#C92A2A"];
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/* ---------- State ---------- */
const S = {
  uid: null, profile: null, cid: null,
  circle: null, locations: {}, sos: {},
  watcherId: null, webWatchId: null, lastFix: null, lastWrite: 0, lastSent: null, heartbeat: null,
  mode: "normal", watcherMode: null, battery: null, charging: false, batteryAt: 0,
  online: true, pendingFix: null, visible: document.visibilityState !== "hidden",
  map: null, markers: {}, fitted: false,
  listeners: [], sosListener: null,
  tab: "family", events: {}, trips: {}, driveUid: null, tripRef: null,
  placeLayers: {}, placesJson: "", pendingOpen: null,
  nearby: {}, eventsListener: null, found: {}, foundLayers: {},
};

const $ = (id) => document.getElementById(id);
const store = {
  get: (k) => { try { return localStorage.getItem("wnu." + k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem("wnu." + k, v); } catch {} },
};

/* ---------- Screens & UI helpers ---------- */
function show(screen) {
  for (const s of ["loading", "welcome", "permission", "app"]) $("screen-" + s).hidden = s !== screen;
  if (screen === "app") setTimeout(() => { if (S.map) S.map.invalidateSize(); maybeOpenPending(); }, 50);
}
let toastTimer;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 3200);
}
function initials(name = "?") {
  const w = name.trim().split(/\s+/);
  return (w.length > 1 ? w[0][0] + w[1][0] : name.trim().slice(0, 2)).toUpperCase();
}
function ago(ts) {
  if (!ts) return "never";
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function hashInt(str) {
  let h = 0;
  for (const c of str) h = (h * 31 + c.charCodeAt(0)) | 0;
  return Math.abs(h) % 2_000_000_000;
}
function makeCode() {
  let c = "";
  const r = crypto.getRandomValues(new Uint32Array(6));
  for (const n of r) c += CODE_CHARS[n % CODE_CHARS.length];
  return c;
}

/* ---------- Firebase ---------- */
document.querySelectorAll(".app-version").forEach((n) => (n.textContent = `Version ${VERSION}`));

if (firebaseConfig.apiKey.startsWith("PASTE")) {
  $("loading-msg").textContent = "Add your Firebase settings in www/firebase-config.js, then rebuild.";
  throw new Error("Firebase config missing");
}
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

onAuthStateChanged(auth, async (user) => {
  if (!user) {
    try { await signInAnonymously(auth); }
    catch (e) { $("loading-msg").textContent = "Can't connect. Check your internet and Firebase sign-in settings."; console.error(e); }
    return;
  }
  S.uid = user.uid;
  await boot();
});

async function boot() {
  try {
    const snap = await get(ref(db, `users/${S.uid}`));
    S.profile = snap.val();
  } catch (e) { console.error(e); }

  if (S.profile && S.profile.circle) {
    try {
      const m = await get(ref(db, `circles/${S.profile.circle}/members/${S.uid}`));
      if (m.exists()) { S.cid = S.profile.circle; return enterApp(); }
    } catch { /* not a member anymore */ }
  }
  if (S.profile && S.profile.name) $("in-name").value = S.profile.name;
  show("welcome");
}

/* ---------- Onboarding ---------- */
let mode = "create";
document.querySelectorAll(".seg-btn").forEach((b) => b.addEventListener("click", () => {
  mode = b.dataset.mode;
  document.querySelectorAll(".seg-btn").forEach((x) => {
    x.classList.toggle("on", x === b);
    x.setAttribute("aria-selected", x === b);
  });
  $("field-create").hidden = mode !== "create";
  $("field-join").hidden = mode !== "join";
  $("btn-onboard").textContent = mode === "create" ? "Create circle" : "Join circle";
  $("onboard-error").textContent = "";
}));

$("form-onboard").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("in-name").value.trim();
  const err = $("onboard-error");
  const btn = $("btn-onboard");
  err.textContent = "";
  if (!name) { err.textContent = "Enter your name so your family knows it's you."; return; }
  const color = (S.profile && S.profile.color) || PALETTE[Math.floor(Math.random() * PALETTE.length)];
  btn.disabled = true;

  try {
    if (mode === "create") {
      const circleName = $("in-circle").value.trim() || `${name}'s family`;
      const cid = push(ref(db, "circles")).key;
      let code = makeCode();
      for (let i = 0; i < 5 && (await get(ref(db, `circleCodes/${code}`))).exists(); i++) code = makeCode();
      await update(ref(db), {
        [`circles/${cid}/members/${S.uid}`]: { name, color, joinedAt: serverTimestamp() },
        [`circles/${cid}/meta`]: { name: circleName, code, createdBy: S.uid },
        [`circleCodes/${code}`]: cid,
        [`users/${S.uid}`]: { name, color, circle: cid },
      });
      S.cid = cid;
    } else {
      const code = $("in-code").value.trim().toUpperCase();
      if (code.length !== 6) { err.textContent = "Invite codes are 6 letters and numbers."; btn.disabled = false; return; }
      const cidSnap = await get(ref(db, `circleCodes/${code}`));
      if (!cidSnap.exists()) { err.textContent = "No family circle uses that code. Check it and try again."; btn.disabled = false; return; }
      const cid = cidSnap.val();
      await update(ref(db), {
        [`circles/${cid}/members/${S.uid}`]: { name, color, joinedAt: serverTimestamp() },
        [`users/${S.uid}`]: { name, color, circle: cid },
      });
      S.cid = cid;
    }
    S.profile = { name, color, circle: S.cid };
    enterApp();
  } catch (e2) {
    console.error(e2);
    err.textContent = "Couldn't save. Check your internet and try again.";
  }
  btn.disabled = false;
});

/* ---------- Permission explainer ---------- */
$("btn-allow").addEventListener("click", async () => {
  store.set("sharing", "on");
  show("app");
  await startSharing();
});
$("btn-skip").addEventListener("click", () => {
  store.set("sharing", "off");
  show("app");
  renderSharing();
});

/* ---------- Main app ---------- */
function enterApp() {
  initMap();
  listen();
  setupNotifications().then(setupPush);
  const pref = store.get("sharing");
  if (!pref) { show("permission"); return; }
  show("app");
  if (pref === "on") startSharing();
  renderSharing();
}

function initMap() {
  if (S.map) return;
  S.map = L.map("map", { zoomControl: false, attributionControl: true }).setView([14.5995, 120.9842], 12);
  S.tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", tileOptions()).addTo(S.map);
}
function dataSaver() {
  const c = navigator.connection;
  return store.get("data") === "on" || !!(c && (c.saveData || /2g|3g/.test(c.effectiveType || "")));
}
function tileOptions() {
  const lite = dataSaver();
  return {
    maxZoom: lite ? 16 : 19,
    updateWhenIdle: true,          // only load tiles after you stop panning
    updateWhenZooming: false,
    keepBuffer: lite ? 0 : 1,      // fewer off-screen tiles
    attribution: "&copy; OpenStreetMap contributors",
  };
}
function applyDataSaver() {
  if (!S.map) return;
  S.tiles.remove();
  S.tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", tileOptions()).addTo(S.map);
  S.map.setMaxZoom(dataSaver() ? 16 : 19);
}
function flyTo(pos, zoom) {
  if (dataSaver()) S.map.setView(pos, Math.min(zoom, 16));
  else S.map.flyTo(pos, zoom, { duration: 0.8 });
}

function listen() {
  listenSos();
  listenEvents();
  listenLive();
  onValue(ref(db, ".info/connected"), (snap) => {
    S.online = snap.val() === true;
    $("net-banner").hidden = S.online;
    if (S.online) document.querySelectorAll("#sos-banners .keep").forEach((n) => n.remove());
    if (S.online && S.pendingFix) { const f = S.pendingFix; S.pendingFix = null; writeLocation(f); }
  });
}

// SOS stays connected even in the background so alerts still come in.
function listenSos() {
  if (S.sosListener) off(S.sosListener);
  const sosQuery = query(ref(db, `sos/${S.cid}`), orderByChild("ts"), startAt(Date.now() - SOS_WINDOW_MS));
  onValue(sosQuery, (snap) => { S.sos = snap.val() || {}; renderSos(); render(); }, (e) => console.error(e));
  S.sosListener = sosQuery;
}

// Place alerts also stay connected in the background (they're small), so they can notify
// even without push notifications set up.
function listenEvents() {
  if (S.eventsListener) off(S.eventsListener);
  const evQuery = query(ref(db, `events/${S.cid}`), orderByChild("ts"), startAt(Date.now() - 24 * 3600_000));
  let first = true;
  onValue(evQuery, (snap) => {
    const next = snap.val() || {};
    if (!first) {
      for (const [id, e] of Object.entries(next)) {
        if (S.events[id] || e.uid === S.uid) continue;
        if (e.type === "ping" && e.to !== S.uid) continue; // someone else was asked
        if (e.type === "ping") { answerPing(e); }
        if (S.visible) { if (e.type !== "ping") toast(eventText(e)); }
        else if (!PUSH_ENABLED && Notify) {
          Notify.schedule({ notifications: [{ id: hashInt(id), channelId: e.type === "ping" ? "sos" : "places", title: eventText(e), body: e.type === "ping" ? "Tap to check in." : "Open Wer na U? to see the map." }] }).catch(() => {});
        }
      }
    }
    first = false;
    S.events = next;
    renderEvents();
  }, (e) => console.error(e));
  S.eventsListener = evQuery;
}

// Live family positions only stream while the app is on screen, which saves data and battery.
function listenLive() {
  stopListening();
  const circleRef = ref(db, `circles/${S.cid}`);
  const locRef = ref(db, `locations/${S.cid}`);

  onValue(circleRef, (snap) => {
    S.circle = snap.val();
    if (!S.circle || !S.circle.members || !S.circle.members[S.uid]) return; // removed
    $("circle-name").textContent = S.circle.meta ? S.circle.meta.name : "Family";
    $("invite-code").textContent = S.circle.meta ? S.circle.meta.code : "------";
    render();
    renderSos();
    renderPlaces();
    renderDrivePeople();
    if (!S.circle.bleKey) makeBleKey();
    const pj = JSON.stringify([S.circle.places || {}, Object.keys(S.circle.members), S.circle.bleKey || ""]);
    if (pj !== S.placesJson) { S.placesJson = pj; if (store.get("sharing") === "on") writeNativeConfig(true); }
  }, (e) => console.error(e));
  onValue(locRef, (snap) => { S.locations = snap.val() || {}; render(); }, (e) => console.error(e));
  const nearRef = ref(db, `nearby/${S.cid}`);
  onValue(nearRef, (snap) => { S.nearby = snap.val() || {}; render(); }, () => {});
  S.listeners = [circleRef, locRef, nearRef];
  if (S.tab === "drives") listenTrips();
}
function stopListening() {
  for (const r of S.listeners) off(r);
  S.listeners = [];
  if (S.tripRef) { off(S.tripRef); S.tripRef = null; }
}

setInterval(() => { if (S.circle && S.visible) render(); }, 30_000);

document.addEventListener("visibilitychange", () => {
  S.visible = document.visibilityState !== "hidden";
  if (!S.cid) return;
  if (S.visible) {
    listenLive();
    maybeOpenPending();
    applyPowerMode(); // switch tracking mode only while on screen (Android blocks it in the background)
  } else {
    stopListening();
  }
});

/* ---------- Rendering ---------- */
function activeSosFor(uid) {
  return Object.entries(S.sos).find(([, s]) => s.uid === uid && s.active && Date.now() - (s.ts || 0) < SOS_WINDOW_MS);
}

function nearbyFor(uid, loc) {
  const n = S.nearby[uid];
  if (!n || !n.ts) return null;
  if (loc && loc.ts && loc.ts >= n.ts) return null;           // their own GPS is newer
  if (loc && loc.ts && Date.now() - loc.ts < STALE_MS) return null;
  return n;
}

function memberStatus(uid, loc) {
  if (activeSosFor(uid)) return { text: "SOS: needs help", cls: "alert" };
  const near = nearbyFor(uid, loc);
  if (near) return { text: `Near ${near.by === S.uid ? "your" : `${near.byName || "a family"}'s`} phone (Bluetooth), ${ago(near.ts)}`, cls: "ble" };
  if (S.found[uid]) return { text: `Seen by nearby network ${ago(S.found[uid].ts)}`, cls: "ble" };
  const ci = lastCheckIn(uid);
  if (ci) return { text: `Checked in: ${ci.msg}${ci.note ? ` (${ci.note})` : ""}, ${ago(ci.ts)}`, cls: "checkin" };
  if (!loc) return { text: "No location yet", cls: "" };
  if (loc.sharing === false) return { text: "Paused sharing", cls: "" };
  const age = Date.now() - (loc.ts || 0);
  if (loc.speed && loc.speed > 2.5 && age < 3 * 60_000) return { text: `Moving at ${Math.round(loc.speed * 3.6)} km/h`, cls: "moving" };
  if (age > STALE_MS) return { text: `Last seen ${ago(loc.ts)}`, cls: "" };
  return { text: `Updated ${ago(loc.ts)}`, cls: "" };
}

function render() {
  if (!S.circle || !S.circle.members) return;
  const members = Object.entries(S.circle.members)
    .sort(([a, x], [b, y]) => (a === S.uid ? -1 : b === S.uid ? 1 : (x.name || "").localeCompare(y.name || "")));

  $("circle-count").textContent = `${members.length} ${members.length === 1 ? "member" : "members"}`;

  const list = $("member-list");
  list.innerHTML = "";
  for (const [uid, m] of members) {
    const loc = S.locations[uid];
    const st = memberStatus(uid, loc);
    const batt = loc && typeof loc.battery === "number" ? Math.round(loc.battery * 100) : null;
    const li = document.createElement("li");
    li.className = "member-row";
    li.innerHTML = `
      <button class="member ${uid === S.uid ? "is-me" : ""}">
        <span class="avatar" style="background:${esc(m.color || PALETTE[0])}">${esc(initials(m.name))}</span>
        <span class="member-main">
          <span class="member-name">${esc(m.name)}${uid === S.uid ? " (you)" : ""}</span><br>
          <span class="member-status ${st.cls}">${esc(st.text)}</span>
        </span>
        <span class="member-meta">${batt !== null ? `<span class="${batt <= 15 && !loc.charging ? "low" : ""}">${batt}%${loc.charging ? " charging" : ""}</span><br>` : ""}${loc ? ago(loc.ts) : ""}</span>
      </button>${uid !== S.uid ? `<button class="ping-btn" aria-label="Ask ${esc(m.name)} to check in">Wer na U?</button>` : ""}`;
    const ping = li.querySelector(".ping-btn");
    if (ping) ping.addEventListener("click", () => askToCheckIn(uid, m.name));
    li.querySelector(".member").addEventListener("click", () => {
      const near = nearbyFor(uid, loc);
      const stale = !loc || !loc.ts || Date.now() - loc.ts > 30 * 60_000;
      if (near) flyTo([near.lat, near.lng], 17);
      else if (loc && loc.lat) flyTo([loc.lat, loc.lng], 16);
      if (uid !== S.uid && stale && !near) searchNetwork(uid, m.name);
      else if (!loc || !loc.lat) toast(`${m.name} hasn't shared a location yet.`);
    });
    list.appendChild(li);
  }
  if (members.length === 1) {
    const li = document.createElement("li");
    li.className = "empty";
    li.innerHTML = `Invite your family: open Settings and send them your code.`;
    list.appendChild(li);
  }
  renderMarkers(members);
}

function renderMarkers(members) {
  const seen = new Set();
  const pts = [];
  for (const [uid, m] of members) {
    let loc = S.locations[uid];
    const near = nearbyFor(uid, loc);
    if (near) loc = { ...loc, lat: near.lat, lng: near.lng, ts: near.ts, speed: 0 };
    if (!loc || typeof loc.lat !== "number") continue;
    seen.add(uid);
    pts.push([loc.lat, loc.lng]);
    const age = Date.now() - (loc.ts || 0);
    const moving = loc.speed && loc.speed > 2.5 && age < 3 * 60_000;
    const cls = [near ? "ble" : "", uid === S.uid ? "me" : "", age > STALE_MS || loc.sharing === false ? "stale" : "", activeSosFor(uid) ? "sos" : ""].join(" ");
    const html = `<div class="pin-wrap"><div class="pin-dot ${cls}" style="background:${esc(m.color || PALETTE[0])}">${esc(initials(m.name))}</div>${moving ? `<div class="pin-tag">${Math.round(loc.speed * 3.6)} km/h</div>` : ""}</div>`;
    const icon = L.divIcon({ html, className: "", iconSize: [60, 66], iconAnchor: [30, 25] });
    if (S.markers[uid]) { S.markers[uid].setLatLng([loc.lat, loc.lng]); S.markers[uid].setIcon(icon); }
    else S.markers[uid] = L.marker([loc.lat, loc.lng], { icon, keyboard: false }).addTo(S.map);
  }
  for (const uid of Object.keys(S.markers)) if (!seen.has(uid)) { S.markers[uid].remove(); delete S.markers[uid]; }
  if (!S.fitted && pts.length) { fitAll(pts); S.fitted = true; }
}

function fitAll(pts) {
  pts = pts || Object.values(S.markers).map((mk) => mk.getLatLng());
  if (!pts.length) { toast("No one has shared a location yet."); return; }
  if (pts.length === 1) S.map.setView(pts[0], 15);
  else S.map.fitBounds(pts, { padding: [60, 60], maxZoom: 16 });
}
$("btn-recenter").addEventListener("click", () => fitAll());

/* ---------- Location sharing ---------- */
function wantedMode() {
  if (store.get("saver") === "on") return "saver";
  if (S.battery !== null && S.battery <= LOW_BATTERY && !S.charging) return "saver";
  return "normal";
}

async function refreshBattery(force = false) {
  if (!force && Date.now() - S.batteryAt < BATTERY_CHECK_MS) return;
  S.batteryAt = Date.now();
  try {
    if (Device) { const b = await Device.getBatteryInfo(); S.battery = b.batteryLevel ?? null; S.charging = !!b.isCharging; }
    else if (navigator.getBattery) { const b = await navigator.getBattery(); S.battery = b.level; S.charging = b.charging; }
  } catch {}
}

// On the phone, the native engine (native/WnuEngine.java) does the tracking and uploading,
// even when the app is closed. The app just hands it what it needs.
async function writeNativeConfig(sharing) {
  if (!Prefs || !S.cid || !auth.currentUser) return;
  const cfg = {
    db: firebaseConfig.databaseURL.replace(/\/$/, ""),
    cid: S.cid,
    uid: S.uid,
    name: S.profile ? S.profile.name : "",
    apiKey: firebaseConfig.apiKey,
    refreshToken: auth.currentUser.refreshToken,
    sharing,
    saver: store.get("saver") === "on",
    speedLimitKmh: SPEED_LIMIT_KMH,
    places: (S.circle && S.circle.places) || {},
    placesAt: Date.now(),
    ble: store.get("ble") === "on",
    relay: true,
    bleKey: (S.circle && S.circle.bleKey) || "",
    smsNumber: store.get("sms") || "",
    names: S.circle && S.circle.members ? Object.fromEntries(Object.entries(S.circle.members).map(([u, m]) => [u, m.name || ""])) : {},
    members: S.circle && S.circle.members ? Object.keys(S.circle.members) : [],
  };
  try { await Prefs.set({ key: "wnu_cfg", value: JSON.stringify(cfg) }); } catch (e) { console.warn(e); }
}

async function applyPowerMode() {
  await refreshBattery(true);
  S.mode = wantedMode();
  renderPower();
  const sharing = S.watcherId || S.webWatchId !== null;
  if (BG) { if (sharing) writeNativeConfig(true); return; } // native engine switches modes by itself
  if (sharing && S.watcherMode !== S.mode && S.visible) {
    await stopWatcher();
    await startSharing();
  }
}

async function startSharing() {
  if (S.watcherId || S.webWatchId !== null) return;
  await refreshBattery(true);
  S.mode = wantedMode();
  try {
    if (BG) {
      await writeNativeConfig(true);
      S.watcherId = await BG.addWatcher({
        backgroundTitle: "Wer na U? is sharing your location",
        backgroundMessage: "Uses GPS only while you're moving. Tap to open.",
        requestPermissions: true,
        stale: false,
        distanceFilter: 0,
      }, onFix);
      S.watcherMode = S.mode;
    } else if (navigator.geolocation) {
      S.webWatchId = navigator.geolocation.watchPosition(
        (p) => onFix({ latitude: p.coords.latitude, longitude: p.coords.longitude, accuracy: p.coords.accuracy, speed: p.coords.speed }),
        (e) => onFix(null, { code: e.code === 1 ? "NOT_AUTHORIZED" : "ERROR", message: e.message }),
        { enableHighAccuracy: S.mode !== "saver", maximumAge: 30_000 }
      );
      S.watcherMode = S.mode;
    }
    store.set("sharing", "on");
    clearInterval(S.heartbeat);
    S.heartbeat = setInterval(async () => {
      await refreshBattery();
      if (wantedMode() !== S.mode) { S.mode = wantedMode(); renderPower(); if (S.visible) applyPowerMode(); }
      if (!BG && S.lastFix && Date.now() - S.lastWrite >= MODES[S.mode].heartbeat) writeLocation(S.lastFix, true);
    }, 60_000);
  } catch (e) {
    console.error(e);
    toast("Couldn't start location sharing.");
  }
  renderSharing();
}

async function stopWatcher() {
  if (S.watcherId && BG) { try { await BG.removeWatcher({ id: S.watcherId }); } catch {} }
  if (S.webWatchId !== null) navigator.geolocation.clearWatch(S.webWatchId);
  S.watcherId = null; S.webWatchId = null; S.watcherMode = null;
}

async function stopSharing() {
  await writeNativeConfig(false);
  await stopWatcher();
  clearInterval(S.heartbeat);
  store.set("sharing", "off");
  if (S.cid) { try { await update(ref(db, `locations/${S.cid}/${S.uid}`), { sharing: false, ts: serverTimestamp() }); } catch {} }
  renderSharing();
}

function onFix(location, error) {
  if (error) {
    if (error.code === "NOT_AUTHORIZED") {
      stopSharing();
      if (BG && confirm("Wer na U? needs location permission to share where you are. Open settings now?")) BG.openSettings();
      else toast("Location permission is off.");
    }
    return;
  }
  if (!location) return;
  S.lastFix = location;
  if (BG) return; // the native engine already sent it
  // Only send when it matters: regularly while moving, or after a real change of place.
  const m = MODES[S.mode];
  const since = Date.now() - S.lastWrite;
  const moving = (location.speed || 0) > 2.5;
  const moved = S.lastSent ? distance(S.lastSent, location) : Infinity;
  if (moved === Infinity
      || (moving && since >= m.moveEvery)
      || (!moving && moved >= m.stillMove && since >= 15_000)
      || since >= m.heartbeat) {
    writeLocation(location);
  }
}

function distance(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad, dLng = (b.longitude - a.longitude) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

async function writeLocation(loc, heartbeat = false) {
  if (!S.cid) return;
  S.lastWrite = Date.now();
  if (!S.online) { S.pendingFix = loc; return; } // keep only the newest fix while offline
  S.lastSent = loc;
  await refreshBattery();
  const battery = S.battery, charging = S.charging;
  const data = {
    lat: loc.latitude, lng: loc.longitude,
    acc: Math.round(loc.accuracy || 0),
    speed: heartbeat ? 0 : (loc.speed || 0),
    sharing: true, saver: S.mode === "saver", ts: serverTimestamp(),
  };
  if (battery !== null) { data.battery = battery; data.charging = charging; }
  try { await set(ref(db, `locations/${S.cid}/${S.uid}`), data); } catch (e) { console.error(e); }
}

function renderSharing() {
  const on = store.get("sharing") === "on";
  $("sharing-off").hidden = on;
  $("tg-sharing").checked = on;
  renderPower();
}
function renderPower() {
  $("tg-saver").checked = store.get("saver") === "on";
  $("tg-data").checked = store.get("data") === "on";
  $("in-sms").value = store.get("sms") || "";
  const auto = store.get("saver") !== "on" && S.mode === "saver";
  $("power-note").textContent = auto
    ? "On now because your battery is low. Updates every few minutes."
    : store.get("saver") === "on" ? "No GPS. Uses Wi-Fi and cell towers, updating every 1 to 5 minutes." : "Turns on by itself below 20% battery.";
}
$("tg-saver").addEventListener("change", (e) => { store.set("saver", e.target.checked ? "on" : "off"); applyPowerMode(); });
$("tg-data").addEventListener("change", (e) => { store.set("data", e.target.checked ? "on" : "off"); applyDataSaver(); });
$("in-sms").addEventListener("change", async (e) => {
  store.set("sms", e.target.value.replace(/[^\d+]/g, ""));
  if (store.get("sharing") === "on") writeNativeConfig(true);
  // Lets Wer na U? text this number by itself when there's no internet.
  if (store.get("sms") && BG && BG.wnuAskSms) BG.wnuAskSms().catch(() => {});
});
$("btn-resume").addEventListener("click", () => startSharing());
$("tg-sharing").addEventListener("change", (e) => (e.target.checked ? startSharing() : stopSharing()));

/* ---------- SOS (one touch, 5-second cancel window) ---------- */
const SOS_COUNTDOWN = 5;
let sosTimer = null, sosLeft = 0, mySosId = null;

$("btn-sos").addEventListener("click", () => openSosCountdown());

function openSosCountdown() {
  if (!S.cid || !$("sos-overlay").hidden) return;
  $("sos-overlay").hidden = false;
  $("sos-count-view").hidden = false;
  $("sos-sent-view").hidden = true;
  sosLeft = SOS_COUNTDOWN;
  tickSos();
  $("btn-sos-cancel").focus();
  if (Haptics) Haptics.vibrate({ duration: 300 }).catch(() => {});
  sosTimer = setInterval(() => {
    sosLeft -= 1;
    if (sosLeft <= 0) { clearInterval(sosTimer); sosTimer = null; fireSos(); }
    else { tickSos(); if (Haptics) Haptics.impact({ style: "HEAVY" }).catch(() => {}); }
  }, 1000);
}
function tickSos() {
  $("sos-num").textContent = sosLeft;
  $("sos-ring").style.strokeDashoffset = String(327 * (1 - sosLeft / SOS_COUNTDOWN));
}
function closeSosOverlay() {
  clearInterval(sosTimer); sosTimer = null;
  $("sos-overlay").hidden = true;
}
$("btn-sos-cancel").addEventListener("click", () => { closeSosOverlay(); toast("SOS cancelled. Nothing was sent."); });
$("btn-sos-now").addEventListener("click", () => { clearInterval(sosTimer); sosTimer = null; fireSos(); });
$("btn-sos-close").addEventListener("click", closeSosOverlay);
$("btn-sos-safe").addEventListener("click", async () => {
  if (BG && BG.wnuSosStop) BG.wnuSosStop().catch(() => {}); // stop the Bluetooth SOS signal
  const mine = Object.entries(S.sos).filter(([, x]) => x.uid === S.uid && x.active);
  for (const [sid] of mine) await cancelSos(sid);
  closeSosOverlay();
});

async function fireSos() {
  if (Haptics) Haptics.vibrate({ duration: 800 }).catch(() => {});
  const fix = S.lastFix;
  const data = { uid: S.uid, name: S.profile.name, type: "sos", active: true, ts: serverTimestamp() };
  if (fix) { data.lat = fix.latitude; data.lng = fix.longitude; }
  // Firebase queues this and sends it the moment signal comes back.
  const sent = push(ref(db, `sos/${S.cid}`), data);
  mySosId = sent.key;
  if (fix) writeLocation(fix);
  if (store.get("sharing") !== "on") startSharing();

  $("sos-count-view").hidden = true;
  $("sos-sent-view").hidden = false;
  const num = store.get("sms");
  const where = fix ? ` My location: https://maps.google.com/?q=${fix.latitude.toFixed(6)},${fix.longitude.toFixed(6)}` : "";
  const text = $("btn-sos-text");
  if (num) {
    text.href = `sms:${num}?body=${encodeURIComponent(`SOS from ${S.profile.name} (Wer na U?). I need help.${where}`)}`;
    text.hidden = false;
  } else text.hidden = true;
  $("sos-sent-copy").textContent = S.online
    ? "Your family can see where you are. Stay where you are if it's safe."
    : "No internet right now. Your SOS will send by itself when signal returns. You can also call or text for help.";
  // No internet? The phone texts your emergency number and asks nearby Wer na U? phones to pass it on.
  if (BG && BG.wnuOfflineSos) {
    try {
      const r = await BG.wnuOfflineSos(fix ? { lat: fix.latitude, lng: fix.longitude, kind: "sos" } : { kind: "sos" });
      if (r && r.offline) {
        const done = [];
        if (r.sms) done.push(`A text with your location was sent to ${store.get("sms")}.`);
        if (r.ble) done.push("Wer na U? phones nearby will pass your SOS on over Bluetooth.");
        $("sos-sent-copy").textContent = `No internet right now. ${done.join(" ")} Your SOS also sends by itself when signal returns.`;
        if (r.sms) text.hidden = true;
      }
    } catch (e) { console.warn(e); }
  }
  try { await sent; } catch (e) { console.error(e); }
}

// Opened from the "SOS" home-screen shortcut (long-press the app icon).
const AppPlugin = plugin("App");
function handleUrl(url) { if (url && url.startsWith("wernau://sos")) S.pendingOpen = "sos"; maybeOpenPending(); }
function maybeOpenPending() {
  if (!S.cid || $("screen-app").hidden) return;
  if (S.pendingOpen === "sos") { S.pendingOpen = null; openSosCountdown(); }
  if (S.pendingOpen === "checkin") { S.pendingOpen = null; openCheckIn(S.pendingPing); }
}
if (AppPlugin) {
  AppPlugin.getLaunchUrl().then((r) => r && handleUrl(r.url)).catch(() => {});
  AppPlugin.addListener("appUrlOpen", (e) => handleUrl(e.url)).catch(() => {});
}

function showOfflineSos(fix) {
  const box = $("sos-banners");
  const num = store.get("sms");
  const where = fix ? ` My location: https://maps.google.com/?q=${fix.latitude.toFixed(6)},${fix.longitude.toFixed(6)}` : "";
  const body = encodeURIComponent(`SOS from ${S.profile.name} (Wer na U?). I need help.${where}`);
  const div = document.createElement("div");
  box.querySelectorAll(".keep").forEach((n) => n.remove());
  div.className = "banner keep";
  div.innerHTML = `<div class="banner-text"><strong>No internet yet</strong><span>Your SOS will send when signal returns.</span></div>`
    + (num ? `<a class="btn-sms" href="sms:${esc(num)}?body=${body}">Send by text</a>` : `<button>Add number</button>`);
  const b = div.querySelector("button");
  if (b) b.addEventListener("click", () => { $("dlg-settings").showModal(); $("in-sms").focus(); });
  box.prepend(div);
}

async function cancelSos(sid) {
  try { await update(ref(db, `sos/${S.cid}/${sid}`), { active: false, endedAt: serverTimestamp() }); toast("SOS cancelled"); }
  catch (e) { console.error(e); toast("Couldn't cancel. Try again."); }
}

function renderSos() {
  const box = $("sos-banners");
  box.querySelectorAll(".banner:not(.keep)").forEach((n) => n.remove());
  const notified = new Set(JSON.parse(store.get("notified") || "[]"));
  let active = Object.entries(S.sos).filter(([, s]) => s.active && Date.now() - (s.ts || 0) < SOS_WINDOW_MS);
  // An SOS passed on over Bluetooth can arrive more than once: show one banner per person.
  const direct = new Set(active.filter(([sid]) => !sid.startsWith("ble_")).map(([, s]) => s.uid));
  const seenRelay = new Set();
  active = active.filter(([sid, s]) => {
    if (!sid.startsWith("ble_")) return true;
    if (direct.has(s.uid) || seenRelay.has(s.uid)) return false;
    seenRelay.add(s.uid);
    return true;
  });

  for (const [sid, s0] of active) {
    const s = { ...s0, name: s0.name || (S.circle && S.circle.members && S.circle.members[s0.uid] ? S.circle.members[s0.uid].name : "Someone") };
    const mine = s.uid === S.uid;
    const div = document.createElement("div");
    div.className = "banner" + (mine ? " mine" : "");
    div.innerHTML = mine
      ? `<div class="banner-text"><strong>${s.type === "crash" ? "Crash alert sent" : "Your SOS is on"}</strong><span>Your family can see your location.</span></div><button>Cancel SOS</button>`
      : `<div class="banner-text"><strong>${esc(s.name)} ${s.type === "crash" ? "may have crashed" : "needs help"}</strong><span>${s.type === "crash" ? "Hard impact, no response" : s.relayed ? `No internet. Passed on over Bluetooth${s.relayedBy ? ` by ${esc(s.relayedBy)}'s phone` : ""}` : "SOS sent"} ${ago(s.ts)}</span></div><div class="banner-btns"><button>Show on map</button>${S.circle && S.circle.medical && S.circle.medical[s.uid] ? `<button class="med">Emergency info</button>` : ""}</div>`;
    div.querySelector("button").addEventListener("click", () => {
      if (mine) return cancelSos(sid);
      const loc = S.locations[s.uid];
      const pos = loc && loc.lat ? [loc.lat, loc.lng] : s.lat ? [s.lat, s.lng] : null;
      if (pos) flyTo(pos, 17);
      else toast(`No location from ${s.name} yet.`);
    });
    const med = div.querySelector(".med");
    if (med) med.addEventListener("click", () => showMedical(s.uid));
    box.appendChild(div);

    if (!mine && !notified.has(sid)) {
      notified.add(sid);
      alertSos(sid, s);
    }
  }
  store.set("notified", JSON.stringify([...notified].slice(-50)));
}

async function setupNotifications() {
  if (!Notify) return;
  try {
    await Notify.requestPermissions();
    await Notify.createChannel({ id: "sos", name: "SOS and crash alerts", description: "When someone in your family presses SOS or may have crashed", importance: 5, visibility: 1, vibration: true });
    await Notify.createChannel({ id: "places", name: "Place alerts", description: "When someone arrives at or leaves a family place", importance: 4, visibility: 1, vibration: true });
  } catch (e) { console.warn(e); }
}

async function alertSos(sid, s) {
  if (Haptics) Haptics.vibrate({ duration: 1200 }).catch(() => {});
  if (Notify && !PUSH_ENABLED) { // with push on, the cloud function already sent a notification
    try {
      await Notify.schedule({ notifications: [{
        id: hashInt(sid), channelId: "sos",
        title: `${s.name} needs help`,
        body: "They pressed SOS in Wer na U?. Open the app to see where they are.",
      }] });
    } catch (e) { console.warn(e); }
  }
}

/* ---------- Settings ---------- */
$("btn-settings").addEventListener("click", () => { renderSharing(); renderShareQr(); $("dlg-settings").showModal(); });

/* ---------- Share the app ---------- */
const DOWNLOAD_URL = "https://github.com/gnotesamsung7-hue/wer-na-u/releases/download/latest/wer-na-u.apk";
const SharePlugin = plugin("Share");
function renderShareQr() {
  const box = $("share-qr");
  if (box.dataset.done || !window.qrcode) return;
  const q = window.qrcode(0, "H"); // high error correction so the logo in the middle doesn't break it
  q.addData(DOWNLOAD_URL);
  q.make();
  box.innerHTML = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true })
    + `<span class="qr-logo"><svg viewBox="0 0 24 24" aria-hidden="true"><path class="pin" d="M17.46 14.61A7.9 7.9 0 1 0 4.57 11.58L8.68 23Z"/><text x="12.2" y="11.9" text-anchor="middle" class="logo-u">U?</text></svg></span>`;
  box.dataset.done = "1";
}
$("btn-share-app").addEventListener("click", async () => {
  const code = $("invite-code").textContent;
  const text = `Join our family on Wer na U? so we know everyone's safe.\n1. Download (Android): ${DOWNLOAD_URL}\n2. Open it and choose "Join with a code": ${code}`;
  try {
    if (SharePlugin) await SharePlugin.share({ title: "Wer na U?", text, dialogTitle: "Invite your family" });
    else if (navigator.share) await navigator.share({ title: "Wer na U?", text });
    else { await navigator.clipboard.writeText(text); toast("Invite copied. Paste it in your family chat."); }
  } catch { /* closed the share sheet */ }
});
$("btn-copy-code").addEventListener("click", async () => {
  const code = $("invite-code").textContent;
  try { await navigator.clipboard.writeText(code); toast("Invite code copied"); }
  catch { toast(`Your invite code is ${code}`); }
});
$("btn-leave").addEventListener("click", async () => {
  if (!confirm("Leave this family circle? Your family will no longer see your location.")) return;
  await stopSharing();
  stopListening();
  try {
    await remove(ref(db, `locations/${S.cid}/${S.uid}`));
    await remove(ref(db, `tokens/${S.cid}/${S.uid}`)).catch(() => {});
    await remove(ref(db, `circles/${S.cid}/members/${S.uid}`));
    await update(ref(db, `users/${S.uid}`), { circle: null });
  } catch (e) { console.error(e); }
  location.reload();
});

/* ---------- Push notifications (work even when the app is closed) ---------- */
async function setupPush() {
  if (!Push) return;
  try {
    await Push.addListener("registration", (t) => {
      set(ref(db, `tokens/${S.cid}/${S.uid}`), t.value).catch((e) => console.error(e));
    });
    await Push.addListener("registrationError", (e) => console.warn("Push registration failed", e));
    await Push.addListener("pushNotificationReceived", (n) => {
      // App is open: show it inside the app instead of the notification tray.
      const d = n.data || {};
      if (d.kind === "place" || d.kind === "info") toast(n.title);
    });
    await Push.addListener("pushNotificationActionPerformed", (a) => {
      const d = (a.notification && a.notification.data) || {};
      if (d.kind === "place") switchTab("places");
      if (d.kind === "ping") { S.pendingOpen = "checkin"; S.pendingPing = d.fromName || ""; maybeOpenPending(); }
      if (d.kind === "sos" && d.lat) setTimeout(() => flyTo([+d.lat, +d.lng], 17), 600);
    });
    const perm = await Push.requestPermissions();
    if (perm.receive === "granted") await Push.register();
  } catch (e) { console.warn(e); }
}

/* ---------- Tabs ---------- */
document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => switchTab(t.dataset.tab)));
function switchTab(tab) {
  S.tab = tab;
  document.querySelectorAll(".tab").forEach((t) => {
    t.classList.toggle("on", t.dataset.tab === tab);
    t.setAttribute("aria-selected", t.dataset.tab === tab);
  });
  for (const p of ["family", "places", "drives"]) $("panel-" + p).hidden = p !== tab;
  if (tab === "drives") { renderDrivePeople(); listenTrips(); }
  else if (S.tripRef) { off(S.tripRef); S.tripRef = null; }
}

function dayLabel(ts) {
  const d = new Date(ts), now = new Date();
  const days = Math.round((new Date(now.toDateString()) - new Date(d.toDateString())) / 86400000);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Yesterday ${time}`;
  return `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
}
function timeOnly(ts) { return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }

/* ---------- Places (geofences) ---------- */
const KINDS = {
  home:   { label: "Home",            icon: `<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/>` },
  school: { label: "School",          icon: `<path d="M2 9l10-5 10 5-10 5-10-5z"/><path d="M6 11v5c3 2 9 2 12 0v-5"/>` },
  sports: { label: "Soccer practice", icon: `<circle cx="12" cy="12" r="9"/><path d="M12 7l4 3-1.5 4.5h-5L8 10z"/><path d="M12 3v4M21 10l-5 0M18 19l-3.5-4.5M6 19l3.5-4.5M3 10h5"/>` },
  work:   { label: "Work",            icon: `<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2M3 13h18"/>` },
  other:  { label: "Other",           icon: `<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0z"/><circle cx="12" cy="10" r="3"/>` },
};
const kindSvg = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${(KINDS[k] || KINDS.other).icon}</svg>`;
let editingPid = null, formKind = "home";

function placeSummary(p) {
  const when = p.arrive !== false && p.leave !== false ? "Arrive & leave" : p.arrive !== false ? "Arrive only" : p.leave !== false ? "Leave only" : "Alerts off";
  const people = p.people && Object.keys(p.people).length
    ? Object.keys(p.people).map((u) => (S.circle.members[u] ? (u === S.uid ? "you" : S.circle.members[u].name) : null)).filter(Boolean).join(", ")
    : "everyone";
  return `${when} · ${people} · ${p.radius} m`;
}

function renderPlaces() {
  const places = (S.circle && S.circle.places) || {};
  const list = $("place-list");
  list.innerHTML = "";
  const entries = Object.entries(places).sort(([, a], [, b]) => (a.name || "").localeCompare(b.name || ""));
  if (!entries.length) {
    list.innerHTML = `<li class="empty-state">No zones yet. Add Home, School, Soccer practice or Work and you'll be told when someone arrives or leaves.</li>`;
  }
  for (const [pid, p] of entries) {
    const inside = Object.entries(S.locations).filter(([, l]) => l && l.lat && distance({ latitude: l.lat, longitude: l.lng }, { latitude: p.lat, longitude: p.lng }) <= p.radius)
      .map(([u]) => (S.circle.members[u] ? (u === S.uid ? "You" : S.circle.members[u].name) : null)).filter(Boolean);
    const li = document.createElement("li");
    li.innerHTML = `<span class="place-ico ${esc(p.kind || "other")}">${kindSvg(p.kind)}</span>
      <span class="grow"><span class="title">${esc(p.name)}</span><br><span class="muted">${esc(placeSummary(p))}</span>${inside.length ? `<br><span class="here">Here now: ${esc(inside.join(", "))}</span>` : ""}</span>
      <button class="icon-btn" aria-label="Edit ${esc(p.name)}">Edit</button>`;
    li.querySelector(".grow").addEventListener("click", () => flyTo([p.lat, p.lng], 16));
    li.querySelector("button").addEventListener("click", () => openPlaceForm(pid));
    list.appendChild(li);
  }
  drawPlaces(places);
}

function drawPlaces(places) {
  if (!S.map) return;
  for (const [pid, layer] of Object.entries(S.placeLayers)) if (!places[pid]) { layer.remove(); delete S.placeLayers[pid]; }
  for (const [pid, p] of Object.entries(places)) {
    if (S.placeLayers[pid]) S.placeLayers[pid].remove();
    const c = L.circle([p.lat, p.lng], { radius: p.radius, color: "#0B7A75", weight: 2, dashArray: "6 5", fillColor: "#0B7A75", fillOpacity: 0.08, interactive: false });
    c.bindTooltip(esc(p.name), { permanent: true, direction: "center", className: "place-label" });
    S.placeLayers[pid] = c.addTo(S.map);
  }
}

function renderKinds() {
  const box = $("place-kinds");
  box.innerHTML = "";
  for (const [k, v] of Object.entries(KINDS)) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "kind" + (k === formKind ? " on" : "");
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", k === formKind);
    b.innerHTML = `${kindSvg(k)}${esc(v.label)}`;
    b.addEventListener("click", () => {
      const old = KINDS[formKind].label;
      formKind = k;
      const input = $("in-place");
      if (k !== "other" && (!input.value || input.value === old || Object.values(KINDS).some((x) => x.label === input.value))) input.value = v.label;
      if (k === "other" && Object.values(KINDS).some((x) => x.label === input.value)) input.value = "";
      renderKinds();
    });
    box.appendChild(b);
  }
}

function renderPeoplePicker(selected) {
  const box = $("place-people");
  box.innerHTML = "";
  const members = Object.entries(S.circle.members);
  const all = !selected || !Object.keys(selected).length;
  const allLabel = document.createElement("label");
  allLabel.className = "check";
  allLabel.innerHTML = `<input type="checkbox" data-all ${all ? "checked" : ""}> Everyone`;
  box.appendChild(allLabel);
  for (const [uid, m] of members) {
    const l = document.createElement("label");
    l.className = "check";
    l.innerHTML = `<input type="checkbox" data-uid="${esc(uid)}" ${!all && selected[uid] ? "checked" : ""}> ${esc(uid === S.uid ? "You" : m.name)}`;
    box.appendChild(l);
  }
  box.querySelector("[data-all]").addEventListener("change", (e) => {
    if (e.target.checked) box.querySelectorAll("[data-uid]").forEach((x) => (x.checked = false));
  });
  box.querySelectorAll("[data-uid]").forEach((x) => x.addEventListener("change", () => {
    const any = [...box.querySelectorAll("[data-uid]")].some((y) => y.checked);
    box.querySelector("[data-all]").checked = !any;
  }));
}

function openPlaceForm(pid) {
  editingPid = pid || null;
  const p = pid ? S.circle.places[pid] : null;
  formKind = p ? (p.kind || "other") : "home";
  if (p) S.map.setView([p.lat, p.lng], 16);
  else { const me = S.locations[S.uid]; if (me && me.lat) S.map.setView([me.lat, me.lng], 16); }
  $("place-form-title").textContent = p ? `Edit ${p.name}` : "Move the map to the place";
  $("in-place").value = p ? p.name : KINDS.home.label;
  $("in-radius").value = String(p ? p.radius : 150);
  $("in-arrive").checked = p ? p.arrive !== false : true;
  $("in-leave").checked = p ? p.leave !== false : true;
  $("btn-place-delete").hidden = !p;
  renderKinds();
  renderPeoplePicker(p && p.people);
  $("place-picker").hidden = false;
}

$("btn-add-place").addEventListener("click", () => openPlaceForm(null));
$("btn-place-cancel").addEventListener("click", () => { $("place-picker").hidden = true; });
$("btn-place-delete").addEventListener("click", async () => {
  const p = S.circle.places[editingPid];
  if (!p || !confirm(`Remove ${p.name}? Nobody will get alerts for it anymore.`)) return;
  try { await remove(ref(db, `circles/${S.cid}/places/${editingPid}`)); $("place-picker").hidden = true; toast(`${p.name} removed`); }
  catch (e) { console.error(e); toast("Couldn't remove it. Try again."); }
});
$("form-place").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("in-place").value.trim();
  if (!name) return;
  // The pin sits over the middle of the visible map.
  const size = S.map.getSize();
  const center = S.map.containerPointToLatLng([size.x / 2, size.y / 2]);
  const people = {};
  $("place-people").querySelectorAll("[data-uid]").forEach((x) => { if (x.checked) people[x.dataset.uid] = true; });
  const data = {
    name, kind: formKind,
    lat: +center.lat.toFixed(6), lng: +center.lng.toFixed(6),
    radius: +$("in-radius").value,
    arrive: $("in-arrive").checked, leave: $("in-leave").checked,
    people: Object.keys(people).length ? people : null,
  };
  try {
    if (editingPid) await update(ref(db, `circles/${S.cid}/places/${editingPid}`), data);
    else await push(ref(db, `circles/${S.cid}/places`), { ...data, by: S.uid, at: serverTimestamp() });
    $("place-picker").hidden = true;
    toast(`${name} saved.`);
  } catch (err) { console.error(err); toast("Couldn't save the place. Check your internet."); }
});

function eventText(e) {
  const n = e.name || "Someone";
  if (e.type === "checkin") return `${n} checked in: ${e.msg}${e.note ? ` (${e.note})` : ""}`;
  if (e.type === "ping") return e.to === S.uid ? `${n} is asking: Wer na U?` : `${n} asked ${e.toName || "someone"} to check in`;
  if (e.type === "battery") return `${n}'s phone battery is low (${Math.round((e.level || 0) * 100)}%)`;
  return `${n} ${e.type === "arrive" ? "arrived at" : "left"} ${e.place || "a place"}`;
}
function renderEvents() {
  const list = $("event-list");
  const items = Object.values(S.events).sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 30);
  list.innerHTML = items.length ? "" : `<li class="empty-state">No arrivals or departures yet today.</li>`;
  for (const e of items) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="time">${timeOnly(e.ts || Date.now())}</span><span class="grow">${esc(eventText(e))}</span>`;
    list.appendChild(li);
  }
}

/* ---------- Driving reports ---------- */
function renderDrivePeople() {
  if (!S.circle || !S.circle.members) return;
  if (!S.driveUid || !S.circle.members[S.driveUid]) S.driveUid = S.uid;
  const box = $("drive-people");
  box.innerHTML = "";
  const members = Object.entries(S.circle.members)
    .sort(([a, x], [b, y]) => (a === S.uid ? -1 : b === S.uid ? 1 : (x.name || "").localeCompare(y.name || "")));
  for (const [uid, m] of members) {
    const b = document.createElement("button");
    b.className = "chip" + (uid === S.driveUid ? " on" : "");
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", uid === S.driveUid);
    b.textContent = uid === S.uid ? "You" : m.name;
    b.addEventListener("click", () => { S.driveUid = uid; renderDrivePeople(); listenTrips(); });
    box.appendChild(b);
  }
}

function listenTrips() {
  if (!S.cid || !S.driveUid) return;
  if (S.tripRef) off(S.tripRef);
  S.trips = {};
  renderDriveReport(true);
  S.tripRef = query(ref(db, `trips/${S.cid}/${S.driveUid}`), orderByChild("start"), startAt(Date.now() - 7 * 86400_000));
  onValue(S.tripRef, (snap) => { S.trips = snap.val() || {}; renderDriveReport(false); }, (e) => console.error(e));
}

function renderDriveReport(loading) {
  const box = $("drive-report");
  if (loading) { box.innerHTML = `<p class="empty-state">Loading drives…</p>`; return; }
  const trips = Object.values(S.trips).sort((a, b) => b.start - a.start);
  if (!trips.length) {
    box.innerHTML = `<p class="empty-state">No drives in the last 7 days. Trips are recorded automatically when the car goes faster than about 20 km/h, with sharing on and battery saver off.</p>`;
    return;
  }
  const sum = (k) => trips.reduce((t, x) => t + (x[k] || 0), 0);
  const km = sum("km");
  const score = Math.round(trips.reduce((t, x) => t + x.score * Math.max(x.km, 0.5), 0) / trips.reduce((t, x) => t + Math.max(x.km, 0.5), 0));
  const top = Math.max(...trips.map((t) => t.maxKmh || 0));
  const verdict = score >= 85 ? "Safe driving" : score >= 70 ? "Good, with room to improve" : "Needs attention";
  const dash = Math.round(2 * Math.PI * 40 * score / 100);
  box.innerHTML = `
    <div class="score">
      <div class="score-ring" role="img" aria-label="Safety score ${score} out of 100">
        <svg viewBox="0 0 96 96"><circle class="track" cx="48" cy="48" r="40"/><circle class="val" cx="48" cy="48" r="40" stroke-dasharray="${dash} 252"/></svg>
        <span>${score}</span>
      </div>
      <div><strong>${verdict}</strong><p>${sum("hardBrakes")} hard brakes, ${sum("speeding")} times over ${SPEED_LIMIT_KMH} km/h, phone used ${sum("phoneUse")} ${sum("phoneUse") === 1 ? "time" : "times"} while moving.</p></div>
    </div>
    <div class="stats">
      <div class="stat"><b>${trips.length}</b><span>${trips.length === 1 ? "trip" : "trips"}</span></div>
      <div class="stat"><b>${Math.round(km)} km</b><span>driven</span></div>
      <div class="stat"><b>${top} km/h</b><span>top speed</span></div>
    </div>
    <h3 class="sub">Recent trips</h3>
    <ul class="rows">${trips.slice(0, 15).map((t) => {
      const mins = Math.max(1, Math.round((t.end - t.start) / 60000));
      const cls = t.score >= 85 ? "" : t.score >= 70 ? "mid" : "low";
      const notes = [t.hardBrakes ? `${t.hardBrakes} hard brake${t.hardBrakes > 1 ? "s" : ""}` : "", t.speeding ? `${t.speedingMin || 1} min speeding` : "", t.phoneUse ? `phone ${t.phoneUse}x` : ""].filter(Boolean).join(", ");
      return `<li><span class="grow"><span class="title">${dayLabel(t.start)}</span><br><span class="muted">${t.km} km · ${mins} min · max ${t.maxKmh} km/h${notes ? ` · ${esc(notes)}` : ""}</span></span><span class="trip-score ${cls}">${t.score}</span></li>`;
    }).join("")}</ul>`;
}

/* ---------- Bluetooth nearby network ---------- */
function b64(bytes) { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }
function fromB64(str) { return Uint8Array.from(atob(str), (c) => c.charCodeAt(0)); }

async function makeBleKey() {
  try {
    const key = b64(crypto.getRandomValues(new Uint8Array(32)));
    await set(ref(db, `circles/${S.cid}/bleKey`), key);
  } catch { /* someone else in the family already made it */ }
}

// Same formula as native/WnuBle.java: first 16 bytes of HMAC-SHA256(key, "<uid>:<15-min window>").
async function bleToken(key, uid, epoch) {
  const k = await crypto.subtle.importKey("raw", fromB64(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${uid}:${epoch}`)));
  return [...sig.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Looks up the anonymous sightings other Wer na U? phones left for this member's rotating IDs.
async function searchNetwork(uid, name) {
  const key = S.circle && S.circle.bleKey;
  if (!key) return;
  toast(`Checking the nearby network for ${name}…`);
  const nowEpoch = Math.floor(Date.now() / 900_000);
  const tokens = [];
  for (let e = nowEpoch; e > nowEpoch - 96; e--) tokens.push(await bleToken(key, uid, e)); // last 24 hours
  let best = null;
  for (let i = 0; i < tokens.length; i += 12) {
    const snaps = await Promise.all(tokens.slice(i, i + 12).map((t) => get(ref(db, `sightings/${t}`)).catch(() => null)));
    for (const sn of snaps) {
      const v = sn && sn.val();
      if (!v) continue;
      for (const x of Object.values(v)) if (x && x.ts && (!best || x.ts > best.ts)) best = x;
    }
    if (best) break; // newest windows come first
  }
  if (!best) { toast(`${name}'s phone hasn't been spotted by the nearby network in the last 24 hours.`); return; }
  S.found[uid] = best;
  if (S.foundLayers[uid]) S.foundLayers[uid].remove();
  S.foundLayers[uid] = L.circle([best.lat, best.lng], { radius: 150, color: "#1F5FA8", weight: 2, dashArray: "4 6", fillColor: "#1F5FA8", fillOpacity: 0.1 })
    .bindTooltip(`${esc(name)}, ${ago(best.ts)}`, { permanent: true, direction: "top", className: "place-label" }).addTo(S.map);
  flyTo([best.lat, best.lng], 16);
  render();
  toast(`${name}'s phone was spotted near here ${ago(best.ts)} (within about 150 m).`);
}

$("tg-ble").checked = store.get("ble") === "on";
$("tg-ble").addEventListener("change", async (e) => {
  store.set("ble", e.target.checked ? "on" : "off");
  if (store.get("sharing") === "on" && BG) {
    await writeNativeConfig(true);
    await stopWatcher();   // restarting asks for the "Nearby devices" permission if needed
    await startSharing();
  }
  toast(e.target.checked ? "Bluetooth nearby network on" : "Bluetooth nearby network off");
});

/* ---------- Check in & "Wer na U?" requests ---------- */
let checkMsg = "I'm OK";
document.querySelectorAll(".quick-btn").forEach((b) => b.addEventListener("click", () => {
  checkMsg = b.dataset.msg;
  document.querySelectorAll(".quick-btn").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", x === b); });
}));
$("btn-checkin").addEventListener("click", () => openCheckIn(""));

function openCheckIn(askedBy) {
  $("checkin-title").textContent = askedBy ? `${askedBy} is asking: Wer na U?` : "Check in";
  $("checkin-sub").textContent = askedBy ? "Reply with one tap. Your location is included." : "Let your family know how you are. Your location is included.";
  $("in-checkin-note").value = "";
  if (!$("dlg-checkin").open) $("dlg-checkin").showModal();
}

$("btn-checkin-send").addEventListener("click", async () => {
  const fix = S.lastFix;
  const e = { uid: S.uid, name: S.profile.name, type: "checkin", msg: checkMsg, ts: serverTimestamp() };
  const note = $("in-checkin-note").value.trim();
  if (note) e.note = note;
  if (fix) { e.lat = fix.latitude; e.lng = fix.longitude; writeLocation(fix); }
  push(ref(db, `events/${S.cid}`), e).catch((err) => console.error(err)); // queued if offline
  $("dlg-checkin").close();
  toast(S.online ? "Check-in sent to your family" : "Check-in will send when you're back online");
});

function lastCheckIn(uid) {
  let best = null;
  for (const e of Object.values(S.events)) {
    if (e.type === "checkin" && e.uid === uid && (!best || e.ts > best.ts)) best = e;
  }
  return best && Date.now() - best.ts < 60 * 60_000 ? best : null;
}

const lastPing = {};
async function askToCheckIn(uid, name) {
  if (lastPing[uid] && Date.now() - lastPing[uid] < 60_000) { toast(`You just asked ${name}. Give them a minute.`); return; }
  lastPing[uid] = Date.now();
  try {
    await push(ref(db, `events/${S.cid}`), { uid: S.uid, name: S.profile.name, type: "ping", to: uid, toName: name, ts: serverTimestamp() });
    toast(`Asked ${name}: Wer na U?`);
  } catch (e) { console.error(e); toast("Couldn't send. Check your internet."); }
}

// Someone asked me: send a fresh location right away, then let me reply.
function answerPing(e) {
  if (S.lastFix) writeLocation(S.lastFix);
  if (Haptics) Haptics.vibrate({ duration: 500 }).catch(() => {});
  if (S.visible) openCheckIn(e.name);
  else { S.pendingOpen = "checkin"; S.pendingPing = e.name; }
}

/* ---------- Emergency info ---------- */
const MED_FIELDS = [["blood", "md-blood", "Blood type"], ["allergies", "md-allergies", "Allergies"], ["meds", "md-meds", "Medicines"],
  ["conditions", "md-conditions", "Conditions"], ["contact", "md-contact", "Emergency contact"], ["contactNum", "md-contact-num", "Contact number"], ["notes", "md-notes", "Notes"]];

$("btn-medical").addEventListener("click", () => {
  const mine = (S.circle && S.circle.medical && S.circle.medical[S.uid]) || {};
  for (const [k, id] of MED_FIELDS) $(id).value = mine[k] || "";
  $("dlg-medical").showModal();
});
$("btn-medical-save").addEventListener("click", async () => {
  const data = {};
  for (const [k, id] of MED_FIELDS) { const v = $(id).value.trim(); if (v) data[k] = v; }
  try {
    await set(ref(db, `circles/${S.cid}/medical/${S.uid}`), Object.keys(data).length ? data : null);
    $("dlg-medical").close();
    toast("Emergency info saved");
  } catch (e) { console.error(e); toast("Couldn't save. Check your internet."); }
});

function showMedical(uid) {
  const m = S.circle.medical && S.circle.medical[uid];
  if (!m) return;
  const name = S.circle.members[uid] ? S.circle.members[uid].name : "";
  $("medview-title").textContent = `${name}'s emergency info`;
  $("medview-list").innerHTML = MED_FIELDS.filter(([k]) => m[k] && k !== "contactNum")
    .map(([k, , label]) => `<dt>${label}</dt><dd>${esc(m[k])}${k === "contact" && m.contactNum ? `, ${esc(m.contactNum)}` : ""}</dd>`).join("");
  const call = $("medview-call");
  if (m.contactNum) { call.href = `tel:${m.contactNum.replace(/[^\d+]/g, "")}`; call.textContent = `Call ${m.contact || "emergency contact"}`; call.hidden = false; }
  else call.hidden = true;
  $("dlg-medview").showModal();
}

/* ---------- Bluetooth finder (no internet needed) ---------- */
let finderTimer = null;
const finderPrev = {};
$("btn-finder").addEventListener("click", openFinder);
$("dlg-finder").addEventListener("close", () => {
  clearInterval(finderTimer); finderTimer = null;
  if (BG && BG.wnuFinder) BG.wnuFinder({ on: false }).catch(() => {});
});

function openFinder() {
  $("dlg-finder").showModal();
  if (!BG || !BG.wnuFinder) { $("finder-list").innerHTML = `<p class="empty-state">The finder works in the Android app.</p>`; return; }
  if (store.get("ble") !== "on" || store.get("sharing") !== "on") {
    $("finder-list").innerHTML = `<p class="empty-state">Turn on <b>Share my location</b> and <b>Bluetooth nearby network</b> in Settings first. The person you're looking for needs them on too.</p>`;
    return;
  }
  BG.wnuFinder({ on: true }).catch(() => {});
  pollFinder();
  finderTimer = setInterval(pollFinder, 1000);
}

function closeness(rssi) {
  if (rssi >= -60) return { label: "Very close", hint: "within a few steps", bars: 4 };
  if (rssi >= -70) return { label: "Close", hint: "about 2 to 5 meters", bars: 3 };
  if (rssi >= -80) return { label: "Nearby", hint: "about 5 to 15 meters", bars: 2 };
  return { label: "Far", hint: "15 meters or more", bars: 1 };
}

async function pollFinder() {
  let r;
  try { r = await BG.wnuNearby(); } catch { return; }
  const list = $("finder-list");
  const near = (r && r.nearby) || {};
  const ids = Object.keys(near).filter((u) => S.circle && S.circle.members && S.circle.members[u]);
  if (!ids.length) {
    list.innerHTML = `<p class="empty-state">${r && r.listening ? "Listening… No family phone in Bluetooth range yet. Walk around slowly." : "Bluetooth isn't listening. Check that Bluetooth is on."}</p>`;
    return;
  }
  ids.sort((a, b) => near[b].rssi - near[a].rssi);
  list.innerHTML = ids.map((u) => {
    const m = S.circle.members[u];
    const n = near[u];
    const c = closeness(n.rssi);
    const prev = finderPrev[u];
    let trend = "";
    if (prev && Date.now() - prev.t > 2500) {
      if (n.rssi > prev.rssi + 3) trend = "Warmer: you're getting closer";
      else if (n.rssi < prev.rssi - 3) trend = "Colder: you're moving away";
      finderPrev[u] = { rssi: n.rssi, t: Date.now() };
    } else if (!prev) finderPrev[u] = { rssi: n.rssi, t: Date.now() };
    const bars = [1, 2, 3, 4].map((i) => `<span class="${i <= c.bars ? "on" : ""}"></span>`).join("");
    return `<div class="finder-row">
      <span class="avatar" style="background:${esc(m.color || PALETTE[0])}">${esc(initials(m.name))}</span>
      <span class="grow"><b>${esc(m.name)}</b><br><span class="muted">${c.label}, ${c.hint}${n.ago > 8000 ? " (signal lost)" : ""}</span>${trend ? `<br><span class="trend">${trend}</span>` : ""}</span>
      <span class="bars" role="img" aria-label="${c.label}">${bars}</span>
    </div>`;
  }).join("");
}
