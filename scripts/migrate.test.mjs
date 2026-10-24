import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pushMigrations } from './migrate.mjs';
import { spawnSync } from 'node:child_process';

test('successful migrations do not change the live connection pool', async () => {
  assert.equal(await pushMigrations(() => ({ status: 0 }), () => assert.fail('unexpected recovery'), () => assert.fail('unexpected wait')), 0);
});

test('SQL errors stop deployment without resetting connections or retrying', async () => {
  assert.equal(await pushMigrations(() => ({ status: 1, stderr: 'SQL syntax error' }), () => assert.fail('unexpected recovery'), () => assert.fail('unexpected wait')), 1);
});

test('a saturated session pool is recovered once, then the original migration is retried', async () => {
  const events = [];
  const outcomes = [{ status: 1, stderr: 'FATAL: (EMAXCONNSESSION) max clients reached' }, { status: 0 }];
  assert.equal(await pushMigrations(() => { events.push('push'); return outcomes.shift(); }, () => events.push('recover'), async (ms) => events.push(ms)), 0);
  assert.deepEqual(events, ['push', 'recover', 10000, 'push']);
});

test('persistent saturation remains fatal after one recovery', async () => {
  let attempts = 0, recoveries = 0;
  assert.equal(await pushMigrations(() => { attempts++; return { status: 1, stderr: 'EMAXCONNSESSION' }; }, () => recoveries++, async () => {}), 1);
  assert.equal(attempts, 2);
  assert.equal(recoveries, 1);
});

test('failed pool recovery prevents another migration attempt', async () => {
  let attempts = 0;
  await assert.rejects(pushMigrations(() => { attempts++; return { status: 1, stderr: 'EMAXCONNSESSION' }; }, () => { throw new Error('recovery refused'); }, async () => {}), /recovery refused/);
  assert.equal(attempts, 1);
});

test('pool recovery targets only the named HHCS pool with the matching database origin', () => {
  const id = '11111111111111111111111111111111';
  const preload = `import assert from 'node:assert/strict';
    let request = 0;
    globalThis.fetch = async (url, options) => {
      const path = new URL(url).pathname;
      request++;
      if (request === 1) {
        assert.equal(options.method, 'GET');
        return Response.json({success:true,result:[
          {id:'22222222222222222222222222222222',name:'other-app-db'},
          {id:'${id}',name:'hhcs-caredesk-db',origin:{host:'example.pooler.supabase.com',port:5432,database:'postgres',user:'postgres.test'}}
        ]});
      }
      if (request === 2) {
        assert.equal(path, '/client/v4/accounts/test-account/hyperdrive/configs/${id}');
        assert.equal(options.method, 'PATCH');
        assert.deepEqual(JSON.parse(options.body), {origin_connection_limit:5});
      } else {
        assert.equal(request, 3);
        assert.equal(path, '/client/v4/accounts/test-account/hyperdrive/configs/${id}/restart');
        assert.equal(options.method, 'POST');
      }
      return Response.json({success:true,result:{id:'${id}'}});
    };`;
  const env = { ...process.env, CLOUDFLARE_API_TOKEN: 'test-token', CLOUDFLARE_ACCOUNT_ID: 'test-account', SUPABASE_DB_URL: 'postgresql://postgres.test:test-password@example.pooler.supabase.com:5432/postgres' };
  const run = () => spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'scripts/hyperdrive.mjs', '--release-connections'], { env, encoding: 'utf8' });
  const good = run();
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /pool reduced to 5/);
  assert.doesNotMatch(good.stdout + good.stderr, /test-password|test-token/);
  env.SUPABASE_DB_URL = 'postgresql://postgres.other:test-password@different.pooler.supabase.com:5432/postgres';
  const wrongOrigin = run();
  assert.equal(wrongOrigin.status, 1);
  assert.match(wrongOrigin.stderr, /origin does not match/);
});
