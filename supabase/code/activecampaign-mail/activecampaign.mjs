// Each submission gets a separate draft. Never enable/schedule a campaign:
// campaign_send(copy) addresses one explicit recipient, never a list.
export class RelayError extends Error {
  constructor(code, responseCode = 451) {
    super(code);
    this.code = code;
    this.responseCode = responseCode;
  }
}

export class ActiveCampaign {
  constructor({ baseUrl, token, fetchImpl = fetch, pause = (ms) => new Promise(r => setTimeout(r, ms)) }) {
    const url = new URL(baseUrl);
    if (url.origin !== 'https://conferenciademulheres.api-us1.com' || !['', '/'].includes(url.pathname)
        || url.username || url.password || url.search || url.hash) throw new Error('invalid_activecampaign_url');
    if (!token) throw new Error('missing_activecampaign_token');
    this.origin = url.origin;
    this.token = token;
    this.fetch = fetchImpl;
    this.pause = pause;
  }

  async request(path, { method = 'GET', body, dispatch = false } = {}) {
    // Keep a single relay replica; calls are serialized by the SMTP handler.
    await this.pause(250);
    let response;
    try {
      response = await this.fetch(this.origin + path, {
        method, headers: { 'Api-Token': this.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error', signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new RelayError(dispatch ? 'dispatch_uncertain' : 'api_unavailable');
    }
    if (!response.ok) {
      throw new RelayError(dispatch && response.status >= 500 ? 'dispatch_uncertain' : `api_http_${response.status}`);
    }
    try { return await response.json(); }
    catch { throw new RelayError(dispatch ? 'dispatch_uncertain' : 'invalid_api_response'); }
  }

  async submit(mail, state, save) {
    if (state.phase === 'accepted') return state;
    if (state.phase === 'dispatching' || state.phase === 'uncertain') throw new RelayError('dispatch_uncertain');
    // Upsert only the email: preserve existing names, lists and opt-out choices.
    // No marketing list or automation is attached to an authentication request.
    if (!state.contactId) {
      const result = await this.request('/api/3/contact/sync', {
        method: 'POST', body: { contact: { email: mail.to } },
      });
      state.contactId = positiveId(result.contact?.id);
      await save(state);
    }
    if (!state.campaignId) {
      const campaign = await this.request('/api/3/campaign', {
        method: 'POST', body: { name: `App access ${state.id}`, type: 'single', canSplitContent: false },
      });
      state.campaignId = positiveId(campaign.id);
      await save(state);
    }
    // No recipients, list or scheduled date. Explicitly disable archives and tracking.
    const settings = await this.request(`/api/3/campaigns/${state.campaignId}/edit`, {
      method: 'PUT', body: {
        listIds: [], publicCampaignArchive: false, linkTrackingEnabled: false,
        readTrackingEnabled: false, replyTrackingEnabled: false, googleAnalyticsLinkTrackingEnabled: false,
      },
    });
    if (settings.publicCampaignArchive !== false || settings.linkTrackingEnabled !== false
        || settings.readTrackingEnabled !== false || settings.replyTrackingEnabled !== false
        || settings.googleAnalyticsLinkTrackingEnabled !== false
        || (settings.listIds !== null && (!Array.isArray(settings.listIds) || settings.listIds.length !== 0))
        || ![0, '0'].includes(settings.status)) {
      throw new RelayError('unsafe_campaign_configuration', 550);
    }
    if (!state.messageId) {
      const result = await this.request('/api/3/messages', {
        method: 'POST', body: { message: {
          fromemail: mail.from, fromname: mail.fromName, reply2: mail.from,
          subject: mail.subject, html: mail.html, text: mail.text, format: 'mime',
        } },
      });
      state.messageId = positiveId(result.message?.id);
      await save(state);
    }
    if (!state.attached) {
      await this.request('/api/3/campaignMessages', { method: 'POST', body: {
        campaignMessage: { campaignid: state.campaignId, messageid: state.messageId, percentage: 100 },
      } });
      state.attached = true;
      await save(state);
    }
    // Persist before the only action that can send. On a crash/timeout, require
    // reconciliation rather than send another copy of a potentially delivered OTP.
    state.phase = 'dispatching';
    await save(state);
    const query = new URLSearchParams({
      api_action: 'campaign_send', api_output: 'json', email: mail.to,
      campaignid: String(state.campaignId), messageid: String(state.messageId), type: 'mime', action: 'copy',
    });
    let result;
    try {
      result = await this.request(`/admin/api.php?${query}`, { dispatch: true });
    } catch (error) {
      state.phase = error.code === 'dispatch_uncertain' ? 'uncertain' : 'prepared';
      await save(state);
      throw error;
    }
    if (String(result.result_code) !== '1') {
      state.phase = 'prepared';
      await save(state);
      // Never log provider response bodies: they can contain message contents.
      throw new RelayError('provider_rejected');
    }
    state.phase = 'accepted';
    await save(state);
    return state;
  }
}

function positiveId(value) {
  if (!/^[1-9][0-9]*$/.test(String(value))) throw new RelayError('invalid_api_id');
  return String(value);
}
