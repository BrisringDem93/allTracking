import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const {normalizeOptions, normalizeBuiltIn} = await import('../src/options.ts');
const {default: allTracking} = await import('../src/index.ts');

const direct = {mode:'direct', metaPixelId:'123456789', ga4Id:'G-TEST123'};

test('built-in options: strict validation, defaults, no endpoint mixing', () => {
  const built = normalizeBuiltIn({tracking:direct});
  assert.deepEqual(built.tracking, {enabled:true, mode:'direct', ga4Id:'G-TEST123', metaPixelId:'123456789', cmp:'bridge', attribution:true, formEvents:true, serverMeta:true});
  assert.equal(built.policy.version, '1');
  assert.equal(normalizeBuiltIn({tracking:{mode:'gtm', gtmId:'GTM-TEST123', cmp:'iubenda', attribution:false}}).tracking.attribution, false);
  for (const tracking of [
    {}, {mode:'off'}, {mode:'gtm'}, {mode:'direct'}, {mode:'direct', ga4Id:'UA-1'}, {mode:'direct', metaPixelId:'abc'},
    {mode:'gtm', gtmId:'gtm-x'}, {...direct, cmp:'onetrust'}, {...direct, formEvents:'yes'}, {...direct, token:'secret'}, null, [],
  ]) assert.throws(() => normalizeOptions({tracking}), /tracking/i, JSON.stringify(tracking));
  for (const policy of [{version:'a b'}, {privacy:''}, {cookie:7}, {extra:1}, null]) assert.throws(() => normalizeOptions({tracking:direct, policy}), /policy/i, JSON.stringify(policy));
  assert.throws(() => normalizeOptions({policy:{version:'2'}}), /requires tracking/);
  for (const key of ['configEndpoint', 'policyEndpoint', 'consentEndpoint', 'pageViewEndpoint', 'eventEndpoint']) {
    assert.throws(() => normalizeOptions({tracking:direct, [key]:'/api/x'}), /built-in/, key);
  }
});

test('built-in options point the browser at the injected routes, under the base path, without settings in the page', () => {
  const normalized = normalizeOptions({tracking:direct, policy:{privacy:'Testo privacy lungo'}});
  assert.equal(normalized.configEndpoint, '/_alltracking/config.json');
  assert.equal(normalized.policyEndpoint, '/_alltracking/policy.json');
  assert.equal(normalized.consentEndpoint, '/_alltracking/consent');
  assert.equal(normalized.eventEndpoint, '/_alltracking/event');
  assert.equal(Object.hasOwn(normalized, 'pageViewEndpoint'), false);
  assert.equal(JSON.stringify(normalized).includes('Testo privacy'), false);
  assert.equal(JSON.stringify(normalized).includes('123456789'), false);
  assert.deepEqual(normalizeOptions(normalized), normalized, 'stable under re-normalization (page bootstrap)');
  for (const base of ['/docs', '/docs/']) assert.equal(normalizeOptions({tracking:direct}, base).eventEndpoint, '/docs/_alltracking/event');
  assert.equal(normalizeOptions({eventEndpoint:'/api/meta'}).eventEndpoint, '/api/meta', 'own backend can implement the same contract');
});

const setup = (overrides = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'alltracking-codegen-'));
  const calls = {scripts:[], routes:[]};
  return {
    dir, calls,
    hooks: {
      command:'build',
      config:{base:'/', site:'https://site.test', adapter:{name:'@astrojs/node'}},
      injectScript:(...args) => calls.scripts.push(args),
      injectRoute:route => calls.routes.push(route),
      createCodegenDir:() => pathToFileURL(dir + '/'),
      ...overrides,
    },
  };
};

