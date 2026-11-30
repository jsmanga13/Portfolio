// Sending texts (Twilio) and emails (SendGrid). With no credentials set, runs in DRY RUN mode:
// messages are rendered and logged in the database, but nothing leaves the server.

export function providerConfig(env = process.env) {
  return {
    twilioSid: env.TWILIO_ACCOUNT_SID || '',
    twilioToken: env.TWILIO_AUTH_TOKEN || '',
    twilioFrom: env.TWILIO_FROM_NUMBER || '',
    twilioService: env.TWILIO_MESSAGING_SERVICE_SID || '',
    sendgridKey: env.SENDGRID_API_KEY || '',
    sendgridWebhookKey: env.SENDGRID_WEBHOOK_PUBLIC_KEY || '',
    emailFrom: env.EMAIL_FROM || '',
    alertEmail: env.OWNER_EMAIL || env.ALERT_EMAIL || '',
    importToken: env.IMPORT_TOKEN || '',
    webhookSecret: env.WEBHOOK_SECRET || '',
    publicUrl: (env.PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, ''),
  };
}

export function smsLive(cfg) {
  return Boolean(cfg.twilioSid && cfg.twilioToken && (cfg.twilioFrom || cfg.twilioService));
}
export function emailLive(cfg) {
  return Boolean(cfg.sendgridKey && cfg.emailFrom);
}
const isPublic = (url) => /^https:\/\//.test(url) && !/localhost|127\.0\.0\.1/.test(url);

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

/** Returns { status: 'sent'|'dry_run'|'failed', provider_id?, error?, error_code? } */
export async function sendSms({ to, body, cfg, fetchImpl = fetch }) {
  if (!smsLive(cfg)) return { status: 'dry_run' };
  const form = new URLSearchParams({ To: to, Body: body });
  if (cfg.twilioService) form.set('MessagingServiceSid', cfg.twilioService);
  else form.set('From', cfg.twilioFrom);
  if (isPublic(cfg.publicUrl)) form.set('StatusCallback', `${cfg.publicUrl}/api/webhooks/twilio-status`);
  const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${cfg.twilioSid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${cfg.twilioSid}:${cfg.twilioToken}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { status: 'failed', error: data.message || `Twilio error ${res.status}`, error_code: data.code != null ? String(data.code) : null };
  return { status: 'sent', provider_id: data.sid };
}

export async function sendEmail({ to, subject, textBody, html, unsub, settings, cfg, messageId = null, fetchImpl = fetch }) {
  if (!emailLive(cfg)) return { status: 'dry_run' };
  const personalization = { to: [{ email: to }] };
  if (messageId != null) personalization.custom_args = { msg_id: String(messageId) };
  const res = await fetchImpl('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.sendgridKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      personalizations: [personalization],
      from: { email: cfg.emailFrom, name: settings.restaurant_name },
      subject,
      // RFC 8058 one-click unsubscribe (Gmail/Yahoo bulk-sender requirement).
      headers: unsub ? { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : undefined,
      content: [
        { type: 'text/plain', value: textBody },
        { type: 'text/html', value: html },
      ],
    }),
  });
  if (!res.ok) return { status: 'failed', error: `SendGrid error ${res.status}: ${(await res.text()).slice(0, 300)}` };
  return { status: 'sent', provider_id: res.headers.get('x-message-id') };
}

/** Plain email to the owner (failure alerts). No-op unless ALERT_EMAIL and SendGrid are set. */
export async function sendAlert(cfg, settings, subject, text, fetchImpl = fetch) {
  if (!cfg.alertEmail || !emailLive(cfg)) return;
  const html = `<pre style="font-family:Arial,sans-serif">${escapeHtml(text)}</pre>`;
  await sendEmail({ to: cfg.alertEmail, subject: `[${settings.restaurant_name} Messenger] ${subject}`, textBody: text, html, settings, cfg, fetchImpl })
    .catch((e) => console.error('Alert email failed:', e.message));
}
