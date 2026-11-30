// Authorize the X app to post as @cluckingtimes and store the keys in Cloudflare.
//
// The developer app belongs to a different X account, so its "Generate Access Token"
// button would make a token for that account. This runs X's PIN-based OAuth 1.0a flow
// instead: you approve the app while signed in as @cluckingtimes, and the resulting
// token posts as @cluckingtimes.
//
// Usage (from the project folder):  node scripts/x-authorize.mjs
// Nothing secret is printed; the four values go straight to `wrangler pages secret put`.

import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';

const PROJECT = 'chicken-dashboard';
const API = 'https://api.twitter.com';

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => { if (s.startsWith(question)) rl.output.write(question); };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

function authHeader(method, url, consumerKey, consumerSecret, token, tokenSecret, extra = {}) {
  const oauth = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_version: '1.0',
    ...extra,
  };
  if (token) oauth.oauth_token = token;
  const paramString = Object.keys(oauth).sort().map((k) => `${enc(k)}=${enc(oauth[k])}`).join('&');
  const base = [method, enc(url), enc(paramString)].join('&');
  const key = `${enc(consumerSecret)}&${enc(tokenSecret || '')}`;
  oauth.oauth_signature = crypto.createHmac('sha1', key).update(base).digest('base64');
  return 'OAuth ' + Object.keys(oauth).sort().map((k) => `${enc(k)}="${enc(oauth[k])}"`).join(', ');
}

async function post(url, header) {
  const res = await fetch(url, { method: 'POST', headers: { Authorization: header } });
  const text = await res.text();
  if (!res.ok) throw new Error(`${url} -> ${res.status}: ${text}`);
  return Object.fromEntries(new URLSearchParams(text));
}

function putSecret(name, value) {
  const r = spawnSync('npx', ['wrangler', 'pages', 'secret', 'put', name, '--project-name', PROJECT], {
    input: value,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (r.status !== 0) throw new Error(`Storing ${name} failed`);
}

console.log('\nPaste the OAuth 1.0a Consumer Key and Secret from the X developer console.');
console.log('(Typing is hidden.)\n');
const consumerKey = await ask('Consumer Key (API Key): ', true);
const consumerSecret = await ask('Consumer Secret (API Key Secret): ', true);

const reqUrl = `${API}/oauth/request_token`;
const req = await post(reqUrl, authHeader('POST', reqUrl, consumerKey, consumerSecret, null, null, { oauth_callback: 'oob' }));

console.log('\n1. Open this link in a browser window signed in to X as @cluckingtimes:');
console.log(`\n   ${API}/oauth/authorize?oauth_token=${req.oauth_token}\n`);
console.log('2. Check that the page shows @cluckingtimes, click "Authorize app", and copy the PIN.\n');
const pin = await ask('PIN: ');

const accUrl = `${API}/oauth/access_token`;
const acc = await post(accUrl, authHeader('POST', accUrl, consumerKey, consumerSecret, req.oauth_token, req.oauth_token_secret, { oauth_verifier: pin }));

console.log(`\nAuthorized as @${acc.screen_name}.`);
if (acc.screen_name.toLowerCase() !== 'cluckingtimes') {
  console.log('That is not @cluckingtimes, so nothing was stored. Sign in as @cluckingtimes and run this again.');
  process.exit(1);
}

console.log('Storing the four keys in Cloudflare Pages...\n');
putSecret('X_API_KEY', consumerKey);
putSecret('X_API_SECRET', consumerSecret);
putSecret('X_ACCESS_TOKEN', acc.oauth_token);
putSecret('X_ACCESS_SECRET', acc.oauth_token_secret);
console.log('\nDone. The site can now post as @cluckingtimes.');
