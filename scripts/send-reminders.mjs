const PROJECT_ID = "family-weekly-schedule-37b78";
const API_KEY = "AIzaSyCig9FSEYEceYgA-fh9CLYdIjuMmkYBeqk";
const DOC_URL = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/family_schedules/main`;

const FETCH_TIMEOUT_MS = 10000;
// Παράθυρο υπενθύμισης: από 18 λεπτά πριν έως και 2 λεπτά μετά (καλύπτει καθυστερήσεις cron του GitHub Actions)
const MIN_DIFF_MINUTES = -2;
const MAX_DIFF_MINUTES = 18;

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

// Τρέχουσα ώρα Ελλάδας (Europe/Athens — χειμερινή & θερινή ώρα αυτόματα)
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
    nowMinutes: hour * 60 + minute,
    timeLabel: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`
  };
}

function timeToMinutes(t) {
  if (typeof t !== "string" || !t.includes(":")) return -1;
  const [h, m] = t.split(":").map(Number);
  return Number.isFinite(h) && Number.isFinite(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59
    ? h * 60 + m
    : -1;
}

function getMapsUrl(pin) {
  if (!pin) return "";
  const urlMatch = String(pin.url || pin.query || "").match(/https?:\/\/\S+/i);
  if (urlMatch) return urlMatch[0];
  const q = String(pin.query || pin.name || "").trim();
  return q ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}` : "";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Αξιόπιστη αποστολή στο ntfy.sh με JSON headers, timeout & retry
async function postToNtfy(payload, maxAttempts = 2) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch("https://ntfy.sh", {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8"
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });

      if (res.ok) return true;

      const errText = await res.text().catch(() => "");
      console.warn(`ntfy HTTP ${res.status} (προσπάθεια ${attempt}/${maxAttempts}): ${errText}`);

      // Retry μόνο σε rate-limit (429) ή προσωρινό σφάλμα server (5xx)
      if (attempt < maxAttempts && (res.status === 429 || res.status >= 500)) {
        await sleep(1500 * attempt);
        continue;
      }
      return false;
    } catch (err) {
      console.warn(`ntfy σφάλμα δικτύου (προσπάθεια ${attempt}/${maxAttempts}):`, err.message || err);
      if (attempt < maxAttempts) {
        await sleep(1500 * attempt);
        continue;
      }
      return false;
    }
  }
  return false;
}

async function fetchScheduleDoc() {
  const res = await fetch(`${DOC_URL}?key=${API_KEY}`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  if (!res.ok) {
    throw new Error(`Firestore GET failed: ${res.status} ${await res.text()}`);
  }
  const doc = await res.json();
  return {
    updateTime: doc.updateTime || "",
    data: fromFs({ mapValue: { fields: doc.fields || {} } })
  };
}

// Ασφαλής αποθήκευση των reminderSentKey χωρίς να χάνονται ταυτόχρονες αλλαγές από τα κινητά
async function saveSentKeysSafely(sentUpdates, initialActivities, initialUpdateTime) {
  let activitiesToSave = initialActivities;
  let targetUpdateTime = initialUpdateTime;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const params = new URLSearchParams({
      "updateMask.fieldPaths": "activities",
      key: API_KEY
    });
    if (targetUpdateTime) {
      params.set("currentDocument.updateTime", targetUpdateTime);
    }

    const patchRes = await fetch(`${DOC_URL}?${params.toString()}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ fields: { activities: toFs(activitiesToSave) } }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });

    if (patchRes.ok) {
      console.log("Ενημερώθηκε με ασφάλεια το Firestore.");
      return;
    }

    // 400 / 409 σημαίνει συνήθως ότι το έγγραφο τροποποιήθηκε μόλις από κάποιο κινητό:
    // Ξαναδιαβάζουμε τα φρέσκα δεδομένα και περνάμε μόνο τα νέα reminderSentKey
    if (attempt === 1 && (patchRes.status === 400 || patchRes.status === 409)) {
      console.log("Το πρόγραμμα άλλαξε παράλληλα από συσκευή — επανασυγχρονισμός πριν το PATCH...");
      const fresh = await fetchScheduleDoc();
      targetUpdateTime = fresh.updateTime;
      activitiesToSave = Array.isArray(fresh.data.activities) ? fresh.data.activities : [];

      for (const upd of sentUpdates) {
        const found = activitiesToSave.find((a) => a && a.id === upd.actId);
        if (found && found[upd.legKey]) {
          found[upd.legKey].reminderSentKey = upd.sentKey;
        }
      }
      continue;
    }

    throw new Error(`Firestore PATCH failed: ${patchRes.status} ${await patchRes.text()}`);
  }
}

