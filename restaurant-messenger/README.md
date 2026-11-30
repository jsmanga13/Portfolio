# Restaurant Messenger

Send texts and emails to your customers in bulk, and send automatic **weather-habit reminders**:
a customer who ordered a cappuccino on a rainy day gets a text on the next rainy morning, naming their cappuccino.

## What it does

- **Customer list**: import your existing customers from a CSV (name, phone, email, opt-in).
- **Order history**: import a sales/item report from your POS. The app looks up the weather for every day in it.
- **Habit detection**: for each customer and each kind of day (rainy, snowy, hot, cold, nice), it finds what they order most.
- **Daily weather reminders**: every morning at your send time it checks the forecast and texts/emails the customers whose habits match.
  - At most one reminder per customer every N days (default 7).
  - Never starts sending after 8 PM.
- **Blasts**: send a text and/or email to everyone, or to a filtered group (visited recently, haven't visited in a while, ordered a certain item).
- **Compliance built in**: only opted-in customers are messaged. "Reply STOP to opt out" is added to texts, STOP replies are processed automatically, emails get an unsubscribe link and your address, and a customer who opted out can't be re-added by an import.
- **Dry-run mode**: until you add Twilio/SendGrid keys, messages are only logged (see History), so you can test safely.

Weather comes from [Open-Meteo](https://open-meteo.com) (free, no key needed).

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
1. **Settings**: enter the restaurant name, mailing address, and the latitude/longitude (right-click the restaurant in Google Maps to copy them).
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
4. In Twilio, set the number's "A message comes in" webhook to `https://your-server/api/webhooks/twilio` and set `PUBLIC_URL` to match, so STOP replies are recorded.

**Email (SendGrid)**
1. Create a SendGrid account and authenticate your domain (this keeps you out of spam folders).
2. Put `SENDGRID_API_KEY` and `EMAIL_FROM` in `.env`.

**Approximate costs**: about $0.01 per text segment plus carrier fees. About 3,000 texts costs roughly $30–45 per blast. SendGrid's entry plan covers email at this volume.

**Hosting**: any always-on Node host works (a $5–7/month VPS, Render, Railway, Fly.io). It must stay running for the daily scheduler, and the `data/` folder must be on persistent storage. Use HTTPS.

## Legal checklist (US)

- Marketing texts require the customer's **prior express written consent** (TCPA). Only mark customers as opted in if they agreed, for example through a signup form, loyalty sign-up, or a keyword text-in. Violations can cost $500–$1,500 per message.
- Every email needs your physical address and a working unsubscribe link (CAN-SPAM). The app adds both.
- Keep sends within daytime hours. The app won't start automations after 8 PM.

## How it works

| File | Purpose |
|---|---|
| `src/db.js` | SQLite database (built into Node), schema, default reminders |
| `src/customers.js` | Phone/email cleanup, CSV/order import, opt-in/opt-out |
| `src/weather.js` | Open-Meteo lookups; each day becomes rainy / snowy / hot / cold / nice |
| `src/habits.js` | Finds each customer's usual item per weather type; daily scheduler |
| `src/messaging.js` | Twilio + SendGrid sending, templates, campaigns |
| `src/server.js` | Web server, dashboard API, webhooks |
| `public/index.html` | The dashboard |

Message placeholders: `{first_name}`, `{item}` (their usual item for that weather, reminders only), `{restaurant}`.
