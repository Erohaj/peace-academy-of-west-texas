// Checks the Svix signature verifier behind the resend-webhook endpoint.
//
// That endpoint is the only one in this project an unauthenticated stranger
// can POST to and have it write to `email_contacts`, and the signature check
// is the whole of its security: an accepted forgery saying "everybody
// bounced" would take the entire audience out of every future send, silently,
// and nothing in the panel would say why. So the check is tested against the
// two signature vectors Svix publishes, rather than against itself.
//
// Needs no Docker and no local stack -- the verifier uses only WebCrypto and
// base64, both of which Node has. It transpiles the TypeScript with the
// esbuild already in devDependencies, because Node cannot import .ts.
//
//   node supabase/tests/resend_webhook_signature.mjs
//
// Run it after touching _shared/svixSignature.ts. Vectors from
// docs.svix.com/receiving/verifying-payloads/how and /how-manual, read
// 2026-12-07.
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire, } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, '..', 'functions', '_shared', 'svixSignature.ts');
const out = join(mkdtempSync(join(tmpdir(), 'pawtx-svix-')), 'svixSignature.mjs');

// esbuild's own entry script run by this node, rather than `npx`: on Windows
// recent Node refuses to spawn a .cmd without a shell, and going through a
// shell to reach a binary already in node_modules is a quoting problem
// nobody needs. Also means the test cannot silently download a different
// esbuild than the one the project pins.
execFileSync(
  process.execPath,
  [createRequire(import.meta.url).resolve('esbuild/bin/esbuild'), source,
   '--bundle', '--format=esm', '--platform=node', '--log-level=warning',
   `--outfile=${out}`],
  { stdio: ['ignore', 'ignore', 'inherit'] }
);

const { verifySvixSignature, readSvixHeaders } = await import(pathToFileURL(out).href);

let passed = 0;
let failed = 0;

async function expect(name, shouldPass, options) {
  const result = await verifySvixSignature(options);
  const correct = shouldPass === result.ok;
  const detail = result.ok ? 'accepted' : `rejected: ${result.reason}`;
  console.log(`${correct ? 'ok  ' : 'FAIL'}  ${name} -- ${detail}`);
  if (correct) passed += 1;
  else failed += 1;
}

// The two published vectors. `nowSeconds` is pinned to each vector's own
// timestamp: the signatures are years old and every tolerance would reject
// them on the clock before the HMAC was ever reached.
const manual = {
  secret: 'whsec_plJ3nmyCDGBKInavdOK15jsl',
  headers: {
    id: 'msg_loFOjxBNrRLzqYUf',
    timestamp: '1731705121',
    signature: 'v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0='
  },
  body: '{"event_type":"ping","data":{"success":true}}',
  toleranceSeconds: 300,
  nowSeconds: 1731705121
};

const library = {
  secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
  headers: {
    id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
    timestamp: '1614265330',
    signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='
  },
  body: '{"test": 2432232314}',
  toleranceSeconds: 300,
  nowSeconds: 1614265330
};

await expect('published vector, manual page', true, manual);
await expect('published vector, library page', true, library);
await expect('secret given without its whsec_ prefix', true,
  { ...library, secret: 'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw' });

// Each of these changes one byte of what was signed. All must fail, or the
// endpoint would accept a payload somebody edited in flight.
await expect('body changed by one digit', false, { ...library, body: '{"test": 2432232315}' });
await expect('message id changed', false,
  { ...library, headers: { ...library.headers, id: 'msg_X5jXN8AQM9LWM0D4loKWxJek' } });
await expect('timestamp changed', false,
  { ...library, headers: { ...library.headers, timestamp: '1614265331' }, nowSeconds: 1614265331 });
await expect('signed with a different secret', false,
  { ...library, secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSx' });

// The clock.
await expect('older than the tolerance', false, { ...library, nowSeconds: 1614265330 + 301 });
await expect('old but inside a wide tolerance', true,
  { ...library, toleranceSeconds: 86400, nowSeconds: 1614265330 + 3600 });
await expect('tolerance 0 skips the clock entirely', true,
  { ...library, toleranceSeconds: 0, nowSeconds: 9999999999 });

// Rotation sends more than one signature; any valid one is a pass, and a
// version this code does not know must not shadow a v1 that is valid.
await expect('valid signature among several', true, {
  ...library,
  headers: {
    ...library.headers,
    signature:
      'v1,bm9ldHUjKzFob2VudXRob2VodWUzMjRvdWVvdW9ldQo= ' +
      'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='
  }
});
await expect('right digest but labelled v2', false,
  { ...library, headers: { ...library.headers, signature: 'v2,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=' } });

// Malformed input must fail closed rather than throw.
await expect('no signature header', false, { ...library, headers: { ...library.headers, signature: null } });
await expect('no id header', false, { ...library, headers: { ...library.headers, id: null } });
await expect('empty signature header', false, { ...library, headers: { ...library.headers, signature: '' } });
await expect('timestamp that is not a number', false,
  { ...library, headers: { ...library.headers, timestamp: 'soon' } });
await expect('secret that is not base64', false, { ...library, secret: 'whsec_!!!!not base64!!!!' });

// Svix's headers and the Standard Webhooks ones are aliases of each other.
const aliased = readSvixHeaders(
  new Headers({ 'webhook-id': 'a', 'webhook-timestamp': '1', 'webhook-signature': 'v1,x' })
);
const aliasesRead = aliased.id === 'a' && aliased.timestamp === '1' && aliased.signature === 'v1,x';
console.log(`${aliasesRead ? 'ok  ' : 'FAIL'}  standard-webhooks header names are read too`);
if (aliasesRead) passed += 1;
else failed += 1;

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
