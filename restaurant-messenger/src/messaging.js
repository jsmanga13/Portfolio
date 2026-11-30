// Sending texts (Twilio) and emails (SendGrid). With no credentials set, runs in DRY RUN mode:
// messages are rendered and logged in the database, but nothing leaves the server.

export function providerConfig(env = process.env) {
  return {
    twilioSid: env.TWILIO_ACCOUNT_SID || '',
    twilioToken: env.TWILIO_AUTH_TOKEN || '',
    twilioFrom: env.TWILIO_FROM_NUMBER || '',
    twilioService: env.TWILIO_MESSAGING_SERVICE_SID || '',
    sendgridKey: env.SENDGRID_API_KEY || '',
    emailFrom: env.EMAIL_FROM || '',
    publicUrl: (env.PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, ''),
  };
}

export function smsLive(cfg) {
  return Boolean(cfg.twilioSid && cfg.twilioToken && (cfg.twilioFrom || cfg.twilioService));
}
export function emailLive(cfg) {
  return Boolean(cfg.sendgridKey && cfg.emailFrom);
}

export function render(template, vars) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (m, key) => {
    if (key === 'first_name') return vars.first_name || 'there';
    return vars[key] ?? m;
  });
}

export function withSmsFooter(body) {
  return /\bstop\b/i.test(body) ? body : `${body.trim()} Reply STOP to opt out.`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function buildEmail({ text, customer, settings, cfg }) {
  const unsub = `${cfg.publicUrl}/unsubscribe?t=${customer.unsubscribe_token}`;
  const footerLines = [settings.restaurant_name, settings.business_address].filter(Boolean);
  const textBody = `${text}\n\n--\n${footerLines.join('\n')}\nUnsubscribe: ${unsub}`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#222">
${escapeHtml(text).replace(/\n/g, '<br>')}
<hr style="border:none;border-top:1px solid #ddd;margin:24px 0 12px">
<p style="font-size:12px;color:#777">${footerLines.map(escapeHtml).join('<br>')}<br>
<a href="${unsub}" style="color:#777">Unsubscribe</a></p></div>`;
  return { textBody, html, unsub };
}

export async function sendSms({ to, body, cfg, fetchImpl = fetch }) {
  if (!smsLive(cfg)) return { status: 'dry_run' };
  const form = new URLSearchParams({ To: to, Body: body });
  if (cfg.twilioService) form.set('MessagingServiceSid', cfg.twilioService);
  else form.set('From', cfg.twilioFrom);
  const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${cfg.twilioSid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${cfg.twilioSid}:${cfg.twilioToken}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { status: 'failed', error: data.message || `Twilio error ${res.status}` };
  return { status: 'sent', provider_id: data.sid };
}

export async function sendEmail({ to, subject, textBody, html, unsub, settings, cfg, fetchImpl = fetch }) {
  if (!emailLive(cfg)) return { status: 'dry_run' };
  const res = await fetchImpl('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.sendgridKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: to }] }],
      from: { email: cfg.emailFrom, name: settings.restaurant_name },
      subject,
      headers: { 'List-Unsubscribe': `<${unsub}>` },
      content: [
        { type: 'text/plain', value: textBody },
        { type: 'text/html', value: html },
      ],
    }),
  });
  if (!res.ok) return { status: 'failed', error: `SendGrid error ${res.status}: ${(await res.text()).slice(0, 300)}` };
  return { status: 'sent', provider_id: res.headers.get('x-message-id') };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Create a campaign and send it.
 * recipients: [{ customer_id, item?, rule_id? }]
 * content: { sms_template, email_subject, email_template }
 * channel: 'sms' | 'email' | 'both'
 * Returns the campaign id; sending continues in the background unless `wait` is true.
 */
export async function runCampaign(db, { name, kind, channel, recipients, content, settings, cfg = providerConfig(), fetchImpl = fetch, wait = false }) {
  const channels = channel === 'both' ? ['sms', 'email'] : [channel];
  const info = db.prepare('INSERT INTO campaigns (name, kind, channel, total, status) VALUES (?, ?, ?, ?, ?)')
    .run(name, kind, channel, recipients.length * channels.length, 'sending');
  const campaignId = Number(info.lastInsertRowid);

  const work = (async () => {
    const getCustomer = db.prepare('SELECT * FROM customers WHERE id = ?');
    const logMsg = db.prepare(`INSERT INTO messages (customer_id, campaign_id, rule_id, channel, to_addr, body, status, error, provider_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const bump = (col) => db.prepare(`UPDATE campaigns SET ${col} = ${col} + 1 WHERE id = ?`).run(campaignId);
    const interval = Number(settings.sms_interval_ms ?? 250);

    for (const r of recipients) {
      const c = getCustomer.get(r.customer_id); // re-read: opt-outs can arrive mid-campaign
      for (const ch of channels) {
        const addr = ch === 'sms' ? c?.phone : c?.email;
        const optedIn = ch === 'sms' ? c?.sms_opt_in : c?.email_opt_in;
        if (!c || !addr || !optedIn) { bump('skipped'); continue; }
        const vars = { first_name: c.first_name, last_name: c.last_name, item: r.item ?? '', restaurant: settings.restaurant_name };
        let result, body;
        try {
          if (ch === 'sms') {
            body = withSmsFooter(render(content.sms_template, vars));
            result = await sendSms({ to: addr, body, cfg, fetchImpl });
            if (result.status === 'sent' && interval > 0) await sleep(interval);
          } else {
            const subject = render(content.email_subject, vars);
            const text = render(content.email_template, vars);
            const email = buildEmail({ text, customer: c, settings, cfg });
            body = `${subject}\n\n${email.textBody}`;
            result = await sendEmail({ to: addr, subject, ...email, settings, cfg, fetchImpl });
          }
        } catch (e) {
          result = { status: 'failed', error: e.message };
        }
        logMsg.run(c.id, campaignId, r.rule_id ?? null, ch, addr, body ?? '', result.status, result.error ?? null, result.provider_id ?? null);
        bump(result.status === 'failed' ? 'failed' : 'sent');
      }
    }
    db.prepare("UPDATE campaigns SET status = 'done' WHERE id = ?").run(campaignId);
  })().catch((e) => {
    console.error('Campaign failed', e);
    db.prepare("UPDATE campaigns SET status = 'error' WHERE id = ?").run(campaignId);
  });

  if (wait) await work;
  return campaignId;
}
