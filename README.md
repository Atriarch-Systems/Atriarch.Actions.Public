# Atriarch.Actions.Public

GitHub Actions for the public repositories in Atriarch-Systems. Public repositories cannot use
actions or workflows from a private repository, so the parts they need live here.

## Publish an image

`.github/workflows/publish-image.yml` builds one linux/amd64 image, scans it, and publishes it to the
Reliquary registry. The job signs in with its own GitHub identity. No password is stored, and the
caller passes no secrets.

```yaml
jobs:
  publish:
    permissions:
      contents: read
      id-token: write
    uses: Atriarch-Systems/Atriarch.Actions.Public/.github/workflows/publish-image.yml@<full commit>
    with:
      image: sample-app
```

The version is `v1.0.<run number>`. Change the part before the run number with `version-prefix`.
The workflow outputs `tag` and `digest`.

### What has to exist first

The registry refuses every caller by default. An operator adds one rule per image, which names the
repository and its numeric ID, the branch, the calling workflow file, this workflow at one full
commit, and the image. Moving a caller to a newer commit here means changing that rule too.

Publishing works on `push` and `workflow_dispatch` only. Pull requests cannot publish.

### What it guarantees

- The image that was scanned is the image that is published. The digest is read back and compared.
- A fixable CRITICAL vulnerability stops the publish.
- The sign-in happens after the build and scan, and the credential is deleted after the push.
- A version can be published once. Rerunning a finished run with different content fails.

## Tests

```sh
node --test actions/publish-image/publish.test.cjs
```

CI also pushes a real image to a local registry with `actions/publish-image/integration.cjs`.
