const MAX_BODY_BYTES = 8192;
const DEFAULT_ORIGIN = 'https://appassets.androidplatform.net';
const encoder = new TextEncoder();

export class HttpError extends Error {
  constructor(status, code, message, headers) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export function allowedOrigin(request, configured) {
  const origin = request.headers.get('Origin');
  if (origin === null) return null;
  const allowed = (configured ?? DEFAULT_ORIGIN).split(',').map(value => value.trim());
  if (!allowed.includes(origin)) {
    throw new HttpError(403, 'origin_not_allowed', 'This website is not allowed to use the score API.');
  }
  return origin;
}

export function reply(origin, status, value, extraHeaders) {
  const headers = new Headers(extraHeaders);
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Vary', 'Origin');
  if (origin) headers.set('Access-Control-Allow-Origin', origin);
  if (status === 204) return new Response(null, { status, headers });
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(value), { status, headers });
}

export async function requestJson(request) {
  const mediaType = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new HttpError(415, 'content_type', 'Send the request body as application/json.');
  }
  const declaredBytes = request.headers.get('Content-Length');
  if (declaredBytes !== null && Number(declaredBytes) > MAX_BODY_BYTES) {
    throw new HttpError(413, 'body_too_large', 'The request body exceeds 8192 bytes.');
  }
  if (!request.body) throw new HttpError(400, 'invalid_json', 'Send a JSON object.');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  let value;
  try {
    while (true) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      bytes += chunk.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        throw new HttpError(413, 'body_too_large', 'The request body exceeds 8192 bytes.');
      }
      text += decoder.decode(chunk, { stream: true });
    }
    value = JSON.parse(text + decoder.decode());
  } catch (error) {
    void reader.cancel().catch(() => {});
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'invalid_json', 'Send a valid UTF-8 JSON object.');
  } finally {
    reader.releaseLock();
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'invalid_json', 'Send a JSON object.');
  }
  return value;
}

export function hex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function sha256(value) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
}

function canonicalJson(value, depth = 0) {
  if (depth > 12) throw new HttpError(400, 'invalid_evidence', 'Score evidence is nested too deeply.');
  if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item, depth + 1)).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map(key => JSON.stringify(key) + ':' + canonicalJson(value[key], depth + 1)).join(',') + '}';
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new HttpError(400, 'invalid_evidence', 'Score evidence must contain finite values.');
  }
  return JSON.stringify(value);
}

export function scoreEvidence(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'invalid_evidence', 'Score evidence must be a JSON object.');
  }
  const json = canonicalJson(value);
  if (encoder.encode(json).byteLength > 4096) {
    throw new HttpError(413, 'evidence_too_large', 'Score evidence exceeds 4096 bytes.');
  }
  return json;
}
