import { execFileSync } from 'node:child_process';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { ActiveCampaign, RelayError } from './activecampaign.mjs';
import { DeliveryAudit } from './delivery-audit.mjs';

const required = name => { const value = process.env[name]?.trim(); if (!value) throw new Error(`missing_${name}`); return value; };
const smtpUser = required('RELAY_SMTP_USER');
const smtpPass = required('RELAY_SMTP_PASSWORD');
const stateKey = required('RELAY_STATE_KEY');
if (smtpPass.length < 24 || stateKey.length < 32) throw new Error('relay_secrets_too_short');
const from = required('RELAY_FROM_EMAIL').toLowerCase();
const fromName = process.env.RELAY_FROM_NAME || 'Casa de Isabel';
const spool = process.env.RELAY_STATE_DIR || '/data';
await mkdir(spool, { recursive: true, mode: 0o700 });
const api = new ActiveCampaign({
  baseUrl: process.env.ACTIVECAMPAIGN_API_URL || 'https://conferenciademulheres.api-us1.com',
  token: required('ACTIVECAMPAIGN_API_TOKEN'),
});
const audit = new DeliveryAudit({ url: required('RELAY_AUDIT_SUPABASE_URL'), key: required('RELAY_AUDIT_SERVICE_ROLE_KEY') });
const allowedSenders = new Set((process.env.RELAY_ALLOWED_SENDERS || from).split(',').map(x => x.trim().toLowerCase()));
const maxAge = Number(process.env.RELAY_MAX_MESSAGE_AGE_SECONDS || 900) * 1000;
if (!Number.isFinite(maxAge) || maxAge <= 0) throw new Error('invalid_max_message_age');
const same = (actual, expected) => {
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};
const log = (event, state, extra = {}) => console.log(JSON.stringify({
  event, submission: state?.id, campaign_id: state?.campaignId, message_id: state?.messageId, ...extra,
}));
// Process one message at a time to protect the provider's account-wide rate limit.
let tail = Promise.resolve();
function exclusive(task) {
  const result = tail.then(task);
  tail = result.catch(() => {});
  return result;
}

async function deliver(stream, session) {
  const parts = []; let size = 0;
  for await (const part of stream) {
    size += part.length;
    if (size <= 256 * 1024) parts.push(part);
  }
  if (stream.sizeExceeded || size > 256 * 1024) throw new RelayError('message_too_large', 552);
  const raw = Buffer.concat(parts);
  const parsed = await simpleParser(raw, { skipTextToHtml: true });
  const to = session.envelope.rcptTo[0]?.address?.toLowerCase();
  if (session.envelope.rcptTo.length !== 1 || !to) throw new RelayError('one_recipient_required', 550);
  if (parsed.attachments.length) throw new RelayError('attachments_not_supported', 550);
  if (!String(parsed.html || '').trim() && !parsed.text?.trim()) throw new RelayError('empty_message_body', 550);
  if (parsed.date && (parsed.date.getTime() > Date.now() + 300000 || Date.now() - parsed.date.getTime() > maxAge)) {
    throw new RelayError('message_expired_request_new_code', 550);
  }
  // DKIM headers can be renewed between Stalwart attempts. Use the stable
  // Message-ID plus recipient, and reject a conflicting body under that ID.
  const id = createHmac('sha256', stateKey).update(to).update('\0').update(parsed.messageId || raw).digest('hex');
  const fingerprint = createHmac('sha256', stateKey)
    .update(JSON.stringify([parsed.subject || '', parsed.html || '', parsed.text || ''])).digest('hex');
  const filename = join(spool, `${id}.json`);
  let state;
  try { state = JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; state = { id, fingerprint, phase: 'new', createdAt: new Date().toISOString() }; }
  if (state.fingerprint !== fingerprint) throw new RelayError('message_identity_conflict', 550);
  const save = async value => {
    const temp = `${filename}.${randomUUID()}.tmp`;
    // State never contains recipient addresses, message bodies, codes or links.
    await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
    await rename(temp, filename);
  };
  // Do not send if recording the attempt is unavailable. Accepted persisted
  // submissions may retry this write, but routeMessage will not resend them.
  if (state.phase === 'new' && await audit.exceedsBurstLimit(to, id)) {
    throw new RelayError('email_burst_limit', 451);
  }
  await audit.record(to, state);
  try {
    state.provider = 'activecampaign';
    const text = parsed.text || '';
    const escapedText = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const html = typeof parsed.html === 'string' && parsed.html.trim()
      ? parsed.html
      : `<!doctype html><html lang="pt-BR"><body><div style="white-space:pre-wrap">${escapedText}</div></body></html>`;
    await api.submit({ to, from, fromName, subject: parsed.subject || 'Casa de Isabel',
      html, text }, state, save);
    log('activecampaign_api_accepted', state);
    await audit.record(to, state);
  } catch (error) {
    await audit.record(to, state, error instanceof RelayError ? error.code : 'internal_error').catch(() => {
      log('delivery_audit_unavailable', state);
    });
    log('activecampaign_relay_failed', state, { reason: error instanceof RelayError ? error.code : 'internal_error' });
    throw error;
  }
}

 // This listener is reachable only across the private Docker network.
