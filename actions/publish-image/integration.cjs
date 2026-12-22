'use strict';
// Pushes a real image to a throwaway local registry. GitHub and the token
// exchange are stubbed, so no identity or outside registry is involved.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { publish } = require('./publish.cjs');

const registry = { host: 'localhost:5000', origin: 'http://localhost:5000' };
const target = registry.host + '/sample-app:v1.0.7';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const json = (status, body) => new Response(JSON.stringify(body), { status });

const context = fs.mkdtempSync(path.join(os.tmpdir(), 'context-'));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-'));
fs.writeFileSync(path.join(context, 'Dockerfile'), 'FROM scratch\nCOPY Dockerfile /\n');
docker('buildx', 'build', '--load', '--provenance=false', '--tag', target, context);

const reply = {
  principal: 'ci:Example/App',
  username: 'token',
  password: 'sample',
  expires_in: 3600,
  roles: [],
  trust_policies: ['sample-app-publish'],
};
let answer = reply;
const fetcher = (url, init) => {
  if (url.startsWith('https://run.actions.githubusercontent.com/')) return json(200, { value: 'identity' });
  if (url.endsWith('/ci-token')) {
    assert.equal(init.body, '{"token":"identity"}');
    return answer ? json(201, answer) : json(403, {});
  }
  return fetch(url, init);
};
const env = {
  INPUT_IMAGE: 'sample-app',
  INPUT_TAG: 'v1.0.7',
  'INPUT_IMAGE-ID': docker('image', 'inspect', '--format', '{{.Id}}', target),
  GITHUB_REPOSITORY: 'Example/App',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://run.actions.githubusercontent.com/token?api=1',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request',
  RUNNER_TEMP: temp,
};
const published = () => fetch(registry.origin + '/v2/sample-app/manifests/v1.0.7').then((r) => r.status);

(async () => {
  answer = null;
  await assert.rejects(publish(env, registry, fetcher), /no rule for this repository/);
  answer = { ...reply, roles: ['publisher'] };
  await assert.rejects(publish(env, registry, fetcher), /broader access/);
  await assert.rejects(
    publish({ ...env, 'INPUT_IMAGE-ID': 'sha256:' + '0'.repeat(64) }, registry, fetcher),
    /scanned image/,
  );
  assert.equal(await published(), 404, 'a refused job must publish nothing');

  answer = reply;
  assert.match(await publish(env, registry, fetcher), /^sha256:[0-9a-f]{64}$/);
  assert.equal(await published(), 200);
  assert.deepEqual(fs.readdirSync(temp), [], 'the credential must be gone');
  console.log('integration ok');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
