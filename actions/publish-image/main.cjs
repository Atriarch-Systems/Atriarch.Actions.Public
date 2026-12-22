'use strict';
const fs = require('node:fs');
const { PublishError, publish } = require('./publish.cjs');

publish(process.env, { host: 'reliquary.atriarch.systems', origin: 'https://reliquary.atriarch.systems' })
  .then((digest) => fs.appendFileSync(process.env.GITHUB_OUTPUT, `digest=${digest}\n`))
  .catch((error) => {
    // Never print response bodies, parser errors or Docker's own output.
    console.error(
      '::error::' + (error instanceof PublishError ? error.message : 'Could not publish the image.'),
    );
    process.exitCode = 1;
  });
