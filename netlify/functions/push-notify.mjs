// Scheduled function: runs hourly, sends each phone its reminders at that phone's local hour.
// The app writes the reminders in full (buildNotices in app.js); this only picks and sends.
//   morning: the hour chosen in Settings (default 8 AM)
//   evening: 5 PM, only for bills due today that still aren't marked paid
// Functions v2 format — Netlify Blobs auto-configures here.

import { getStore } from "@netlify/blobs";
import webpush from "web-push";

export const config = { schedule: "0 * * * *" };

const EVENING = 17;
const DEFAULT_TZ = "America/Los_Angeles";

// Local date and hour on the phone
export function localClock(now, tz) {
  let f;
  const opt = { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" };
  try { f = new Intl.DateTimeFormat("en-US", { ...opt, timeZone: tz || DEFAULT_TZ }); }
  catch { f = new Intl.DateTimeFormat("en-US", { ...opt, timeZone: DEFAULT_TZ }); }
  const p = Object.fromEntries(f.formatToParts(now).map(x => [x.type, x.value]));
  return { iso: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

// Which batch is due now. One hour of slack, so a late or skipped run still gets sent.
export function slotFor(hour, morning) {
  if (hour === morning || hour === morning + 1) return "am";
  if (hour === EVENING || hour === EVENING + 1) return "pm";
  return null;
}

// Phones that haven't opened the new version yet still have the old record: a raw bill list.
// Savings ids carry their real month and day (sav_<acct>_<month>_<day>); the old sender
// ignored that and alerted for every past deposit date, every month.
export function legacyNotices(data, iso) {
  const [y, mo, d] = iso.split("-").map(Number);
  const usd = n => "$" + Number(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",").replace(/\.00$/, "");
  const dueOn = dt => (data.bills || []).filter(b => {
    const m = dt.getUTCMonth(), yy = dt.getUTCFullYear(), day = dt.getUTCDate();
    const dim = new Date(Date.UTC(yy, m + 1, 0)).getUTCDate();
    if (Math.min(b.dueDay, dim) !== day) return false;
    if ((data.paidKeys || []).includes(`${b.id}:${yy}-${m}`)) return false;
    const sav = /^sav_[^_]+_(\d+)_(\d+)$/.exec(b.id);
    if (sav) return Number(sav[1]) === m && Number(sav[2]) === day;
    const start = b.startMonth || 0;
    if (b.frequency === "once") return b.startYear === undefined || (m === start && yy === b.startYear);
    if (b.frequency === "quarterly") return (m - start + 12) % 3 === 0;
    if (b.frequency === "yearly") return m === start;
    return true;
  });
  const make = (kind, lead, list) => ({
    kind,
    title: list.length === 1 ? `${lead}: ${list[0].name}` : `${lead}: ${list.length} ${kind === "auto" ? "payments" : "bills"}`,
    body: list.length === 1 ? usd(list[0].amount) : list.slice(0, 6).map(b => `${b.name}: ${usd(b.amount)}`).join("\n"),
  });
  const isAuto = b => b.payMethod === "autopay";
  const today = dueOn(new Date(Date.UTC(y, mo - 1, d))).filter(b => !isAuto(b));
  const tmrw = dueOn(new Date(Date.UTC(y, mo - 1, d + 1)));
  return [
    ["today", "Due today", today],
    ["tomorrow", "Due tomorrow", tmrw.filter(b => !isAuto(b))],
    ["auto", "Automatic tomorrow", tmrw.filter(isAuto)],
  ].filter(x => x[2].length).map(x => make(...x));
}

export default async () => {
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY } = process.env;
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    console.error("VAPID keys not set in environment variables");
    return new Response("VAPID keys missing", { status: 500 });
  }
  webpush.setVapidDetails("mailto:npar1234@live.com", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

  const store = getStore("push-subscriptions");
  const sentLog = getStore("push-sent"); // device → { am: iso, pm: iso }, so a batch goes out once
  const { blobs } = await store.list();
  const now = new Date();
  let sent = 0, errors = 0;

  for (const { key } of blobs) {
    try {
      const data = await store.get(key, { type: "json" });
      if (!data || !data.subscription) continue;
      const { iso, hour } = localClock(now, data.tz);
      const slot = slotFor(hour, data.hour || 8);
      if (!slot) continue;
      const log = (await sentLog.get(key, { type: "json" })) || {};
      if (log[slot] === iso) continue;

      const list = data.notices ? (data.notices[iso]?.[slot] || []) : slot === "am" ? legacyNotices(data, iso) : [];
      if (!list.length) continue;
      await sentLog.setJSON(key, { ...log, [slot]: iso }); // marked first: a missed alert beats a repeated one

      for (const n of list) {
        try {
          await webpush.sendNotification(data.subscription, JSON.stringify({
            title: n.title, body: n.body, tag: `${n.kind}-${iso}`, open: n.open || "",
            billIds: n.ids, month: n.m, year: n.y,
          }), { TTL: 8 * 3600 }); // phone off all day: drop it, don't deliver "today" tomorrow
          sent++;
        } catch (err) {
          errors++;
          if (err.statusCode === 410 || err.statusCode === 404) { await store.delete(key); break; } // subscription gone
        }
      }
    } catch (e) {
      console.error(`Error processing ${key}:`, e.message);
      errors++;
    }
  }
  console.log(`Push notify: ${sent} sent, ${errors} errors, ${blobs.length} subscribers`);
  return new Response(JSON.stringify({ sent, errors }), { status: 200 });
};
