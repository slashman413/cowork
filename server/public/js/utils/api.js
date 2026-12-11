class APIClient {
  constructor() {
    this.baseUrl = '/api';
  }

  async request(endpoint, options = {}) {
    try {
      const response = await fetch(`${this.baseUrl}${endpoint}`, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          ...options.headers,
        },
      });

      if (!response.ok) {
        // Surface the server's structured error. Endpoints reject with a JSON
        // body like { error: "Field \"X\" is required" }; without this the caller
        // only ever sees an opaque "API Error: 400 Bad Request" and can't tell
        // why the request failed (e.g. a blank required interaction field).
        let detail = '';
        try {
          const body = await response.clone().json();
          detail = body?.error || body?.message || '';
          // v2.0: exact-agent pins are blocked after the sunset. Say it in plain words.
          if (body?.code === 'AGENT_PIN_REMOVED') detail = APIClient.PIN_REMOVED_MESSAGE;
        } catch {
          try {
            const text = (await response.clone().text()).trim();
            const preMatch = text.match(/<pre>(.*?)<\/pre>/is);
            if (preMatch) {
              detail = preMatch[1].trim();
            } else if (text.startsWith('<')) {
              detail = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            } else {
              detail = text;
            }
          } catch { /* ignore */ }
        }
        throw new Error(detail || `API Error: ${response.status} ${response.statusText}`);
      }

      // v2.0: a request that still pinned an exact agent is converted, with a Deprecation/Sunset
      // header. Tell the page so it can show the phase-out cue (R3); never block the request.
      if (response.headers.get('Deprecation')) {
        try {
          window.dispatchEvent(new CustomEvent('cowork:pin-deprecated', {
            detail: { endpoint, sunset: response.headers.get('Sunset') || null },
          }));
        } catch { /* non-browser */ }
      }

      return await response.json();
    } catch (error) {
      console.error(`Error fetching ${endpoint}:`, error);
      throw error;
    }
  }

  get(endpoint) {
    return this.request(endpoint, { method: 'GET' });
  }

  post(endpoint, data) {
    return this.request(endpoint, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  patch(endpoint, data) {
    return this.request(endpoint, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  put(endpoint, data) {
    return this.request(endpoint, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  del(endpoint) {
    return this.request(endpoint, { method: 'DELETE' });
  }
}

APIClient.PIN_REMOVED_MESSAGE =
  "Choosing an exact agent is no longer supported. Use Auto, or set 'Must run on this machine' / 'Prefer a model family' instead.";

window.api = new APIClient();
