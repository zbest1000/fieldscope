// Who may talk to the API. Fieldscope has no login, so the browser is the weak
// point: any web page the operator visits can send requests to a local port.
// CORS only hides the response, and does not apply to WebSockets at all, so
// foreign pages are refused before a request takes effect.

import net from 'node:net';

export function isLoopbackAddress(address) {
  const v4 = String(address).replace(/^::ffff:/i, '');
  return net.isIPv4(v4) ? v4.startsWith('127.') : address === '::1';
}

function parseUrl(text) {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

// Returns check(req) → a refusal reason, or null when the request is allowed.
// `allowedHosts` are extra names (optionally name:port) Fieldscope is served
// under, e.g. a LAN host name or the public name of a reverse proxy.
export function createAccessCheck({ allowedHosts = [] } = {}) {
  const allowed = new Set(allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean));

  return (req) => {
    // DNS rebinding: a foreign site can point its own name at 127.0.0.1 and so
    // become "same origin". It cannot do that with localhost or an IP address,
    // so every other name has to be listed.
    const host = parseUrl(`http://${req.headers.host}`);
    if (!host) return 'invalid Host header';
    const isIp = net.isIP(host.hostname.replace(/^\[|\]$/g, '')) !== 0;
    if (!isIp && host.hostname !== 'localhost' && !allowed.has(host.hostname) && !allowed.has(host.host)) {
      return `host "${host.hostname}" is not allowed; add it to FIELDSCOPE_ALLOWED_HOSTS`;
    }

    // Browsers send Origin on cross-site writes and on every WebSocket; scripts
    // and curl send none. The opaque origin "null" does not parse: refused.
    const { origin } = req.headers;
    if (origin === undefined) return null;
    const from = parseUrl(origin);
    if (from && (from.host === host.host || allowed.has(from.host))) return null;
    return 'cross-origin request refused';
  };
}
