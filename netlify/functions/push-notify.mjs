// Scheduled function — runs twice daily (8am and 6pm ET, UTC cron below).
// Reads all stored subscriptions, checks which bills are due today/tomorrow,
// and sends web push notifications.
// Functions v2 format — Netlify Blobs auto-configures here.

import { getStore } from "@netlify/blobs";
import webpush from "web-push";

// 12:00 & 22:00 UTC = 8am & 6pm EDT (7am/5pm EST in winter)
export const config = { schedule: "0 12,22 * * *" };

// VAPID keys — public key is also in app.js client-side
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;

// Determine if a bill is due on a given day-of-month in a given month
function isBillDueOn(bill, day, month, year) {
  // Due on the 31st means the last day of shorter months
  if (Math.min(bill.dueDay, new Date(year, month + 1, 0).getDate()) !== day) return false;
  const freq = bill.frequency || "monthly";
  if (freq === "monthly") return true;
  if (freq === "once") {
    // One-time bills only fire in their creation month/year (legacy without startYear: allow)
    return bill.startYear === undefined ? true : (month === (bill.startMonth || 0) && year === bill.startYear);
  }
  if (freq === "quarterly") {
    const startM = bill.startMonth || 0;
    return ((month - startM) % 3 + 3) % 3 === 0;
  }
  if (freq === "yearly") return month === (bill.startMonth || 0);
  return true;
}

// Already paid? paidKeys come from the client: "billId:year-month"
function isPaidKey(paidKeys, bill, month, year) {
  return (paidKeys || []).includes(`${bill.id}:${year}-${month}`);
}

function fmt(n) {
  return "$" + Number(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export default async () => {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
    console.error("VAPID keys not set in environment variables");
    return new Response("VAPID keys missing", { status: 500 });
  }
  webpush.setVapidDetails("mailto:npar1234@live.com", VAPID_PUBLIC, VAPID_PRIVATE);

  const store = getStore("push-subscriptions");
  const { blobs } = await store.list();

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);

  let sent = 0;
  let errors = 0;

  for (const blob of blobs) {
    try {
      const data = await store.get(blob.key, { type: "json" });
      if (!data || !data.subscription) continue;

      const notifications = [];

      // Bills due today — skip anything already paid, and autopay bills (they clear themselves)
      const dueToday = (data.bills || []).filter(b =>
        isBillDueOn(b, today.getDate(), today.getMonth(), today.getFullYear())
        && !isPaidKey(data.paidKeys, b, today.getMonth(), today.getFullYear())
        && b.payMethod !== "autopay"
      );
      if (dueToday.length > 0) {
        const total = dueToday.reduce((s, b) => s + Number(b.amount), 0);
        const names = dueToday.length <= 3 ? dueToday.map(b => b.name).join(", ") : `${dueToday.length} bills`;
        notifications.push({
          title: `${names} due today`,
          body: `${fmt(total)} total due`,
          tag: `bills-today-${today.toISOString().slice(0, 10)}`,
          // Enables the "✓ Mark Paid" notification action in the service worker
          billIds: dueToday.map(b => b.id),
          month: today.getMonth(),
          year: today.getFullYear(),
        });
      }

      // Bills due tomorrow — skip already-paid (heads-up still fires for autopay so funds are ready)
      const dueTmrw = (data.bills || []).filter(b =>
        isBillDueOn(b, tomorrow.getDate(), tomorrow.getMonth(), tomorrow.getFullYear())
        && !isPaidKey(data.paidKeys, b, tomorrow.getMonth(), tomorrow.getFullYear())
      );
      if (dueTmrw.length > 0) {
        const total = dueTmrw.reduce((s, b) => s + Number(b.amount), 0);
        const names = dueTmrw.length <= 3 ? dueTmrw.map(b => b.name).join(", ") : `${dueTmrw.length} bills`;
        notifications.push({
          title: `${names} due tomorrow`,
          body: `${fmt(total)} total — heads up!`,
          tag: `bills-tmrw-${tomorrow.toISOString().slice(0, 10)}`,
        });
      }

      // Incomes due today (monthly only server-side)
      const incToday = (data.incomes || []).filter(i =>
        i.payDay === today.getDate() && (!i.frequency || i.frequency === "monthly")
      );
      if (incToday.length > 0) {
        const total = incToday.reduce((s, i) => s + Number(i.amount), 0);
        const names = incToday.map(i => i.source).join(", ");
        notifications.push({
          title: `${names} expected today`,
          body: `${fmt(total)} incoming`,
          tag: `income-today-${today.toISOString().slice(0, 10)}`,
        });
      }

      for (const notif of notifications) {
        try {
          await webpush.sendNotification(data.subscription, JSON.stringify(notif));
          sent++;
        } catch (pushErr) {
          // 410 Gone = subscription expired, clean up
          if (pushErr.statusCode === 410 || pushErr.statusCode === 404) {
            await store.delete(blob.key);
          }
          errors++;
        }
      }
    } catch (e) {
      console.error(`Error processing ${blob.key}:`, e.message);
      errors++;
    }
  }

  console.log(`Push notify complete: ${sent} sent, ${errors} errors, ${blobs.length} subscribers`);
  return new Response(JSON.stringify({ sent, errors }), { status: 200 });
};