const smtpOptions = {
  name: 'activecampaign-mail', secure: false,
  size: 256 * 1024, maxClients: 10, socketTimeout: 120000,
  authMethods: ['PLAIN', 'LOGIN'], logger: false,
  onAuth(auth, _session, callback) {
    callback(same(auth.username, smtpUser) && same(auth.password, smtpPass) ? null : new Error('Authentication failed'), { user: smtpUser });
  },
  onMailFrom(address, _session, callback) {
    callback(allowedSenders.has(address.address.toLowerCase()) ? null : new RelayError('sender_not_allowed', 550));
  },
  onRcptTo(address, session, callback) {
    const domain = address.address.toLowerCase().split('@')[1];
    callback(!session.envelope.rcptTo.length && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain || '') ? null : new RelayError('recipient_not_allowed', 550));
  },
  onData(stream, session, callback) {
    exclusive(() => deliver(stream, session)).then(() => callback(null, 'Accepted by destination/provider; inbox placement unconfirmed'))
      .catch(error => {
        log('smtp_submission_failed', null, { reason: error instanceof RelayError ? error.code : 'internal_error' });
        callback(error instanceof RelayError ? error : new RelayError('internal_error'));
      });
  },
};
const tlsPort = 2526;
const keyFile = join(spool, 'smtp-tls.key');
const certFile = join(spool, 'smtp-tls.crt');
try {
  await Promise.all([readFile(keyFile), readFile(certFile)]);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:3072', '-nodes',
    '-days', '3650', '-subj', '/CN=activecampaign-mail',
    '-addext', 'subjectAltName=DNS:activecampaign-mail',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'extendedKeyUsage=serverAuth',
    '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
}
const [key, cert, roots] = await Promise.all([
  readFile(keyFile), readFile(certFile), readFile('/etc/ssl/certs/ca-certificates.crt'),
]);
await writeFile('/smtp-trust/ca-bundle.pem.tmp', Buffer.concat([roots, Buffer.from('\n'), cert]), { mode: 0o644 });
await rename('/smtp-trust/ca-bundle.pem.tmp', '/smtp-trust/ca-bundle.pem');

const server = new SMTPServer({ ...smtpOptions, disabledCommands: ['STARTTLS'], allowInsecureAuth: true });
const tlsServer = new SMTPServer({ ...smtpOptions, key, cert });
tlsServer.on('error', () => console.error(JSON.stringify({ event: 'smtp_tls_server_error' })));
tlsServer.listen(tlsPort, '0.0.0.0', () => log('relay_tls_ready', null, { port: tlsPort }));
server.on('error', () => console.error(JSON.stringify({ event: 'smtp_server_error' })));
const port = Number(process.env.RELAY_PORT || 2525);
server.listen(port, '0.0.0.0', () => log('relay_ready', null, { port }));
process.on('SIGTERM', () => { server.close(); tlsServer.close(); });
