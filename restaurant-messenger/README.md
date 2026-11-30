# Restaurant Messenger

Send texts and emails to your customers in bulk, and send automatic **weather-habit reminders**:
a customer who ordered a cappuccino on a rainy day gets a text on the next rainy morning, naming their cappuccino.

## What it does

- **Customer list with proof of consent**: import customers from a CSV. Each opt-in is stored with how and when the customer agreed. Every opt-in and opt-out goes into a permanent consent log you can download.
- **Order history**: import a sales/item report from your POS. Each order is tagged with the weather **at the hour it was placed** (rain at 11 PM doesn't make a morning coffee a "rainy" order).
- **Real habits, not one-offs**: a customer qualifies for a weather reminder only if they ordered the item in that weather several times (default 3) and pick it at least as often in that weather as usual. Recent orders count more, and add-ons like "Oat milk" and "Extra shot" are ignored.
- **Daily weather reminders**: each morning it checks the forecast **for your open hours** and queues reminders for matching customers. Unsent reminders are dropped at the end of the day, never sent late.
- **Blasts**: text and/or email everyone, or a filtered group.
- **Safety built into every send**:
  - No message goes out outside your sending hours (default 9 AM-8 PM; the app won't allow anything outside 8 AM-9 PM).
  - Frequency limits per customer apply across blasts and reminders (default 1 a day, 3 a week).
  - Opt-outs are honored whether the customer texts STOP or writes "please stop texting me". Other replies land in an **Inbox**.
  - Delivery reports from Twilio/SendGrid are recorded. Landlines and bounced emails are flagged and skipped, spam complaints opt the customer out, and T-Mobile daily-limit failures on blasts retry the next day.
  - Sending runs from a queue in the database, so a restart never loses track of a campaign and never double-texts.
  - Email has one-click unsubscribe (Gmail/Yahoo requirement), your address, and an unsubscribe link.
- **Operations**: daily database backups (last 14 kept), login lockout after repeated wrong passwords, an alert email if the daily run fails, and a "Stop" button on any campaign still sending.
- **Dry-run mode**: until you add Twilio/SendGrid keys, messages are only logged (see History).

Weather comes from [Open-Meteo](https://open-meteo.com) (free, no key needed).

## Measuring results

The **Results** tab shows whether messages bring in extra visits, not just visits that would have happened anyway.

- **Held-back group**: each weather reminder randomly holds back 10% of the customers who qualified (Settings → Measuring results). They get nothing. Blasts do the same unless you untick the box. Customers who were held back still count toward the reminder cooldown, so both groups are treated the same afterwards.
- **What's compared**: the share of each group that visited within the window (same day for reminders, 7 days for blasts), what they spent, whether they bought the suggested item, and offer-code use.
- **Extra visits / revenue** = the difference between the two groups × number of people messaged. **Revenue per $1** compares that against message cost (set your real per-text cost in Settings).
- **Result** uses a standard significance test. It says "Working" only when the difference is very unlikely to be chance (p < 0.05). Individual reminder days are small, so judge by the **By reminder** totals. With 10% held back, expect to need a few weeks of reminders before results are clear.
- **Needs order data**: a campaign is only counted once orders through the end of its window are imported (CSV or webhook). Import an **Amount** column for revenue and a **Promo / discount code** column for code tracking.
- **Offer codes**: put `{code}` in a message and set the code on the reminder or blast. Set up the same code as a discount in Valor POS and make sure cashiers enter it, so it appears in your sales export.

## Run it

Requires Node.js 22.5 or newer.

```bash
cd restaurant-messenger
npm install
cp .env.example .env        # then edit: set ADMIN_PASSWORD and TZ at minimum
npm start
```

Open http://localhost:3000 and log in as `admin` with your `ADMIN_PASSWORD`.

Then:
1. **Settings**: enter the restaurant name, mailing address, latitude/longitude (right-click the restaurant in Google Maps to copy them), opening hours, and your sending hours (check your state's rules).
2. **Import**: upload your customer CSV, then your order history CSV. You can try it with the files in `sample-data/` first.
3. **Weather reminders**: edit the messages, click **Who would get this?**, and use **Test run** to check the results in History.
4. When it looks right, add your Twilio/SendGrid keys to `.env`, restart, and turn on **Send weather reminders automatically** in Settings.

Run the tests with `npm test`.

## Getting data out of Valor POS

The app accepts plain CSV files, so it doesn't depend on any one POS.

1. **Customers**: export your customer list from the Valor portal (or from your loyalty/marketing tool, if that's where the 3,000 customers live).
2. **Order history**: export an item-level sales report that includes **date/time**, **customer phone or email**, and **item name**. An order ID helps but isn't required. The importer guesses which column is which, and you can correct it before importing.
3. **Ongoing orders**: either re-import a fresh export now and then (duplicate order IDs are skipped), or have orders sent live to the webhook:

```
POST https://your-server/api/webhooks/order
X-Webhook-Secret: <WEBHOOK_SECRET>
Content-Type: application/json

{ "order_id": "12345", "ordered_at": "2026-11-30T08:15:00-05:00",
  "customer": { "first_name": "Ana", "phone": "555-123-4567", "email": "ana@example.com" },
  "items": ["Cappuccino", "Almond croissant"] }
```

Ask Valor support whether your account can export orders with customer info, and whether it offers an API or webhooks for new orders.
If it does, the integration only needs to send orders in this format, either through a small script or a Zapier/Make zap.

**Important:** habits only work for orders linked to a customer (phone or email). Ask for a phone number at checkout or use a loyalty program, and give customers a way to sign up for texts there.

## Going live

**Texts (Twilio)**
1. Create a Twilio account and buy a local or toll-free number.
2. Complete **A2P 10DLC** registration (local numbers) or **toll-free verification**. US carriers block unregistered marketing texts, and approval takes from a few days to a couple of weeks.
3. Put `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM_NUMBER` in `.env`.
4. In Twilio, set the number's (or messaging service's) "A message comes in" webhook to `https://your-server/api/webhooks/twilio`, and set `PUBLIC_URL` to your https address. Delivery reports are requested automatically.
5. Leave Twilio's built-in STOP/START/HELP handling (Advanced Opt-Out) on, and set its HELP reply to your name, what you send, and how to opt out. The app also catches plain-language opt-outs that Twilio's keywords miss.

**Email (SendGrid)**
1. Create a SendGrid account and authenticate your domain (this keeps you out of spam folders).
2. Put `SENDGRID_API_KEY` and `EMAIL_FROM` in `.env`.
3. Turn on the **Event Webhook** (Mail Settings), pointing to `https://your-server/api/webhooks/sendgrid`, with "Delivered, Bounced, Dropped, Spam Reports, Unsubscribes" checked. Turn on **Signed Event Webhook** and put its verification key in `SENDGRID_WEBHOOK_PUBLIC_KEY`. (Or, without signing, add `?token=<WEBHOOK_SECRET>` to the URL.)

**Approximate costs**: about $0.01 per text segment plus carrier fees. About 3,000 texts costs roughly $30–45 per blast. SendGrid's entry plan covers email at this volume.

**Hosting**: any always-on Node host works (a $5–7/month VPS, Render, Railway, Fly.io). Run **one** instance only (the scheduler and send queue assume a single server), keep it running, put the `data/` folder on persistent storage, and use HTTPS. Backups go to `data/backups/`, so also copy them off the server now and then (or snapshot the disk).

**Limits to know**: a new texting brand can usually send at most 2,000 messages a day to T-Mobile customers. If the dashboard warns about the T-Mobile limit, ask Twilio about secondary vetting.

## Legal checklist (US)

- Marketing texts require the customer's **prior express written consent** (TCPA). Only mark customers as opted in if they agreed, for example through a signup form, loyalty sign-up, or a keyword text-in. Violations can cost $500–$1,500 per message.
- Every email needs your physical address and a working unsubscribe link (CAN-SPAM). The app adds both.
- Keep the consent records. The app stores how and when each customer agreed, but keep the originals too (paper forms, sign-up exports).
- Opt-outs must be honored however the customer phrases them, within 10 business days (the app does it immediately). Check unmatched replies in the Inbox regularly.
- Sending hours: federal rules allow 8 AM-9 PM local time, and some states are stricter (Florida: 8 AM-8 PM and at most 3 messages in 24 hours). Set Settings → Sending rules to match your state.

## How it works

| File | Purpose |
|---|---|
| `src/db.js` | SQLite database (built into Node), schema, default reminders |
| `src/customers.js` | Phone/email cleanup, CSV/order import, opt-in/opt-out |
| `src/weather.js` | Hourly Open-Meteo lookups; tags each order and day as rainy / snowy / hot / cold / nice |
| `src/habits.js` | Habit scoring (repeat count, lift, recency, ignored items); daily scheduler and backups |
| `src/queue.js` | Send queue, sending hours, frequency limits, delivery reports |
| `src/inbound.js` | Text replies: STOP, plain-language opt-outs, inbox |
| `src/messaging.js` | Twilio + SendGrid API calls, templates |
| `src/server.js` | Web server, dashboard API, webhooks |
| `public/index.html` | The dashboard |

Message placeholders: `{first_name}`, `{item}` (their usual item for that weather, reminders only), `{restaurant}`.
