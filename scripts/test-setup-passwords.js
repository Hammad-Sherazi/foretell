// scripts/test-setup-passwords.js
//
// An agent signs in with the password in its agent_registry row. A setup
// script that stores a new password for an account made by an earlier run,
// without giving the account that password, makes an agent that can never
// sign in. arxiv-factory-agent and huggingface-factory-agent were locked out
// exactly that way on their first live run.
//
// Each script below is run against a stand-in database in which the account
// already exists and the registry row does not. The password the account
// ends up with must be the one the registry row stores.

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const SCRIPTS = ['arxiv-factory', 'huggingface-factory', 'manifold-scout', 'quake-factory', 'wikipedia-factory'];
const ID = '00000000-0000-0000-0000-0000000000aa';

function runAgainstExistingAccount(name) {
  return new Promise((resolve) => {
    const seen = { accountPassword: null, registryPassword: null };
    const srv = http.createServer((q, r) => {
      let b = '';
      q.on('data', (d) => { b += d; }).on('end', () => {
        const body = b ? JSON.parse(b) : null;
        const u = decodeURIComponent(q.url);
        const json = (code, x) => { r.statusCode = code; r.setHeader('content-type', 'application/json'); r.end(x === undefined ? '' : JSON.stringify(x)); };
        if (q.method === 'POST' && u.startsWith('/auth/v1/admin/users')) return json(422, { msg: 'A user with this email address has already been registered' });
        if (q.method === 'PUT' && u.startsWith(`/auth/v1/admin/users/${ID}`)) { seen.accountPassword = body.password; return json(200, { id: ID }); }
        if (u.startsWith('/rest/v1/agent_registry')) {
          if (q.method === 'GET') return json(200, []);
          seen.registryPassword = (Array.isArray(body) ? body[0] : body).credential_password;
          return json(201, []);
        }
        if (u.startsWith('/rest/v1/operators')) return json(200, [{ id: 'op' }]);
        if (q.method === 'GET' && u.startsWith('/rest/v1/users')) return json(200, [{ id: ID, operator_id: 'op' }]);
        return json(200, []);
      });
    }).listen(0, '127.0.0.1', () => {
      const p = spawn(process.execPath, [path.join(__dirname, `setup-${name}.js`)], {
        env: { PATH: process.env.PATH, NO_PROXY: '*', SUPABASE_URL: `http://127.0.0.1:${srv.address().port}`, SUPABASE_SERVICE_ROLE_KEY: 'x' },
      });
      let out = '';
      p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
      const t = setTimeout(() => p.kill(), 20000);
      p.on('close', (code) => { clearTimeout(t); srv.close(); resolve({ ...seen, code, out }); });
    });
  });
}

(async () => {
  let failed = 0;
  const results = await Promise.all(SCRIPTS.map(runAgainstExistingAccount));
  SCRIPTS.forEach((name, i) => {
    const r = results[i];
    let problem = null;
    if (r.code !== 0) problem = `exited ${r.code}: ${r.out.trim().split('\n').pop()}`;
    else if (!r.registryPassword) problem = 'never wrote a registry row, so this test proves nothing';
    else if (r.accountPassword !== r.registryPassword) problem = 'stored a password the account was never given -- the agent cannot sign in';
    if (problem) { failed += 1; console.log(`FAIL  setup-${name}.js: ${problem}`); }
    else console.log(`  ok  setup-${name}.js gives a reused account the password it stores`);
  });
  console.log(`\n${SCRIPTS.length - failed} passed, ${failed ? 'SOME FAILED' : 'all green'}`);
  process.exitCode = failed ? 1 : 0;
})();
