import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);
try { const { Entry } = require('@napi-rs/keyring'); const e = new Entry('infaixcode-p0-06-spike', 'probe');
  e.setPassword('not-a-secret-probe'); const ok = e.getPassword() === 'not-a-secret-probe'; e.deletePassword(); console.log('keyring roundtrip', ok);
} catch (e) { console.log('keyring FAIL', e.message); }
try { const D = require('better-sqlite3'); const d = new D(':memory:'); d.exec("create virtual table t using fts5(x); insert into t values('hello world')");
  console.log('better-sqlite3 fts5', d.prepare("select count(*) c from t where t match 'hello'").get().c, 'sqlite', d.prepare('select sqlite_version() v').get().v);
} catch (e) { console.log('better-sqlite3 FAIL', e.message); }
