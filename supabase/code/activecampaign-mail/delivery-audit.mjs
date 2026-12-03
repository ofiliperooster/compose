// The relay is the only component that knows the remote SMTP result. GoTrue's
// successful submission to Stalwart is not proof of recipient acceptance.
export class DeliveryAudit {
  constructor({ url, key, fetchImpl = fetch }) {
    const origin = new URL(url);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash) {
      throw new Error('invalid_audit_url');
    }
    this.url = origin.origin;
    this.key = key;
    this.fetch = fetchImpl;
  }
  async exceedsBurstLimit(email, id) {
    const query = new URLSearchParams({
      select: 'id',
      email: `eq.${email}`,
      source: 'eq.smtp',
      id: `neq.${id}`,
      requested_at: `gt.${new Date(Date.now() - 120000).toISOString()}`,
      limit: '20',
    });
    const response = await this.fetch(`${this.url}/rest/v1/access_email_attempts?${query}`, {
      redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { apikey: this.key, Authorization: `Bearer ${this.key}` },
    });
    if (!response.ok) throw new Error('delivery_audit_unavailable');
    return (await response.json()).length >= 20;
  }

  async record(email, state, errorCode = null) {
    const status = state.phase === 'accepted' ? 'accepted'
      : ['uncertain', 'dispatching', 'smtp_dispatching'].includes(state.phase) ? 'uncertain'
      : errorCode ? 'failed' : 'sending';
    const response = await this.fetch(`${this.url}/rest/v1/access_email_attempts?on_conflict=id`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { apikey: this.key, Authorization: `Bearer ${this.key}`,
        'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ id: state.id, email, requested_at: state.createdAt,
        updated_at: new Date().toISOString(), source: 'smtp', state: status,
        provider: state.provider || 'smtp', error_code: errorCode,
        fallback_reason: state.fallbackReason || null }),
    });
    if (!response.ok) throw new Error('delivery_audit_unavailable');
  }
}
