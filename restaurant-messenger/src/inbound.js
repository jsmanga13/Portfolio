// Texts customers send back. Opt-outs are honored whether the customer uses a keyword (STOP)
// or plain words ("please stop texting me"), as the FCC's "any reasonable means" rule requires.
// Anything not understood goes to the dashboard inbox for a person to read.
import { normalizePhone, optOut, optIn } from './customers.js';

const STOP_KEYWORDS = new Set(['STOP', 'STOPALL', 'STOP ALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT', 'OPT OUT', 'REVOKE']);
const START_KEYWORDS = new Set(['START', 'UNSTOP', 'YES']);
const HELP_KEYWORDS = new Set(['HELP', 'INFO']);

const OPT_OUT_PHRASES = [
  /\bunsubscribe\b/i,
  /\bopt[\s-]?out\b/i,
  /\bremove me\b/i,
  /\btake me off\b/i,
  /\b(don'?t|do not|dont|stop|quit|no more)\s+(text|txt|messag|contact|send|spam)/i,
  /\bno more (texts|messages|msgs)\b/i,
  /\bleave me alone\b/i,
  /\bwrong (number|person)\b/i,
  /\bnot interested\b/i,
  /\bstop\b(?!\s+(by|in|over|at)\b)/i, // "stop" anywhere, except "stop by / stop in"
];

export function classifyInbound(body) {
  const text = String(body ?? '').trim();
  const word = text.toUpperCase().replace(/[^A-Z ]/g, '').replace(/\s+/g, ' ').trim();
  if (STOP_KEYWORDS.has(word)) return 'stop';
  if (START_KEYWORDS.has(word)) return 'start';
  if (HELP_KEYWORDS.has(word)) return 'help';
  if (OPT_OUT_PHRASES.some((re) => re.test(text))) return 'opt_out_phrase';
  return 'other';
}

/**
 * Record an inbound text and act on it. Returns { classification, reply } where reply is
 * text to send back (or null). Twilio itself already confirms STOP/START/HELP keywords,
 * so only plain-language opt-outs get a confirmation from us.
 */
export function handleInbound(db, { from, body }, settings) {
  const phone = normalizePhone(from);
  const cust = phone ? db.prepare('SELECT id FROM customers WHERE phone = ?').get(phone) : null;
  const classification = classifyInbound(body);
  let action = null, reply = null;
  if (cust) {
    if (classification === 'stop' || classification === 'opt_out_phrase') {
      optOut(db, cust.id, 'sms', classification === 'stop' ? 'Texted STOP keyword' : 'Asked to stop in a text reply', String(body).slice(0, 300));
      action = 'opted_out';
    } else if (classification === 'start') {
      optIn(db, cust.id, 'sms', 'Texted START keyword', String(body).slice(0, 300));
      action = 'opted_in';
    }
  }
  if (classification === 'opt_out_phrase') {
    reply = `${settings.restaurant_name}: You're unsubscribed and won't get more texts from us. Reply START to resubscribe.`;
    action = action ?? 'opted_out_unknown_number';
  }
  const handled = classification === 'other' ? 0 : 1;
  db.prepare('INSERT INTO inbound_messages (customer_id, from_addr, body, classification, action_taken, handled) VALUES (?, ?, ?, ?, ?, ?)')
    .run(cust?.id ?? null, phone ?? String(from ?? ''), String(body ?? ''), classification, action, handled);
  return { classification, reply };
}
