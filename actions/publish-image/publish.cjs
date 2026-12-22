'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');

class PublishError extends Error {}
function check(ok, message) {
  if (!ok) throw new PublishError(message);
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const MANIFESTS = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];

function options(env) {
  const image = env.INPUT_IMAGE || '';
  const tag = env.INPUT_TAG || '';
  const imageId = env['INPUT_IMAGE-ID'] || '';
  check(
    image.length <= 255 && /^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/.test(image),
    'Supply an image name without a registry or tag.',
  );
  check(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag), 'Supply a valid version tag.');
  check(DIGEST.test(imageId), 'Supply the ID of the scanned local image.');
  check(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(env.GITHUB_REPOSITORY || ''), 'Run this in a GitHub job.');
  return { image, tag, imageId, caller: env.GITHUB_REPOSITORY };
}

// The issuer adds signed parameters, so append to the URL without rebuilding it.
function identityURL(raw, audience) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new PublishError('Grant this job id-token: write.');
  }
  check(
    url.protocol === 'https:' &&
      /^[a-z0-9.-]+\.actions\.githubusercontent\.com$/.test(url.hostname) &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.searchParams.has('audience'),
    'Unexpected GitHub identity endpoint.',
  );
  url.search += (url.search ? '&' : '?') + 'audience=' + encodeURIComponent(audience);
  return url.toString();
}

function credential(reply, caller) {
  check(
    reply &&
      reply.principal === 'ci:' + caller &&
      reply.username === 'token' &&
      reply.expires_in > 0 &&
      reply.expires_in <= 3600 &&
      typeof reply.password === 'string' &&
      /^[A-Za-z0-9._~-]+$/.test(reply.password),
    'The registry returned an unexpected identity or lifetime.',
  );
  // An image rule carries no role. A role would reach beyond this one image.
  check(
    Array.isArray(reply.roles) &&
      reply.roles.length === 0 &&
      Array.isArray(reply.trust_policies) &&
      reply.trust_policies.length === 1,
    'The registry returned broader access than one image rule.',
  );
  return reply.password;
}

function verify(raw, digest, imageId) {
  check(
    'sha256:' + createHash('sha256').update(raw).digest('hex') === digest,
    'The registry returned a different manifest from the one pushed.',
  );
  const manifest = JSON.parse(raw.toString('utf8'));
  check(MANIFESTS.includes(manifest.mediaType), 'Expected a single-platform image manifest.');
  // Docker's classic store names an image by its config, the containerd store by its manifest.
  check(
    imageId === digest || imageId === manifest.config?.digest,
    'The published image differs from the scanned image.',
  );
}

async function send(name, url, init, expected, fetcher) {
  let res;
  try {
    res = await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(30000) });
  } catch {
    throw new PublishError(name + ' connection failed.');
  }
  if (res.status !== expected) {
    if (res.body) await res.body.cancel();
    throw new PublishError(
      name === 'Registry login' && res.status === 403
        ? 'The registry has no rule for this repository, branch, workflow file and workflow commit.'
        : name + ' returned HTTP ' + res.status + '.',
    );
  }
  return res;
}

function docker(args, config) {
  const env = config ? { ...process.env, DOCKER_CONFIG: config } : process.env;
  const run = spawnSync('docker', args, { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  check(!run.error && run.status === 0, `docker ${args[0]} failed (exit ${run.status}).`);
  return run.stdout;
}

async function publish(env, registry, fetcher = fetch) {
  const { image, tag, imageId, caller } = options(env);
  const target = `${registry.host}/${image}:${tag}`;
  const inspect = () => docker(['image', 'inspect', '--format', '{{.Id}}', target]).trim();
  check(inspect() === imageId, 'The local tag no longer names the scanned image.');

  const identity = identityURL(env.ACTIONS_ID_TOKEN_REQUEST_URL, registry.origin);
  check(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, 'Grant this job id-token: write.');
  const issued = await send(
    'GitHub identity',
    identity,
    { headers: { Authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN } },
    200,
    fetcher,
  );
  const token = (await issued.json()).value;
  check(typeof token === 'string' && /^[A-Za-z0-9._~-]+$/.test(token), 'GitHub returned no job identity.');
  console.log('::add-mask::' + token);

  const exchanged = await send(
    'Registry login',
    registry.origin + '/service/rest/atriarch/v1/ci-token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ token }),
    },
    201,
    fetcher,
  );
  const reply = await exchanged.json();
  if (typeof reply.password === 'string') console.log('::add-mask::' + reply.password);
  const auth = Buffer.from('token:' + credential(reply, caller), 'utf8').toString('base64');
  console.log('::add-mask::' + auth);

  // The credential exists on disk only while Docker pushes.
  const config = fs.mkdtempSync(path.join(fs.realpathSync(env.RUNNER_TEMP), 'publish-image-'));
  let report;
  try {
    fs.writeFileSync(
      path.join(config, 'config.json'),
      JSON.stringify({ auths: { [registry.host]: { auth } } }),
      { mode: 0o600, flag: 'wx' },
    );
    report = docker(['push', target], config);
  } finally {
    fs.rmSync(config, { recursive: true, force: true });
  }

  const digests = report
    .split(/\r?\n/)
    .filter((line) => line.startsWith(tag + ': digest: '))
    .map((line) => line.slice((tag + ': digest: ').length).split(' ')[0]);
  check(digests.length === 1 && DIGEST.test(digests[0]), 'Docker did not report one digest.');

  const readback = await send(
    'Registry readback',
    `${registry.origin}/v2/${image}/manifests/${tag}`,
    { headers: { Authorization: 'Basic ' + auth, Accept: MANIFESTS.join(', ') } },
    200,
    fetcher,
  );
  verify(Buffer.from(await readback.arrayBuffer()), digests[0], imageId);
  check(inspect() === imageId, 'The local tag changed during the push.');
  console.log(`Published ${image}:${tag}@${digests[0]}`);
  return digests[0];
}

module.exports = { PublishError, options, identityURL, credential, verify, publish };