async function main() {
  const { updateTime, data } = await fetchScheduleDoc();

  const ps = data.pushSettings || {};
  if (!ps.enabled || ps.reminder10m === false || !ps.familyCode) {
    console.log("Οι υπενθυμίσεις -10λ είναι απενεργοποιημένες.");
    return;
  }

  const cleanCode = String(ps.familyCode).trim().replace(/[^a-zA-Z0-9_-]/g, "");
  if (!cleanCode) return;

  const notifyBoth = Boolean(ps.notifyBoth);
  const { dateStr, dayOfWeek, nowMinutes, timeLabel } = getAthensNow();
  console.log(`Έλεγχος υπενθυμίσεων (${dateStr} ${timeLabel} Ελλάδας, ημέρα=${dayOfWeek})...`);

  const children = Array.isArray(data.children) ? data.children : [];
  const pins = Array.isArray(data.pins) ? data.pins : [];
  const activities = Array.isArray(data.activities) ? data.activities : [];

  const sentUpdates = [];

  for (const act of activities) {
    if (!act || act.cancelled || Number(act.day) !== dayOfWeek) continue;

    const child = children.find((c) => c.id === act.childId) || { name: "Παιδί" };
    const pin = (act.pinId && pins.find((p) => p.id === act.pinId)) || act.customPin || null;
    const mapsUrl = getMapsUrl(pin);

    for (const legKey of ["dropoff", "pickup"]) {
      const leg = act[legKey];
      if (!leg || leg.completed) continue;

      let targetRoles = [];
      let ownerTag = "";

      if (leg.status === "confirmed" && (leg.assignee === "dad" || leg.assignee === "mom")) {
        targetRoles = notifyBoth ? ["dad", "mom"] : [leg.assignee];
        ownerTag = leg.assignee;
      } else if (leg.status === "other" && leg.otherName && notifyBoth) {
        // Αν έχει επιλεγεί αποστολή και στους 2 γονείς, υπενθυμίζει και τα δρομολόγια Τρίτων (π.χ. Παππούς/Γιαγιά)
        targetRoles = ["dad", "mom"];
        ownerTag = `other:${leg.otherName}`;
      } else {
        continue;
      }

      const timeStr = legKey === "dropoff" ? act.startTime : act.endTime;
      const legMin = timeToMinutes(timeStr);
      if (legMin < 0) continue;

      const diffMin = legMin - nowMinutes;
      if (diffMin < MIN_DIFF_MINUTES || diffMin > MAX_DIFF_MINUTES) continue;

      const sentKey = `${dateStr}:${timeStr}:${ownerTag}`;
      if (leg.reminderSentKey === sentKey) continue;

      const legLabel = legKey === "dropoff" ? "Πήγαινε" : "Έλα";
      const timingPrefix = diffMin <= 0 ? "⏰ Τώρα" : `⏰ Σε ${diffMin} λεπτά`;
      const whoSuffix = leg.status === "other" && leg.otherName ? ` (👴 ${leg.otherName})` : "";

      const results = await Promise.all(
        targetRoles.map((role) => {
          const payload = {
            topic: `${cleanCode}-${role}`,
            title: `${timingPrefix}: ${act.title} (${child.name})`,
            message: `${legLabel} στις ${timeStr}${whoSuffix}${pin ? ` • 📍 ${pin.name}` : ""}`,
            priority: 4
          };
          if (mapsUrl) payload.click = mapsUrl;
          return postToNtfy(payload);
        })
      );

      if (results.some(Boolean)) {
        leg.reminderSentKey = sentKey;
        sentUpdates.push({ actId: act.id, legKey, sentKey });
        console.log(`✅ Στάλθηκε υπενθύμιση: ${act.title} (${legLabel} ${timeStr}) -> ${targetRoles.join(", ")}`);
      } else {
        console.error(`❌ Αποτυχία αποστολής ntfy για: ${act.title} (${legLabel})`);
      }
    }
  }

  if (sentUpdates.length > 0) {
    await saveSentKeysSafely(sentUpdates, activities, updateTime);
  } else {
    console.log("Καμία εκκρεμής υπενθύμιση αυτή τη στιγμή.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
