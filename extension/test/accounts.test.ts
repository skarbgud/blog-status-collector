// 다중 계정: 파일명 규칙, 레지스트리(레거시 보존·전환·복구), 수집/오늘 유입의 계정 전환과 A/B 완전 격리.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb, type NodeSql } from './node-sql.js';
import {
  ACCOUNTS_STORAGE_KEY, AccountRegistry, DEFAULT_DB_FILE, dbFileForBlog, isValidDbFile, type StorageLike,
} from '../src/core/accounts.js';
import { S, runCollection } from '../src/core/collector.js';
import { StatClient } from '../src/core/naver.js';
import { getSetting, setSetting } from '../src/core/sql.js';
import { TODAY_KEY, readToday, refreshToday } from '../src/core/today.js';

const NOW = new Date('2026-11-21T01:00:00Z'); // KST 11/21 10:00
const TODAY = '2026-11-21';
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function memStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => (k in data ? data[k]! : null),
    setItem: (k, v) => { data[k] = v; },
  };
}

const refererBody = (date: string, domain: string, cv = 3) => ({
  statusCode: 200, result: { statDataList: [
    { dataId: 'refererTotal', data: { rows: { date: [date], cv: [cv], referrerSearchEngine: ['0'], referrerDomain: [domain], cv_p: [100] } } },
    { dataId: 'refererTotalCount', data: { value: cv } },
    { dataId: 'dashboard', data: { value: { isToday: false } } },
  ] },
});

const count = async (sql: NodeSql, q: string) => Number((await sql.query(q))[0]?.n);

test('dbFileForBlog: 안전하고 결정적이며 비슷한 ID도 서로 다른 파일명을 준다', () => {
  const f1 = dbFileForBlog('myblog');
  const f2 = dbFileForBlog('myblog');
  const f3 = dbFileForBlog('myblog2');
  const evil = dbFileForBlog('../../etc/passwd');
  assert.equal(f1, f2);
  assert.notEqual(f1, f3);
  assert.notEqual(f1, DEFAULT_DB_FILE);
  assert.ok(isValidDbFile(f1));
  assert.ok(isValidDbFile(f3));
  assert.ok(isValidDbFile(evil));
  assert.ok(!evil.includes('..'));
  assert.equal(isValidDbFile('/../../bad.sqlite3'), false);
});

test('AccountRegistry: 기존 단일 DB 계정을 보존하고, 새 계정 추가 후 A↔B 전환이 된다', () => {
  const store = memStorage();
  const reg = new AccountRegistry(store);
  const a = reg.registerLegacy('acctA', '2026-11-20T00:00:00Z');
  assert.equal(a.file, DEFAULT_DB_FILE);
  assert.equal(reg.activeBlogId(), 'acctA');

  const b = reg.ensure('acctB', '2026-11-21T00:00:00Z');
  assert.notEqual(b.file, DEFAULT_DB_FILE);
  assert.ok(isValidDbFile(b.file));
  assert.equal(reg.list().length, 2);

  reg.setActive('acctB', '2026-11-21T01:00:00Z');
  assert.equal(reg.activeBlogId(), 'acctB');
  assert.equal(reg.activeFile(), b.file);

  // 다시 읽어도 유지되고 A로 돌아올 수 있다.
  const reloaded = new AccountRegistry(store);
  assert.equal(reloaded.activeBlogId(), 'acctB');
  reloaded.setActive('acctA', '2026-11-21T02:00:00Z');
  assert.equal(reloaded.activeFile(), DEFAULT_DB_FILE);
  assert.equal(reloaded.fileFor('acctB'), b.file);
});

test('AccountRegistry: 저장된 값이 깨졌거나 허용되지 않은 파일명이면 걸러 낸다', () => {
  const broken = memStorage({ [ACCOUNTS_STORAGE_KEY]: '{not-json' });
  assert.deepEqual(new AccountRegistry(broken).list(), []);

  const badFile = memStorage({
    [ACCOUNTS_STORAGE_KEY]: JSON.stringify({
      activeBlogId: 'bad',
      accounts: [
        { blogId: 'bad', file: '/evil.sqlite3', lastSeenAt: '2026-11-21T00:00:00Z' },
        { blogId: 'good', file: DEFAULT_DB_FILE, lastSeenAt: '2026-11-21T00:00:00Z' },
      ],
    }),
  });
  const reg = new AccountRegistry(badFile);
  assert.equal(reg.list().length, 1);
  assert.equal(reg.activeBlogId(), 'good');
});

