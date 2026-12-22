'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { options, identityURL, credential, verify } = require('./publish.cjs');

const id = 'sha256:' + 'a'.repeat(64);
const env = {
  INPUT_IMAGE: 'sample-app',
  INPUT_TAG: 'v1.0.7',
  'INPUT_IMAGE-ID': id,
  GITHUB_REPOSITORY: 'Example/App',
};
const reply = {
  principal: 'ci:Example/App',
  username: 'token',
  password: 'atr_ci_abc.123',
  expires_in: 3600,
  roles: [],
  trust_policies: ['sample-app-publish'],
};

test('accepts one image, tag and image ID', () => {
  assert.deepEqual(options(env), { image: 'sample-app', tag: 'v1.0.7', imageId: id, caller: 'Example/App' });
});

test('rejects names that could redirect the push', () => {
  for (const image of ['', 'Upper', 'a:1', 'evil.example/a:b', '../a', 'a//b', '-a', 'a b', 'a\n']) {
    assert.throws(() => options({ ...env, INPUT_IMAGE: image }), /image name/, image);
  }
  for (const tag of ['', '-flag', 'a b', 'a/b', 'a\n']) {
    assert.throws(() => options({ ...env, INPUT_TAG: tag }), /version tag/, tag);
  }
  assert.throws(() => options({ ...env, 'INPUT_IMAGE-ID': 'latest' }), /scanned/);
});

test('asks only GitHub for the identity and keeps its signed parameters', () => {
  const good = 'https://run.actions.githubusercontent.com/token?api=1&sig=a%2Fb';
  assert.equal(
    identityURL(good, 'https://registry.example'),
    good + '&audience=https%3A%2F%2Fregistry.example',
  );
  for (const bad of [
    undefined,
    'http://run.actions.githubusercontent.com/t',
    'https://actions.githubusercontent.com.evil.example/t',
    'https://user@run.actions.githubusercontent.com/t',
    good + '&audience=x',
  ]) {
    assert.throws(() => identityURL(bad, 'https://registry.example'));
  }
});

test('accepts one image rule and refuses anything broader', () => {
  assert.equal(credential(reply, 'Example/App'), reply.password);
  for (const change of [
    { principal: 'ci:Example/Other' },
    { roles: ['publisher'] },
    { trust_policies: [] },
    { trust_policies: ['a', 'b'] },
    { expires_in: 7200 },
    { username: 'admin' },
    { password: 'a\nb' },
  ]) {
    assert.throws(() => credential({ ...reply, ...change }, 'Example/App'), JSON.stringify(change));
  }
});

test('binds the published manifest to the scanned image', () => {
  const raw = Buffer.from(
    JSON.stringify({ mediaType: 'application/vnd.oci.image.manifest.v1+json', config: { digest: id } }),
  );
  const digest = 'sha256:' + createHash('sha256').update(raw).digest('hex');
  verify(raw, digest, id);
  verify(raw, digest, digest);
  assert.throws(() => verify(raw, id, id), /different manifest/);
  assert.throws(() => verify(raw, digest, 'sha256:' + 'b'.repeat(64)), /scanned image/);
  const index = Buffer.from(JSON.stringify({ mediaType: 'application/vnd.oci.image.index.v1+json' }));
  const other = 'sha256:' + createHash('sha256').update(index).digest('hex');
  assert.throws(() => verify(index, other, other), /single-platform/);
});
