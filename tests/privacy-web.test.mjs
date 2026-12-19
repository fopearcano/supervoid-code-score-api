import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { privacyPage } from '../src/privacy-web.mjs';
import scoreApi from '../src/index.mjs';

const origin = 'https://score.example.test';
const privateKey = 'sv1_' + 'a'.repeat(64);
const requestPage = (path, method = 'GET') => privacyPage(new Request(origin + path, { method }));

test('public policy and deletion pages load without credentials and use same-origin resources', async () => {
  for (const [path, contentType] of [
    ['/almost-c/privacy', 'text/html'],
    ['/almost-c/terms', 'text/html'],
    ['/almost-c/delete-account', 'text/html'],
    ['/almost-c/policy.css', 'text/css'],
    ['/almost-c/delete-account.js', 'text/javascript'],
  ]) {
    const response = requestPage(path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Content-Type'), new RegExp('^' + contentType));
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
    const csp = response.headers.get('Content-Security-Policy');
    assert.match(csp, /connect-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline/);
    const head = requestPage(path, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.ok((await response.text()).length > 100);
  }
  assert.equal(privacyPage(new Request(origin + '/v1/me/delete')), null);
  assert.equal(requestPage('/almost-c/delete-account', 'POST').status, 405);
  const policy = await requestPage('/almost-c/privacy').text();
  assert.match(policy, /ALMOST-C privacy policy/);
  assert.match(policy, /Cloudflare/);
  assert.match(policy, /Supabase/);
  assert.match(policy, /href="\/almost-c\/delete-account"/);
  assert.match(policy, /href="\/almost-c\/terms"/);
  assert.match(policy, /report category and its review status/);
  assert.match(policy, /birth date.*self-reported, processed on the device and discarded/s);
  assert.match(policy, /birth date and the local age-screen result are not sent to the Score API/);
  assert.match(policy, /Online features are unavailable for users of unknown age and users under 13/);
  const terms = await requestPage('/almost-c/terms').text();
  assert.match(terms, /ALMOST-C terms of use and online conduct/);
  assert.match(terms, /Version 2026-12-19/);
  assert.match(terms, /Prohibited content and conduct/);
  assert.match(terms, /Reporting, blocking and moderation/);
  assert.match(terms, /device-local age screen before enabling online rankings and multiplayer/);
  assert.match(terms, /href="\/almost-c\/privacy"/);
  const deletion = await requestPage('/almost-c/delete-account').text();
  assert.match(deletion, /method="post"/);
  assert.match(deletion, /type="password"/);
  assert.match(deletion, /SUPERVOID.CODE/);
  assert.match(deletion, /supervoid\.editions@gmail\.com/);
  assert.match(deletion, /permanent/i);
  assert.match(deletion, /other SUPERVOID.CODE game/);
  // With JS unavailable the form cannot submit its field values, even if a browser
  // or keyboard action attempts to bypass the disabled button.
  assert.doesNotMatch(deletion, /<input[^>]*\bname=/i);
});

test('Score API exposes the pages and recognizes the deletion page origin without broadening other routes', async () => {
  const env = {
    ALLOWED_ORIGINS: 'https://appassets.androidplatform.net',
    RATE_LIMIT: { limit: async () => ({ success: true }) },
  };
  const page = await scoreApi.fetch(new Request(origin + '/almost-c/privacy'), env);
  assert.equal(page.status, 200);
  const deleteRequest = hostOrigin => new Request(origin + '/v1/me/delete', {
    method: 'POST', headers: { Origin: hostOrigin, 'Content-Type': 'application/json' },
    body: '{"confirm":"DELETE"}',
  });
  // No valid player key is supplied: same-origin must reach authentication,
  // while a different origin must still be rejected.
  assert.equal((await scoreApi.fetch(deleteRequest(origin), env)).status, 401);
  assert.equal((await scoreApi.fetch(deleteRequest('https://unrelated.example.test'), env)).status, 403);
  const otherRoute = new Request(origin + '/v1/me', { headers: { Origin: origin } });
  assert.equal((await scoreApi.fetch(otherRoute, env)).status, 403);
});

async function setupBrowser(fetchImplementation) {
  const form = {
    attributes: new Map(),
    addEventListener(type, handler) { assert.equal(type, 'submit'); this.submit = handler; },
    setAttribute(name, value) { this.attributes.set(name, value); },
    removeAttribute(name) { this.attributes.delete(name); },
  };
  const key = { value: privateKey };
  const confirmInput = { value: 'DELETE' };
  const button = { disabled: true };
  const status = { textContent: '' };
  const elements = new Map([
    ['delete-form', form], ['player-key', key], ['delete-confirm', confirmInput],
    ['delete-button', button], ['delete-status', status],
  ]);
  const script = await requestPage('/almost-c/delete-account.js').text();
  vm.runInNewContext(script, {
    document: { getElementById: id => elements.get(id) },
    fetch: fetchImplementation,
    AbortController, setTimeout, clearTimeout,
  });
  assert.equal(button.disabled, false);
  const submit = () => form.submit({ preventDefault() {} });
  return { form, key, confirmInput, button, status, submit };
}

test('deletion submits the private key in Authorization only, after explicit confirmation', async () => {
  const calls = [];
  const browser = await setupBrowser(async (path, options) => {
    calls.push({ path, options });
    return Response.json({ deleted: true });
  });
  browser.confirmInput.value = 'NO';
  await browser.submit();
  assert.equal(calls.length, 0);
  browser.confirmInput.value = 'DELETE';
  await browser.submit();
  assert.equal(calls.length, 1);
  const [{ path, options }] = calls;
  assert.equal(path, '/v1/me/delete');
  assert.equal(options.method, 'POST');
  assert.equal(options.credentials, 'omit');
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers.Authorization, 'Bearer ' + privateKey);
  assert.equal(options.body, '{"confirm":"DELETE"}');
  assert.equal(browser.key.value, '');
  assert.equal(browser.form.hidden, true);
  assert.match(browser.status.textContent, /have been deleted/);
});

test('unconfirmed deletion and network interruption allow a retry without claiming success', async () => {
  let calls = 0;
  const browser = await setupBrowser(async () => {
    if (++calls === 1) return Response.json({ deleted: false }, { status: 503 });
    if (calls === 2) throw new Error('simulated network loss');
    return Response.json({ deleted: true });
  });
  await browser.submit();
  assert.match(browser.status.textContent, /not yet confirmed/);
  assert.equal(browser.button.disabled, false);
  assert.equal(browser.key.value, privateKey);
  assert.equal(browser.form.hidden, undefined);
  await browser.submit();
  assert.match(browser.status.textContent, /interrupted/);
  assert.equal(browser.button.disabled, false);
  await browser.submit();
  assert.equal(browser.form.hidden, true);
  assert.equal(browser.key.value, '');
});