test('integration injects config/policy (static) and consent/event (on demand) routes', t => {
  const {dir, calls, hooks} = setup();
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  allTracking({tracking:direct, policy:{version:'2026-11'}}).hooks['astro:config:setup'](hooks);
  assert.deepEqual(calls.routes.map(r => [r.pattern, r.prerender]), [
    ['/_alltracking/config.json', true], ['/_alltracking/policy.json', true], ['/_alltracking/consent', false], ['/_alltracking/event', false],
  ]);
  const source = name => readFileSync(new URL(name, pathToFileURL(dir + '/')), 'utf8');
  assert.match(source('config.js'), /export const GET = configResponse\(\{"tracking":\{"enabled":true,"mode":"direct"/);
  assert.match(source('policy.js'), /"version":"2026-11"/);
  for (const name of ['consent.js', 'event.js']) {
    assert.match(source(name), /import \{getSecret\} from 'astro:env\/server';/, name);
    assert.match(source(name), /export const prerender = false;/, name);
    assert.match(source(name), /"site":"https:\/\/site\.test\/?"/, name);
  }
  assert.match(source('event.js'), /export const POST = eventRoute\(/);
  for (const route of calls.routes) assert.ok(route.entrypoint instanceof URL && route.entrypoint.href.startsWith(pathToFileURL(dir).href));
  const page = calls.scripts.find(([stage]) => stage === 'page')[1];
  assert.match(page, /"eventEndpoint":"\/_alltracking\/event"/);
  assert.match(page, /"consentEndpoint":"\/_alltracking\/consent"/);
  assert.doesNotMatch(page, /123456789|2026-11/, 'settings are served by the routes, not inlined in every page');
});

test('integration: clear error without adapter at build, works in dev, honours base, legacy mode untouched', t => {
  const noAdapter = setup({config:{base:'/'}});
  t.after(() => rmSync(noAdapter.dir, {recursive:true, force:true}));
  assert.throws(() => allTracking({tracking:direct}).hooks['astro:config:setup'](noAdapter.hooks), /adapter.*npx astro add node/s);
  assert.equal(noAdapter.calls.routes.length, 0);

  const dev = setup({command:'dev', config:{base:'/blog/'}});
  t.after(() => rmSync(dev.dir, {recursive:true, force:true}));
  allTracking({tracking:direct}).hooks['astro:config:setup'](dev.hooks);
  assert.equal(dev.calls.routes.length, 4, 'astro dev renders on demand without an adapter');
  assert.match(dev.calls.scripts.at(-1)[1], /"eventEndpoint":"\/blog\/_alltracking\/event"/);

  const disabled = setup({config:{base:'/'}});
  t.after(() => rmSync(disabled.dir, {recursive:true, force:true}));
  allTracking({tracking:direct, disabled:true}).hooks['astro:config:setup'](disabled.hooks);
  assert.equal(disabled.calls.routes.length, 0, 'disabled: no routes, no adapter needed');

  const legacy = [];
  allTracking({pageViewEndpoint:'/api/pageview'}).hooks['astro:config:setup']({injectScript:(...args) => legacy.push(args)});
  assert.doesNotMatch(legacy[0][1], /eventEndpoint/, 'host-backend setups keep the previous contract');
});

test('server option: n8n endpoint like WordPress, validated, secrets only from the environment', t => {
  const server = {endpoint:'https://n8n.example.com/webhook/meta', pixelId:'987654321', testEventCode:'TEST42', authHeader:'X-API-Key', consentLogEndpoint:'https://n8n.example.com/webhook/consent'};
  assert.deepEqual(normalizeBuiltIn({tracking:direct, server}).server, {...server, direct:false});
  assert.deepEqual(normalizeBuiltIn({tracking:direct}).server, {endpoint:'', consentLogEndpoint:'', pixelId:'', testEventCode:'', authHeader:'', direct:false});
  for (const bad of [
    {endpoint:'http://n8n.example.com/webhook'}, {endpoint:'https://user:pass@n8n.example.com/x'}, {endpoint:'not a url'}, {endpoint:7},
    {consentLogEndpoint:'ftp://x.test/'}, {pixelId:'abc'}, {testEventCode:'bad code'}, {authHeader:'Bad Header'}, {direct:'yes'}, {extra:1},
  ]) assert.throws(() => normalizeOptions({tracking:direct, server:bad}), /server/, JSON.stringify(bad));
  for (const key of ['accessToken', 'authValue', 'token']) assert.throws(() => normalizeOptions({tracking:direct, server:{[key]:'x'}}), /environment variable/, key);
  assert.throws(() => normalizeOptions({server}), /requires tracking/);

  const {dir, calls, hooks} = setup();
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  allTracking({tracking:direct, server}).hooks['astro:config:setup'](hooks);
  const source = name => readFileSync(new URL(name, pathToFileURL(dir + '/')), 'utf8');
  assert.match(source('event.js'), /"endpoint":"https:\/\/n8n\.example\.com\/webhook\/meta"/);
  assert.match(source('consent.js'), /"consentLogEndpoint":"https:\/\/n8n\.example\.com\/webhook\/consent"/);
  for (const name of ['config.js', 'policy.js']) assert.doesNotMatch(source(name), /n8n\.example\.com/, `${name} is public: no destination in it`);
  for (const [, script] of calls.scripts) assert.doesNotMatch(script, /n8n\.example\.com/, 'never in the page');
});
