const PROJECT_ID = "family-weekly-schedule-37b78";
const API_KEY = process.env.FIREBASE_API_KEY || "AIzaSyCig9FSEYEceYgA-fh9CLYdIjuMmkYBeqk";
const DOC_URL = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/family_schedules/main`;

function fromFs(v) {
  if (!v || typeof v !== "object") return null;
  if ("nullValue" in v) return null;
  if ("booleanValue" in v) return Boolean(v.booleanValue);
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("stringValue" in v) return String(v.stringValue);
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fromFs);
  if ("mapValue" in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) out[k] = fromFs(val);
    return out;
  }
  return null;
}

function toFs(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === "string") return { stringValue: val };
  if (Array.isArray(val)) return { arrayValue: { values: val.map(toFs) } };
  if (typeof val === "object") {
    const fields = {};
    for (const [k, v] of Object.entries(val)) fields[k] = toFs(v);
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

async function sendToNtfy(topic, title, message, priority = 4) {
  const cleanTopic = String(topic || "").trim();
  if (!cleanTopic) return false;

  try {
    const res = await fetch("https://ntfy.sh/", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        topic: cleanTopic,
        title: String(title || "Οικογενειακό Πρόγραμμα"),
        message: String(message || ""),
        priority: Number(priority) || 4
      })
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      console.error(`ntfy error (${cleanTopic}): HTTP ${res.status}`, errBody);
      return false;
    }
    console.log(`ntfy sent OK -> ${cleanTopic}`);
    return true;
  } catch (err) {
    console.error(`ntfy network error (${cleanTopic}):`, err);
    return false;
  }
}

function getAthensNow() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Athens",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(now);

  const get = (t) => parts.find(p => p.type === t)?.value || "";
  const wdMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    day: wdMap[get("weekday")] ?? now.getDay(),
    dateKey: `${get("year")}-${get("month")}-${get("day")}`,
    minutesNow: (Number(get("hour")) % 24) * 60 + Number(get("minute"))
  };
}

function timeToMinutes(t) {
  if (typeof t !== "string" || !t.includes(":")) return -1;
  const [h, m] = t.split(":").map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : -1;
}

async function main() {
  const getRes = await fetch(`${DOC_URL}?key=${API_KEY}`);
  if (!getRes.ok) throw new Error(`Firestore GET failed: ${getRes.status}`);
  const docJson = await getRes.json();
  const data = {};
  for (const [k, v] of Object.entries(docJson.fields || {})) data[k] = fromFs(v);

  const ps = data.pushSettings || {};
  const cleanCode = String(ps.familyCode || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
  const fieldsToUpdate = {};
  const updateMask = [];

  // 1. Αποστολή εκκρεμών ειδοποιήσεων από τα κουμπιά της εφαρμογής
  const pendingPushes = Array.isArray(data.pendingPushes) ? data.pendingPushes : [];
  if (pendingPushes.length > 0) {
    const remaining = [];
    const oneHourAgo = Date.now() - 60 * 60 * 1000;

    for (const item of pendingPushes) {
      const topics = Array.isArray(item?.topics) ? item.topics.filter(Boolean) : [];
      if (topics.length === 0) continue;

      const failedTopics = [];
      for (const topic of topics) {
        const ok = await sendToNtfy(topic, item.title, item.message, item.priority || 4);
        if (!ok) failedTopics.push(topic);
      }

      if (failedTopics.length > 0 && (Number(item.createdAt) || 0) > oneHourAgo) {
        remaining.push({ ...item, topics: failedTopics });
      }
    }

    fieldsToUpdate.pendingPushes = toFs(remaining);
    updateMask.push("pendingPushes");
    console.log(`Processed ${pendingPushes.length} queued push(es). Remaining: ${remaining.length}`);
  }

  // 2. Αυτόματες υπενθυμίσεις 10 λεπτών πριν
  const activities = Array.isArray(data.activities) ? data.activities : [];
  const children = Array.isArray(data.children) ? data.children : [];
  let activitiesChanged = false;

  if (ps.enabled && ps.reminder10m !== false && cleanCode) {
    const { day, dateKey, minutesNow } = getAthensNow();

    for (const act of activities) {
      if (act.cancelled || Number(act.day) !== day) continue;
      const childName = children.find(c => c.id === act.childId)?.name || "Παιδί";

      for (const legKey of ["dropoff", "pickup"]) {
        const leg = act[legKey];
        if (!leg || leg.completed || leg.reminderSentKey === dateKey) continue;

        const legTime = legKey === "dropoff" ? act.startTime : act.endTime;
        const legMin = timeToMinutes(legTime);
        if (legMin < 0) continue;

        const diff = legMin - minutesNow;
        if (diff >= 0 && diff <= 15) {
          const legLabel = legKey === "dropoff" ? "🚗 Πήγαινε" : "🏠 Έλα";
          const targetRoles = (leg.status === "confirmed" && leg.assignee && !ps.notifyBoth)
            ? [leg.assignee]
            : ["dad", "mom"];

          let allOk = true;
          for (const role of targetRoles) {
            const ok = await sendToNtfy(
              `${cleanCode}-${role}`,
              `⏰ Σε ${diff}λ: ${act.title} (${childName})`,
              `${legLabel} στις ${legTime}`,
              5
            );
            if (!ok) allOk = false;
          }

          if (allOk) {
            leg.reminderSentKey = dateKey;
            activitiesChanged = true;
          }
        }
      }
    }
  }

  if (activitiesChanged) {
    fieldsToUpdate.activities = toFs(activities);
    updateMask.push("activities");
  }

  if (updateMask.length > 0) {
    const maskParams = updateMask.map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join("&");
    const patchRes = await fetch(`${DOC_URL}?key=${API_KEY}&${maskParams}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields: fieldsToUpdate })
    });
    if (!patchRes.ok) {
      const errText = await patchRes.text().catch(() => "");
      throw new Error(`Firestore PATCH failed: ${patchRes.status} ${errText}`);
    }
    console.log("Firestore updated:", updateMask.join(", "));
  } else {
    console.log("Nothing to send.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
