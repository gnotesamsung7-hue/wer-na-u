// Wer na U? cloud functions: turn SOS, crash and place events into push notifications,
// so family members get them even when their app is fully closed.
const { onValueCreated } = require("firebase-functions/v2/database");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { initializeApp } = require("firebase-admin/app");
const { getDatabase } = require("firebase-admin/database");
const { getMessaging } = require("firebase-admin/messaging");

initializeApp();

const OPTIONS = { instance: "wer-na-u-2d99d-default-rtdb", region: "asia-southeast1" };

async function notifyFamily(cid, exceptUid, title, body, channelId, data, onlyUid) {
  const db = getDatabase();
  const snap = await db.ref(`tokens/${cid}`).get();
  const targets = [];
  snap.forEach((child) => {
    if (child.key === exceptUid || typeof child.val() !== "string") return;
    if (onlyUid && child.key !== onlyUid) return;
    targets.push([child.key, child.val()]);
  });
  if (!targets.length) return;

  const res = await getMessaging().sendEachForMulticast({
    tokens: targets.map(([, t]) => t),
    notification: { title, body },
    data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v ?? "")])),
    android: {
      priority: "high",
      ttl: 3600 * 1000,
      notification: { channelId, sound: "default", defaultVibrateTimings: true, icon: "ic_stat_notify", color: "#D9480F" },
    },
  });

  // Forget phones that uninstalled the app.
  const stale = {};
  res.responses.forEach((r, i) => {
    const code = r.error && r.error.code;
    if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") {
      stale[`tokens/${cid}/${targets[i][0]}`] = null;
    }
  });
  if (Object.keys(stale).length) await db.ref().update(stale);
}

exports.onSos = onValueCreated({ ...OPTIONS, ref: "/sos/{cid}/{sid}" }, async (event) => {
  const s = event.data.val() || {};
  if (!s.active) return;
  const name = s.name || "Someone";
  const crash = s.type === "crash";
  await notifyFamily(
    event.params.cid, s.uid,
    crash ? `${name} may have been in a crash` : `SOS: ${name} needs help`,
    crash ? "Their phone detected a hard impact and they didn't respond. Open Wer na U? to see where they are."
          : "They pressed SOS. Open Wer na U? to see where they are.",
    "sos",
    { kind: "sos", sid: event.params.sid, uid: s.uid, lat: s.lat, lng: s.lng }
  );
});

exports.onEvent = onValueCreated({ ...OPTIONS, ref: "/events/{cid}/{eid}" }, async (event) => {
  const e = event.data.val() || {};
  const name = e.name || "Someone";
  const cid = event.params.cid;
  if (e.type === "ping") {
    // "Wer na U?" goes only to the person being asked.
    await notifyFamily(cid, e.uid, `${name} is asking: Wer na U?`, "Tap to check in with one tap.", "sos",
      { kind: "ping", fromName: name, from: e.uid }, e.to);
    return;
  }
  let title, body = "Open Wer na U? to see the map.", channel = "places", kind = "place";
  if (e.type === "checkin") { title = `${name} checked in: ${e.msg}`; if (e.note) body = e.note; kind = "info"; }
  else if (e.type === "battery") { title = `${name}'s phone battery is low (${Math.round((e.level || 0) * 100)}%)`; body = "Their location may stop updating soon."; kind = "info"; }
  else title = `${name} ${e.type === "arrive" ? "arrived at" : "left"} ${e.place || "a place"}`;
  await notifyFamily(cid, e.uid, title, body, channel, { kind, uid: e.uid, pid: e.pid, type: e.type });
});

// Bluetooth network sightings are only useful for a day; clear anything older than 2 days.
exports.cleanSightings = onSchedule({ schedule: "every 24 hours", region: "asia-southeast1" }, async () => {
  const db = getDatabase();
  const cutoff = Date.now() - 2 * 86400_000;
  const snap = await db.ref("sightings").get();
  const updates = {};
  snap.forEach((tok) => {
    let keep = false;
    tok.forEach((s) => { if ((s.child("ts").val() || 0) >= cutoff) keep = true; });
    if (!keep) updates[tok.key] = null;
  });
  if (Object.keys(updates).length) await db.ref("sightings").update(updates);
});
