const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { loadEnvConfig } = require('@next/env');

loadEnvConfig(path.resolve(__dirname, '..'));

require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(
  fs.readFileSync(filename, 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText, filename);

const { LUMIX_PUBLIC_CONFIG } = require('../components/runtime-config.ts');

test('Blux app ID remains deployment-specific, independent of Stellar settings', (t) => {
  const original = process.env.NEXT_PUBLIC_BLUX_APP_ID;
  t.after(() => {
    if (original === undefined) delete process.env.NEXT_PUBLIC_BLUX_APP_ID;
    else process.env.NEXT_PUBLIC_BLUX_APP_ID = original;
  });
  delete process.env.NEXT_PUBLIC_BLUX_APP_ID;
  assert.throws(() => LUMIX_PUBLIC_CONFIG.bluxAppId, /Missing required environment variable: NEXT_PUBLIC_BLUX_APP_ID/);
  process.env.NEXT_PUBLIC_BLUX_APP_ID = '  demo-blux-app  ';
  assert.equal(LUMIX_PUBLIC_CONFIG.bluxAppId, 'demo-blux-app');
});
