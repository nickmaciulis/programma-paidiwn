const PROJECT_ID = "family-weekly-schedule-37b78";
const API_KEY = "AIzaSyCig9FSEYEceYgA-fh9CLYdIjuMmkYBeqk";
const DOC_URL = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/family_schedules/main`;

// Μετατροπή από Firestore REST format σε κανονικό JS object
function fromFs(val) {
  if (!val || typeof val !== "object") return null;
  if ("nullValue" in val) return null;
  if ("booleanValue" in val) return Boolean(val.booleanValue);
  if ("integerValue" in val) return Number(val.integerValue);
  if ("doubleValue" in val) return Number(val.doubleValue);
  if ("stringValue" in val) return String(val.stringValue);
  if ("arrayValue" in val) {
    return (val.arrayValue.values || []).map(fromFs);
  }
  if ("mapValue" in val) {
    const obj = {};
    const fields = val.mapValue.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      obj[k] = fromFs(v);
    }
    return obj;
  }
  return null;
}

// Μετατροπή από JS object πίσω σε Firestore REST format
function toFs(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === "string") return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFs) } };
  }
  if (typeof val === "object") {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFs(v);
    }
    return { mapValue: { fields } };
  }
  return { nullValue: null };
}

// Τρέχουσα ώρα Ελλάδας (Europe/Athens — διαχειρίζεται αυτόματα χειμερινή/θερινή ώρα)
function getAthensNow() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Athens",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    dayOfWeek: dayMap[parts.weekday],
    nowMinutes: hour * 60 + minute
  };
}

function timeToMinutes(t) {
  if (typeof t !== "string" || !t.includes(":")) return -1;
  const [h, m] = t.split(":").map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : -1;
}

function getMapsUrl(pin) {
  if (!pin) return "";
  const urlMatch = String(pin.url || pin.query || "").match(/https?:\/\/\S+/i);
  if (urlMatch) return urlMatch[0];
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(pin.query || pin.name || "")}`;
}

async function main() {
  const res = await fetch(`${DOC_URL}?key=${API_KEY}`);
  if (!res.ok) {
    throw new Error(`Firestore GET failed: ${res.status} ${await res.text()}`);
  }
  const doc = await res.json();
  const data = fromFs({ mapValue: { fields: doc.fields || {} } });

  const ps = data.pushSettings || {};
  if (!ps.enabled || ps.reminder10m === false || !ps.familyCode) {
    console.log("Οι υπενθυμίσεις -10λ είναι απενεργοποιημένες.");
    return;
  }

  const cleanCode = String(ps.familyCode).trim().replace(/[^a-zA-Z0-9_-]/g, "");
  if (!cleanCode) return;

  const { dateStr, dayOfWeek, nowMinutes } = getAthensNow();
  const children = Array.isArray(data.children) ? data.children : [];
  const pins = Array.isArray(data.pins) ? data.pins : [];
  const activities = Array.isArray(data.activities) ? data.activities : [];

  let changed = false;

  for (const act of activities) {
    if (!act || act.cancelled || Number(act.day) !== dayOfWeek) continue;

    const child = children.find((c) => c.id === act.childId) || { name: "Παιδί" };
    const pin = (act.pinId && pins.find((p) => p.id === act.pinId)) || act.customPin || null;

    for (const legKey of ["dropoff", "pickup"]) {
      const leg = act[legKey];
      if (!leg || leg.status !== "confirmed" || leg.completed || !leg.assignee) continue;

      const timeStr = legKey === "dropoff" ? act.startTime : act.endTime;
      const legMin = timeToMinutes(timeStr);
      if (legMin < 0) continue;

      const diffMin = legMin - nowMinutes;
      // Παράθυρο 1 έως 15 λεπτά πριν την ώρα (καλύπτει τυχόν μικρή καθυστέρηση του cron)
      if (diffMin < 1 || diffMin > 15) continue;

      const sentKey = `${dateStr}:${timeStr}:${leg.assignee}`;
      if (leg.reminderSentKey === sentKey) continue;

      const legLabel = legKey === "dropoff" ? "Πήγαινε" : "Έλα";
      const payload = {
        topic: `${cleanCode}-${leg.assignee}`,
        title: `⏰ Σε ${diffMin} λεπτά: ${act.title} (${child.name})`,
        message: `${legLabel} στις ${timeStr}${pin ? ` • 📍 ${pin.name}` : ""}`,
        priority: 4
      };
      if (pin) payload.click = getMapsUrl(pin);

      const ntfyRes = await fetch("https://ntfy.sh", {
        method: "POST",
        body: JSON.stringify(payload)
      });

      if (ntfyRes.ok) {
        leg.reminderSentKey = sentKey;
        changed = true;
        console.log(`Στάλθηκε υπενθύμιση: ${act.title} (${legLabel}) -> ${leg.assignee}`);
      } else {
        console.error(`Αποτυχία ntfy: ${ntfyRes.status}`);
      }
    }
  }

  if (changed) {
    const patchUrl = `${DOC_URL}?updateMask.fieldPaths=activities&key=${API_KEY}`;
    const patchRes = await fetch(patchUrl, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields: { activities: toFs(activities) } })
    });
    if (!patchRes.ok) {
      throw new Error(`Firestore PATCH failed: ${patchRes.status} ${await patchRes.text()}`);
    }
    console.log("Ενημερώθηκε το Firestore.");
  } else {
    console.log("Καμία εκκρεμής υπενθύμιση αυτή τη στιγμή.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
