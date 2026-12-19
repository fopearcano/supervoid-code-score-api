const PRIVACY_PATH = '/almost-c/privacy';
const DELETE_PATH = '/almost-c/delete-account';
const TERMS_PATH = '/almost-c/terms';
const CONTACT = 'supervoid.editions@gmail.com';

const header = `<header class="top">
  <a class="brand" href="${PRIVACY_PATH}">ALMOST<span>-C</span></a>
  <nav aria-label="Account information navigation">
    <a href="${PRIVACY_PATH}">Privacy policy</a>
    <a href="${TERMS_PATH}">Terms of use</a>
    <a href="${DELETE_PATH}">Delete account</a>
  </nav>
</header>`;

function page(title, contents, script = '') {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>${title} — ALMOST-C</title>
  <link rel="stylesheet" href="/almost-c/policy.css">
  ${script}
</head>
<body>
  ${header}
  <main id="main">${contents}</main>
  <footer><span>SUPERVOID.CODE</span> <a href="mailto:${CONTACT}">Contact support</a></footer>
</body>
</html>`;
}

const privacy = page('Privacy policy', `
  <h1>ALMOST-C privacy policy</h1>
  <p class="muted">Developer: SUPERVOID.CODE · Supervoid Editions<br>Last updated 19 December 2026</p>
  <p>ALMOST-C is an arcade racing game. This policy explains how the game, its SUPERVOID.CODE Score API and its account management pages handle information.</p>

  <h2>Play locally or online</h2>
  <p>You can play single-player offline. An online player account is optional and is used for online rankings and multiplayer. The score service is shared among SUPERVOID.CODE games, so a player key identifies the same online account wherever that service is used.</p>
  <p>ALMOST-C is intended for teenagers aged 13 and older and adults. Offline play does not require an online account or a birth date. Before online access, the game asks for a birth date to determine whether the player is eligible. The date is self-reported, processed on the device and discarded. The game retains only local age eligibility, safety-reminder status and, for an ineligible user, the time after which the age screen can be shown again. The birth date and the local age-screen result are not sent to the Score API. Online features are unavailable for users of unknown age and users under 13. Where local law requires additional consent for using online services, obtain that consent before creating an online account. A parent or guardian can contact us to request help with a young person's account or data.</p>

  <h2>Information the game handles</h2>
  <ul>
    <li><strong>On your device.</strong> The game saves race progress, offline best scores, difficulty, audio and display settings, and soundtrack choices locally. Optional tilt and shake controls use motion sensor readings on the device to steer your proton and escape circular locks. Raw sensor readings are not uploaded. The Android save backup feature creates a file in a location you select; it contains local game settings and scores, not the online player key or the age-screen result.</li>
    <li><strong>Online player profile.</strong> When you create a player account, we store your chosen or assigned display name, a randomly generated player ID, an account creation date and a hash of the private player key used to authenticate requests. The key is kept by the game on your device so you can sign in. The account does not require your real name, email or phone number. Older clients without recorded acceptance of the online rules use an assigned public name.</li>
    <li><strong>Ranked scores and runs.</strong> When using online scores, the service receives the game and level or board, player and run IDs, client version, race seed, timing and submitted score. The shared API also accepts optional validation evidence. Run ticket and submission data are used to validate results and maintain rankings. Pending online scores and account information may be saved on your device.</li>
    <li><strong>Online multiplayer.</strong> When you join a match, the relay uses your player ID, display name, proton color, difficulty, temporary connection tickets and race-room information. During a match it transfers your in-game position, speed, route, race progress and status, and provides finish standings to other participants.</li>
    <li><strong>Online conduct and safety.</strong> We record the version and time of your acceptance of the online rules. We store the account IDs involved when you block another player or submit a report, the report category and its review status and timestamps, and any restrictions applied to a player name or account. Reports are available to the developer for moderation. A player you report is not shown your private player key or report details.</li>
    <li><strong>Technical request information.</strong> Connecting to the online service or these pages exposes basic network request information, such as your IP address, to the hosting provider. The API uses the connection IP address and player ID for rate limiting, service security and abuse prevention.</li>
    <li><strong>Support requests.</strong> If you contact us, we use the contact information and details you supply to respond and, where needed, verify your request.</li>
  </ul>
  <p>The game does not request access to your contacts, camera, microphone or precise location. The game's own code does not include advertising or analytics trackers. This policy does not cover the separate services or websites you use outside ALMOST-C.</p>

  <h2>Why we use this information</h2>
  <p>We use the information needed to provide your requested features (saved progress, player accounts, ranking and multiplayer) and to operate and protect the online service, including authenticating players, validating scores, responding to reports, enforcing the <a href="${TERMS_PATH}">online rules</a>, preventing misuse and resolving service problems. Where applicable, these activities are necessary to provide the requested service or support legitimate interests in service reliability and security.</p>

  <h2>Who receives information</h2>
  <ul>
    <li><strong>Other players and the public.</strong> Online leaderboard entries disclose player IDs, display names, scores, run duration and submission times. Other participants in your race receive your displayed identity, proton color and live race information. Use a nickname if you prefer.</li>
    <li><strong>Service providers.</strong> Cloudflare hosts the Score API, its D1 database and the multiplayer relay. If the secondary Supabase score mirror is configured, copies of accepted results (run and player IDs, display name, game and board, score, duration and submission time) are stored with Supabase. Player keys and validation evidence are not sent to that mirror. These providers handle information to operate the service, which may involve processing outside your country.</li>
    <li><strong>External sites.</strong> If you open the developer's website or another external service, that site has its own data handling practices.</li>
  </ul>
  <p>For more information about our hosting providers, see <a href="https://www.cloudflare.com/privacypolicy/">Cloudflare's privacy policy</a> and <a href="https://supabase.com/privacy">Supabase's privacy policy</a>.</p>

  <h2>How information is protected</h2>
  <p>Online communications use HTTPS or secure WebSockets. The service authenticates requests using a private player key, stores a hash instead of the original key on the server and restricts database and mirror access to server-side credentials. Keep your player key and any separate copy safe. These account management pages do not need you to install the game and do not store your key locally or put it in the page URL.</p>

  <h2 id="retention">Retention and deletion</h2>
  <p>Local progress and settings remain on your device until you remove them or the app's local data. Exported save files remain in the location you chose. An online account and its accepted score records normally remain available while that account exists. Expired, unsubmitted run tickets are periodically removed after seven days. Multiplayer room cleanup is scheduled when the race ends or reaches its 45-minute match limit, and expired matchmaking directory entries are swept periodically.</p>
  <p>You can permanently delete your online player account and the associated server-side profile, scores, run records, mirrored results and multiplayer session data. This removes your online rankings across the shared SUPERVOID.CODE Score API, including any other games that use that same player account. It also invalidates your private player key. Local offline saves are separate and can remain on your device.</p>
  <p>Online-terms acceptance is kept with the player account. Reports and block settings are linked to the accounts involved and are removed when either linked account is deleted. Block settings can also be removed from the game.</p>
  <p>If a service provider is temporarily unavailable when you request deletion, the account is made unavailable while deletion is completed. Retry using the same private key if the confirmation is interrupted. A minimal hashed reference to the deleted player ID is retained to keep delayed score mirror writes from restoring deleted data. A hashed deletion acknowledgment for retrying the same request is retained for seven days. Neither reference contains your display name or race scores. Provider-managed backups and network or security logs are subject to the relevant host's retention policies.</p>
  <p class="action-line"><a class="primary" href="${DELETE_PATH}">Delete online account and data</a></p>

  <h2>Your choices and contact information</h2>
  <p>You may play offline without creating an account, sign out of your profile or delete it. Signing out alone does not remove server records. To ask about the information held about you, request a correction, deletion or another applicable data protection right, contact SUPERVOID.CODE / Supervoid Editions at <a href="mailto:${CONTACT}">${CONTACT}</a>. We may need to verify that the request relates to your account. Do not send your private player key by email.</p>
  <p>Where applicable, you may also have rights to access, restrict, object to or receive a copy of your personal data and to lodge a complaint with a competent data protection authority. In Italy, this is the <a href="https://www.garanteprivacy.it/">Garante per la protezione dei dati personali</a>.</p>
`);

const terms = page('Terms of use', `
  <h1>ALMOST-C terms of use and online conduct</h1>
  <p class="muted">Developer: SUPERVOID.CODE · Supervoid Editions<br>Version 2026-12-19</p>
  <p>These terms apply to ALMOST-C and the shared SUPERVOID.CODE online score and multiplayer service. By accepting them in the game, you agree to follow these rules when using online features. You can play locally without creating an online account.</p>
  <p>The game is intended for ages 13 and older. Offline gameplay remains available without signing in or providing a birth date. The game uses a device-local age screen before enabling online rankings and multiplayer. If local law requires consent for your use of online services, obtain that consent before creating an online account. Online opponents may be people you do not know. Do not share your real name, contact information or private player key; use the reporting and blocking controls if you encounter inappropriate conduct.</p>

  <h2>Player accounts and public names</h2>
  <p>Choose a nickname suitable for other players to see. Your name and ranked results can appear in public leaderboards, and your name and race information can appear to other multiplayer participants. Keep your private player key secure. You can use it to recover your account on another device. Do not share it or another player's key.</p>
  <p>Names must not contain personal contact details, impersonate another person or the developer, or advertise or link to unrelated services. Do not evade name checks using alternate spelling, unusual characters, or other obfuscation.</p>

  <h2>Prohibited content and conduct</h2>
  <ul>
    <li>Harassment, bullying, threats, discrimination, hateful or dehumanising language, slurs, and abuse directed at other players.</li>
    <li>Sexually explicit or exploitative content, content that endangers or exploits minors, violent threats, and illegal content.</li>
    <li>Impersonation, disclosure of another person's personal information, fraud, spam, or promotion of harmful activities.</li>
    <li>Cheating, falsifying scores, disrupting races, circumventing blocks or moderation, submitting malicious reports, or attempting to compromise the game or service.</li>
  </ul>

  <h2>Reporting, blocking and moderation</h2>
  <p>Use Report in the online rankings or multiplayer interface to report objectionable names or player behaviour. Choose the appropriate reason and submit the report. Block a player to hide their leaderboard entries from your account and prevent future matchmaking with them. You can manage or remove your blocks in the game.</p>
  <p>Names are checked for objectionable content and may be temporarily replaced with a safe generated name while a report is reviewed. The developer reviews reports and can hide or replace a player's public name, remove invalid results, or restrict or suspend online access when appropriate. Blocking or name moderation may end an affected online match to prevent further interaction. Repeated or serious violations can result in account restrictions. Contact <a href="mailto:${CONTACT}">${CONTACT}</a> to request a review or appeal a moderation decision. Do not include your private player key in email.</p>

  <h2>Data and closing your account</h2>
  <p>The <a href="${PRIVACY_PATH}">privacy policy</a> explains how player information, reports, blocks and account acceptance are handled. You can permanently delete your shared online account through the game's Online Scores menu or the <a href="${DELETE_PATH}">online deletion page</a>. Local offline progress is separate.</p>
  <p>The online service may be updated to fix defects, improve gameplay or keep other players safe. When these rules change, the game may ask you to accept the current version before using custom online names. These rules do not limit any rights you have under applicable law.</p>
`);

const deletion = page('Delete online account', `
  <h1>Delete your ALMOST-C online account</h1>
  <p>Developer: SUPERVOID.CODE</p>
  <p>You can request account deletion here without reinstalling ALMOST-C. Enter the private player key for the account you want to delete. If you have the game, you can find your key under Score → Online scores → Show player key, or under Options → Privacy and account → Show key for account deletion.</p>
  <section class="warning" aria-labelledby="delete-impact">
    <h2 id="delete-impact">What deletion removes</h2>
    <ul>
      <li>Your online player profile and private key access.</li>
      <li>All online scores, rankings, ranked runs and multiplayer sessions associated with that account, including data copied to the score mirror.</li>
      <li>Online account access in any other SUPERVOID.CODE game using the same player key.</li>
    </ul>
    <p><strong>This is permanent.</strong> Offline game progress and saved files on your own device are separate. See the <a href="${PRIVACY_PATH}#retention">privacy policy</a> for retention and deletion details.</p>
  </section>
  <form id="delete-form" method="post" action="${DELETE_PATH}" autocomplete="off">
    <label for="player-key">Private player key</label>
    <input id="player-key" type="password" required maxlength="68" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="key-hint">
    <p id="key-hint" class="hint">Your key begins with <code>sv1_</code>. It is sent securely to the Score API to authenticate your request.</p>
    <label for="delete-confirm">Type DELETE to confirm permanent deletion</label>
    <input id="delete-confirm" type="text" required pattern="DELETE" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="6">
    <button id="delete-button" class="danger" type="submit" disabled>Delete account permanently</button>
  </form>
  <p id="delete-status" class="status" role="status" aria-live="polite" aria-atomic="true"></p>
  <noscript><p>JavaScript is required to send the deletion request securely. You can also contact support below.</p></noscript>
  <h2>Lost your player key?</h2>
  <p>You can request account deletion by contacting <a href="mailto:${CONTACT}?subject=ALMOST-C%20account%20deletion%20request">${CONTACT}</a>. Include your player display name and any information that can help identify your account. We will need to establish ownership before deleting an account. Do not send a private player key by email.</p>
`, '<script src="/almost-c/delete-account.js" defer></script>');

const deletionScript = `
const form = document.getElementById('delete-form');
const key = document.getElementById('player-key');
const confirmInput = document.getElementById('delete-confirm');
const button = document.getElementById('delete-button');
const status = document.getElementById('delete-status');
let pending = false;
button.disabled = false;

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (pending) return;
  if (!/^sv1_[a-f0-9]{64}$/.test(key.value.trim()) || confirmInput.value !== 'DELETE') {
    status.textContent = 'Enter a valid private player key and type DELETE.';
    return;
  }
  pending = true;
  button.disabled = true;
  key.disabled = true;
  confirmInput.disabled = true;
  form.setAttribute('aria-busy', 'true');
  status.textContent = 'Requesting account deletion. Please keep this page open.';
  let deleted = false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch('/v1/me/delete', {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key.value.trim() },
      body: JSON.stringify({ confirm: 'DELETE' }), signal: controller.signal,
    });
    const result = await response.json().catch(() => null);
    if (response.ok && result?.deleted === true) {
      deleted = true;
      key.value = '';
      confirmInput.value = '';
      form.hidden = true;
      status.textContent = 'Your online account and associated data have been deleted. You may close this page.';
    } else if (response.status === 401) {
      status.textContent = 'That player key was not accepted. Check the key, or contact support if the account was already deleted or you cannot sign in.';
    } else if (response.status === 429) {
      status.textContent = 'Too many requests. Wait a minute before trying again.';
    } else {
      status.textContent = 'Deletion is not yet confirmed. Keep your private key and retry this request later, or contact support.';
    }
  } catch {
    status.textContent = 'The connection was interrupted before we could confirm deletion. Try again with the same key, or contact support.';
  } finally {
    clearTimeout(timeout);
    form.removeAttribute('aria-busy');
    pending = false;
    if (!deleted) {
      button.disabled = false;
      key.disabled = false;
      confirmInput.disabled = false;
    }
  }
});
`;

const stylesheet = `
:root { color-scheme: dark; font-family: system-ui, -apple-system, sans-serif; color: #e8eeed; background: #080d13; line-height: 1.65; }
* { box-sizing: border-box; }
body { margin: 0; background: radial-gradient(ellipse at 30% 0%, #241328, transparent 35rem), #080d13; }
a { color: #a6faac; text-underline-offset: .2em; overflow-wrap: anywhere; }
a:hover { color: #fbb5e8; }
:focus-visible { outline: 3px solid #a6faac; outline-offset: 3px; }
.top, main, footer { width: min(100% - 2.5rem, 52rem); margin-inline: auto; }
.top { padding: 1.3rem 0; display: flex; flex-wrap: wrap; gap: .75rem 1.5rem; justify-content: space-between; align-items: center; border-bottom: 1px solid #32403f; }
.brand { color: #fff; font-size: 1.45rem; font-weight: 850; font-style: italic; line-height: 1.2; text-decoration: none; letter-spacing: -.05em; }
.brand span { color: #ff83df; }
nav { display: flex; flex-wrap: wrap; gap: 1rem; }
nav a { font-size: .92rem; }
main { padding-block: 2rem 3rem; }
h1 { color: #fff; font-size: clamp(1.7rem, 5vw, 2.5rem); line-height: 1.2; letter-spacing: -.035em; margin: 0 0 1rem; }
h2 { color: #d3ffd6; margin-top: 2.15rem; font-size: 1.22rem; line-height: 1.35; }
p { margin: .9rem 0; }
ul { padding-left: 1.35rem; }
li { margin-block: .6rem; }
.muted, .hint { color: #b7c8c9; font-size: .95rem; }
.warning { padding: .5rem 1.3rem 1rem; background: #261321; border: 1px solid #c76fae; border-radius: .65rem; margin-block: 1.6rem; }
.warning h2 { color: #ffc4ef; margin-top: .5rem; }
form { padding: 1.4rem; border: 1px solid #354b46; background: #10191e; border-radius: .65rem; margin-block: 1rem; }
label { display: block; font-size: 1rem; font-weight: 650; margin: .6rem 0 .45rem; }
input { display: block; width: 100%; padding: .75rem; background: #070d12; border: 1px solid #7a8e8d; border-radius: .35rem; color: #fff; font-size: 1rem; }
.primary, .danger { display: inline-block; font: inherit; font-weight: 650; text-align: center; border: 1px solid #b2f6b6; color: #09150b; border-radius: .35rem; padding: .7rem .95rem; background: #a6faac; text-decoration: none; cursor: pointer; }
.primary:hover { color: #09150b; background: #d2ffd5; }
.danger { margin-top: 1.4rem; color: #2a071e; background: #f8a5dd; border-color: #fbb5e8; }
.danger:hover { background: #ffd2ef; }
.danger:disabled { opacity: .58; cursor: default; }
.status { color: #d3ffd6; font-weight: 650; min-height: 1.65rem; }
footer { color: #b7c8c9; border-top: 1px solid #32403f; padding: 1rem 0 1.5rem; display: flex; flex-wrap: wrap; gap: .65rem 1.5rem; justify-content: space-between; font-size: .88rem; }
@media (max-width: 32rem) { .top, main, footer { width: min(100% - 1.5rem, 52rem); } form { padding: .9rem; } .danger { width: 100%; } }
`;

const resources = new Map([
  [PRIVACY_PATH, { body: privacy, type: 'text/html' }],
  [TERMS_PATH, { body: terms, type: 'text/html' }],
  [DELETE_PATH, { body: deletion, type: 'text/html' }],
  ['/almost-c/delete-account.js', { body: deletionScript, type: 'text/javascript' }],
  ['/almost-c/policy.css', { body: stylesheet, type: 'text/css' }],
]);

export function privacyPage(request) {
  const resource = resources.get(new URL(request.url).pathname.replace(/\/$/, ''));
  if (!resource) return null;
  const headers = {
    'Content-Type': resource.type + '; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  };
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response('Method not allowed', { status: 405, headers: { ...headers, Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  return new Response(request.method === 'HEAD' ? null : resource.body, { status: 200, headers });
}