test('runCollection: 다른 계정 로그인 시 해당 계정 DB로 전환해 수집하고 기존 계정 DB는 건드리지 않는다', async () => {
  const dbA = await memoryDb();
  const dbB = await memoryDb();
  await setSetting(dbA, S.blogId, 'acctA');
  await setSetting(dbA, S.otherAccount, '2026-11-20T00:00:00Z'); // 이전에 막혔던 흔적
  await dbA.query(
    `INSERT INTO referrer_daily (stat_date, referrer_name, search_engine, visits, ratio, collected_at)
     VALUES ('2026-11-20', 'A전용유입', 0, 42, 100, '2026-11-20T01:00:00Z')`);
  const aRunsBefore = await count(dbA, 'SELECT COUNT(*) AS n FROM run_log');

  let currentBlog = 'acctB';
  const switched: string[] = [];
  const dbs = new Map<string, NodeSql>([['acctA', dbA], ['acctB', dbB]]);
  const makeClient = (domain: string) => (max: number) => new StatClient({
    maxRequests: max, random: () => 0, sleep: async () => {},
    fetchFn: async (url) => {
      if (url.pathname === '/api/blog/user-info') return json({ blogId: currentBlog });
      if (url.pathname === '/api/blog/daily/referer/total') return json(refererBody(url.searchParams.get('startDate')!, domain, 7));
      return new Response(null, { status: 404 });
    },
  });

  // 1) B 계정으로 로그인돼 있을 때 수집 → dbB로 전환, dbA는 그대로
  const rB = await runCollection({
    sql: dbA, trigger: 'manual', manual: true, now: NOW,
    makeClient: makeClient('B전용유입'),
    switchAccount: async (blogId) => {
      switched.push(blogId);
      return dbs.get(blogId)!;
    },
  });
  assert.equal(rB.outcome, 'done', rB.message);
  assert.deepEqual(switched, ['acctB']);
  assert.equal(await getSetting(dbB, S.blogId), 'acctB');
  assert.equal(await count(dbB, "SELECT COUNT(*) AS n FROM referrer_daily WHERE referrer_name = 'B전용유입'"), 90);
  assert.equal(await count(dbB, "SELECT COUNT(*) AS n FROM referrer_daily WHERE referrer_name = 'A전용유입'"), 0);
  assert.equal(await count(dbB, "SELECT COUNT(*) AS n FROM run_log WHERE outcome = 'done'"), 1);

  // dbA에는 B 데이터도, B 수집 로그도 들어가지 않았다.
  assert.equal(await getSetting(dbA, S.blogId), 'acctA');
  assert.equal(await count(dbA, "SELECT COUNT(*) AS n FROM referrer_daily WHERE referrer_name = 'A전용유입'"), 1);
  assert.equal(await count(dbA, "SELECT COUNT(*) AS n FROM referrer_daily WHERE referrer_name = 'B전용유입'"), 0);
  assert.equal(await count(dbA, 'SELECT COUNT(*) AS n FROM run_log'), aRunsBefore);

  // 2) 다시 A 계정으로 로그인 → dbA로 돌아가고 예전 'other_account_seen_at' 경고는 지워진다.
  currentBlog = 'acctA';
  const rA = await runCollection({
    sql: dbB, trigger: 'manual', manual: true, now: NOW,
    makeClient: makeClient('A전용유입'),
    switchAccount: async (blogId) => {
      switched.push(blogId);
      return dbs.get(blogId)!;
    },
  });
  assert.equal(rA.outcome, 'done', rA.message);
  assert.deepEqual(switched, ['acctB', 'acctA']);
  assert.equal(await getSetting(dbA, S.otherAccount), null);
  assert.equal(await count(dbA, "SELECT COUNT(*) AS n FROM referrer_daily WHERE referrer_name = 'B전용유입'"), 0);
  assert.equal(await count(dbB, "SELECT COUNT(*) AS n FROM referrer_daily WHERE referrer_name = 'B전용유입'"), 90);
});

test('refreshToday: 다른 계정 로그인 시 해당 계정 DB에 오늘 유입을 저장하고 기존 계정은 건드리지 않는다', async () => {
  const dbA = await memoryDb();
  const dbB = await memoryDb();
  await setSetting(dbA, S.blogId, 'acctA');
  await setSetting(dbA, TODAY_KEY, JSON.stringify({
    date: TODAY, fetchedAt: NOW.toISOString(),
    rows: [{ date: TODAY, referrer: 'A오늘', searchEngine: false, visits: 5, ratio: 100 }],
    queries: [], urls: [], urlsComplete: true,
  }));

  const snapB = await refreshToday({
    sql: dbA, now: NOW,
    switchAccount: async (blogId) => {
      assert.equal(blogId, 'acctB');
      await setSetting(dbB, S.blogId, blogId);
      return dbB;
    },
    makeClient: (max) => new StatClient({
      maxRequests: max, random: () => 0, sleep: async () => {},
      fetchFn: async (url) => {
        const d = url.searchParams.get('startDate')!;
        if (url.pathname === '/api/blog/user-info') return json({ blogId: 'acctB' });
        if (url.pathname === '/api/blog/daily/referer/total') {
          return json({ statusCode: 200, result: { statDataList: [
            { dataId: 'refererTotal', data: { rows: { date: [d], cv: [9], referrerSearchEngine: ['0'], referrerDomain: ['B오늘'], cv_p: [100] } } },
            { dataId: 'refererTotalCount', data: { value: 9 } },
            { dataId: 'dashboard', data: { value: { isToday: true } } },
          ] } });
        }
        if (url.pathname === '/api/blog/daily/referer/total/detail') {
          return json({ statusCode: 200, result: { statDataList: [
            { dataId: 'refererDetail', data: { rows: { date: [d], cv: [9], cv_p: [100], referrerUrl: ['https://example.com/b'] } } },
          ] } });
        }
        return new Response(null, { status: 404 });
      },
    }),
  });

  assert.equal(snapB.rows[0]?.referrer, 'B오늘');
  assert.equal((await readToday(dbA))?.rows[0]?.referrer, 'A오늘');
  assert.equal((await readToday(dbB))?.rows[0]?.referrer, 'B오늘');
  assert.equal(await count(dbA, 'SELECT COUNT(*) AS n FROM run_log'), 0);
  assert.equal(await count(dbB, 'SELECT COUNT(*) AS n FROM run_log'), 1);
});
