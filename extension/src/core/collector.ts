// 수집 회차 하나. "로그인돼 있으면 수집한다" 정책의 본체이고, 오프스크린 문서가 트리거마다 부른다.
// 요청을 보내기 전에 로컬에서 판단할 수 있는 것은 모두 먼저 판단한다(요청 0회로 끝나는 경우):
//   04:00 KST 전 / 오늘 이미 끝남 / 하루 상한 소진 / 최근 로그인 실패(6시간 안) / 다른 계정에 묶임(로그인 확인 후)
// 그다음 user-info로 로그인과 블로그 ID를 확인하고, 어제까지 90일 범위에서 빠진 것만 받는다(2026-11-21 30일 → 90일).
//   1) 유입경로·검색어·상세 URL: 받지 않은 날짜(최신순)
//      상세 URL만 없는 날짜(가져온 H2 데이터, URL 수집 전에 받은 날)는 저장된 유입처 목록으로 URL만 보충한다
//   2) 지표 시계열: 처음이면 90일(15일 창 6번), 이후에는 어제를 포함한 창 1번(늦게 확정된 값도 덮어쓴다)
//   3) 나머지 지표: 받지 않은 날짜·시간대·게시글(MetricJob)
// 두 단계로 돈다(2026-11-21): 1단계는 최근 QUICK_DAYS일만(시간대별·게시글별 추이 제외) 받아 대시보드를 먼저 쓸 수 있게 하고,
// 2단계에서 나머지 기간과 시간대·게시글별 추이를 채운다. 2단계는 이미 받은 날짜를 건너뛰므로 1단계분을 다시 받지 않는다.
// 요청은 StatClient가 동시 6개까지 보낸다(날짜·유입처·지표 단위를 동시에 진행).
// "지금 수집"(refetchDays)은 여기에 더해 최근 N일(기본 어제 하루)을 이미 있어도 다시 받아 날짜 단위로 덮어쓴다.
// 행 단위 upsert가 아니라 날짜 단위 교체인 이유: 네이버가 다시 집계해 사라진 유입처·검색어 행이 남지 않게 하려고.
// 다시 받을 때 집계 전 빈 값이 오면 확정된 기존 값은 지우지 않는다(keepOnPending).
import { addDays } from './dates.js';
import { MetricJob, type JobLog, type MetricPlan, type StatGetter } from './metric-job.js';
import { RefererParseError, fetchRefererDay, fetchRefererUrls, type RefererRow } from './referer.js';
import {
  BudgetExceededError, ClientBlockedError, HttpStatusError, SessionExpiredError, USER_INFO_PATH,
  buildQuery, kstDate, kstHour, parseBlogId, type StatClient,
} from './naver.js';
import { POOL_LIMIT, runPool } from './pool.js';
import { COLLECTED, SERIES_WINDOW_DAYS, isSeries, type MetricSpec } from './specs.js';
import { deleteSetting, getSetting, setSetting, type Sql } from './sql.js';
import { SqlMetricStore, SqlRefererStore } from './store.js';

/** 하루 요청 상한. 0 이하면 상한 없음(기본, 2026-11-21 사용자 결정). 동시 6개·401/403 중단·429 공동 감속은 StatClient가 한다. */
export const DEFAULT_DAILY_CAP = 0;
export const hasCap = (cap: number) => Number.isFinite(cap) && cap > 0;
/** 저장 범위(어제부터 거슬러). 늘리면 다음 회차에 빠진 날짜로 보고 한 번 채운다. */
export const RANGE_DAYS = 90;
/** 1단계(먼저 받는) 범위. 이 기간을 다 받으면 대시보드를 쓸 수 있다. */
export const QUICK_DAYS = 7;
/** 네이버가 어제분(순방문자·시간대)을 확정하는 시각. 2026-11-21 02:36엔 0, 03:20대엔 확정돼 있었다. */
export const READY_HOUR_KST = 4;
export const LOGIN_RETRY_MS = 6 * 3600_000;
export const RAW_KEEP_DAYS = 14;
/** "지금 수집"이 다시 받는 기본 일수(어제 하루)와 옵션 페이지에서 고를 수 있는 최대 일수. */
export const REFETCH_DEFAULT_DAYS = 1;
export const REFETCH_MAX_DAYS = 7;

export const S = {
  blogId: 'blog_id',
  dailyCap: 'daily_cap',
  completeDate: 'complete_date',
  /** 마지막으로 끝난 회차 뒤에 남은 할 일 수("KST날짜|개수"). 같은 실패만 남았으면 그날은 다시 돌지 않는다 */
  missingAfter: 'missing_after',
  loginFailedAt: 'login_failed_at',
  otherAccount: 'other_account_seen_at',
} as const;

export type Outcome =
  | 'done'            // 받을 것을 다 받음
  | 'partial'         // 집계 전 값이 있어 다음 확인 때 다시 받음
  | 'up-to-date'      // 오늘 끝났고 새 할 일이 없음(요청 0회)
  | 'waiting'         // 04:00 KST 전(요청 0회)
  | 'cap-reached'     // 하루 상한(요청 0회 또는 도중 멈춤). 내일 이어서
  | 'login-required'  // 로그인 안 됨·만료
  | 'login-backoff'   // 최근 로그인 실패라 잠시 쉼(요청 0회)
  | 'other-account'   // 처음 묶인 블로그와 다른 계정
  | 'error';          // 네트워크 등. 다음 확인 때 다시

export interface RunReport {
  outcome: Outcome;
  message: string;
  requests: number;
  saved: Record<string, number>;
  failures: number;
}

export interface CollectorDeps {
  sql: Sql;
  /** 회차 요청 상한으로 클라이언트를 만든다(하루 상한에서 오늘 쓴 만큼 뺀 값). */
  makeClient(maxRequests: number): StatClient;
  now?: Date;
  log?: JobLog;
  trigger: string;
  /** 사용자가 "지금 수집"을 누름: 오늘 끝남·로그인 실패 대기를 무시한다(시각·상한은 지킨다). */
  manual?: boolean;
  /** 0보다 크면 어제부터 거슬러 이 일수만큼은 이미 받았어도 다시 받아 덮어쓴다(1~REFETCH_MAX_DAYS). */
  refetchDays?: number;
  /** 다른 블로그 계정이 로그인돼 있을 때 호출해 그 계정의 DB로 전환한다. 없으면 기존처럼 수집을 멈춘다. */
  switchAccount?(blogId: string): Promise<Sql>;
}

export async function runCollection(deps: CollectorDeps): Promise<RunReport> {
  const now = deps.now ?? new Date();
  const log: JobLog = deps.log ?? (() => {});
  const today = kstDate(0, now);
  const iso = now.toISOString();
  const report: RunReport = { outcome: 'done', message: '', requests: 0, saved: {}, failures: 0 };
  const finish = (outcome: Outcome, message: string) => {
    report.outcome = outcome;
    report.message = message;
    log('info', '[' + outcome + '] ' + message);
    return report;
  };

  let sql = deps.sql;

  // ---- 요청 없이 판단 ----
  if (kstHour(now) < READY_HOUR_KST) {
    return finish('waiting', '네이버가 어제 통계를 확정하는 04:00 이후에 받습니다.');
  }
  // 오늘 끝났어도 새 할 일(새 수집 기능, 보충할 날짜)이 생겼으면 다시 돈다. 로컬 계산만 하므로 요청 0회다.
  // 지난 회차 뒤 남은 개수와 같으면 같은 실패만 남은 것이라 그날은 쉰다(API 변경 시 30분마다 재요청 폭주 방지).
  if (!deps.manual && (await getSetting(sql, S.completeDate)) === today) {
    const missing = await missingWork(sql, today);
    if (missing === 0) return finish('up-to-date', '오늘 받을 것은 모두 받았습니다.');
    if ((await getSetting(sql, S.missingAfter)) === today + '|' + missing) {
      return finish('up-to-date', '오늘 받을 것은 받았습니다. 실패한 ' + missing + '건은 내일 다시 받습니다.');
    }
  }
  const failedAt = await getSetting(sql, S.loginFailedAt);
  if (!deps.manual && failedAt && now.getTime() - Date.parse(failedAt) < LOGIN_RETRY_MS) {
    return finish('login-backoff', '최근 로그인 확인에 실패해 잠시 쉽니다. 네이버에 로그인한 뒤 "지금 수집"을 누르세요.');
  }
  let cap = Number((await getSetting(sql, S.dailyCap)) ?? DEFAULT_DAILY_CAP);
  const usedToday = Number((await sql.query('SELECT COALESCE(SUM(requests), 0) AS n FROM run_log WHERE kst_date = ?', [today]))[0]?.n ?? 0);
  const remaining = hasCap(cap) ? cap - usedToday : Number.POSITIVE_INFINITY;
  if (remaining <= 0) {
    return finish('cap-reached', '오늘 요청 상한(' + cap + '회)을 다 썼습니다. 내일 이어서 받습니다.');
  }

  // ---- 요청하는 회차 (계정 전환 전에 run_log를 쓰지 않는다: 전환 시 이전 계정 DB에 기록이 남지 않도록) ----
  const client = deps.makeClient(remaining);
  let runId: number | null = null;
  try {
    // 로그인과 블로그 ID. baUserKey는 읽지 않고, 응답 원문도 저장하지 않는다.
    const info = await client.request(USER_INFO_PATH, {}, '로그인 확인');
    const blogId = info.status === 200 ? parseBlogId(info.body) : null;
    if (!blogId) {
      if (info.status !== 200) throw new HttpStatusError(info.status, '로그인 확인');
      throw new SessionExpiredError('로그인 정보 없음');
    }
    const bound = await getSetting(sql, S.blogId);
    let switched = false;
    if (bound !== null && bound !== blogId) {
      if (!deps.switchAccount) {
        await setSetting(sql, S.otherAccount, new Date().toISOString());
        runId = Number((await sql.query(
          'INSERT INTO run_log (kst_date, trigger, started_at) VALUES (?, ?, ?) RETURNING id', [today, deps.trigger, iso]))[0]?.id);
        finish('other-account', '처음 수집한 블로그와 다른 계정으로 로그인돼 있어 받지 않습니다.');
        return report;
      }
      sql = await deps.switchAccount(blogId);
      switched = true;
      log('info', '[블로그] 로그인된 계정으로 대시보드 저장소를 전환했습니다.');
    }
    await deleteSetting(sql, S.loginFailedAt);
    await deleteSetting(sql, S.otherAccount);
    if ((await getSetting(sql, S.blogId)) === null) {
      await setSetting(sql, S.blogId, blogId);
      log('info', '[블로그] 이 계정의 저장소를 지금 로그인한 블로그에 묶었습니다.');
    }
    // 다른 계정 DB로 전환했으면 그 DB의 하루 요청 상한도 다시 확인한다.
    if (switched) {
      cap = Number((await getSetting(sql, S.dailyCap)) ?? DEFAULT_DAILY_CAP);
      const switchedUsed = Number((await sql.query('SELECT COALESCE(SUM(requests), 0) AS n FROM run_log WHERE kst_date = ?', [today]))[0]?.n ?? 0);
      if (hasCap(cap) && cap - switchedUsed <= 0) {
        runId = Number((await sql.query(
          'INSERT INTO run_log (kst_date, trigger, started_at) VALUES (?, ?, ?) RETURNING id', [today, deps.trigger, iso]))[0]?.id);
        finish('cap-reached', '오늘 요청 상한(' + cap + '회)을 다 썼습니다. 내일 이어서 받습니다.');
        return report;
      }
    }
    runId = Number((await sql.query(
      'INSERT INTO run_log (kst_date, trigger, started_at) VALUES (?, ?, ?) RETURNING id', [today, deps.trigger, iso]))[0]?.id);
    await collect(sql, deps, client, today, log, report, finish);
  } catch (e) {
    if (e instanceof SessionExpiredError) {
      await setSetting(sql, S.loginFailedAt, iso);
      finish('login-required', '네이버 로그인이 필요합니다. 로그인하면 다음 확인 때(30분 안) 이어서 받습니다.');
    } else if (e instanceof BudgetExceededError) {
      finish('cap-reached', '오늘 요청 상한(' + cap + '회)에 닿아 멈췄습니다. 내일 이어서 받습니다.');
    } else if (e instanceof ClientBlockedError) {
      finish('error', '네트워크 문제로 멈췄습니다. 다음 확인 때 다시 시도합니다. (' + e.message + ')');
    } else {
      finish('error', '수집 중 오류: ' + (e instanceof Error ? e.message : String(e)));
    }
  } finally {
    report.requests = client.requestsUsed;
    if (runId === null) {
      runId = Number((await sql.query(
        'INSERT INTO run_log (kst_date, trigger, started_at) VALUES (?, ?, ?) RETURNING id', [today, deps.trigger, iso]))[0]?.id);
    }
    await sql.query('UPDATE run_log SET finished_at = ?, requests = ?, outcome = ?, message = ? WHERE id = ?',
      [new Date().toISOString(), report.requests, report.outcome, report.message, runId]);
    await sql.query('DELETE FROM raw_response WHERE fetched_at < ?', [addDays(today, -RAW_KEEP_DAYS)]);
  }
  return report;
}

async function collect(sql: Sql, deps: CollectorDeps, client: StatClient, today: string, log: JobLog, report: RunReport,
  finish: (o: Outcome, m: string) => RunReport): Promise<void> {
  const http = recording(client, sql);
  const store = new SqlMetricStore(sql);
  const repaired = await store.repairMarkers();
  if (repaired > 0) log('info', '[정리] 시계열 지표에 잘못 남은 조회 불가 표시 ' + repaired + '행을 지웠습니다.');
  const firstTime = await isFirstTime(sql);
  const refetchDays = deps.refetchDays ?? 0;
  // 1단계: 최근 QUICK_DAYS일(다시 받기 포함). 2단계: 나머지 기간과 시간대·게시글별 추이.
  const quick = await planRound(sql, today, refetchDays, { recentDays: QUICK_DAYS, firstTime });
  let pending = await runRound(sql, http, quick, log, report);
  log('info', '[1단계] 최근 ' + QUICK_DAYS + '일을 받았습니다. 대시보드를 새로고침하면 볼 수 있습니다. 나머지 기간을 이어서 받습니다.');
  const rest = await planRound(sql, today, 0, { firstTime, rest: true });
  pending += await runRound(sql, http, rest, log, report);
  // 3단계: 시계열·시간대·게시글별 추이에서 비어 있는 날짜 구간을 채운다(범위를 30→90일로 늘린 뒤 남은 과거 등).
  // 2단계가 받은 것을 보고 계획해야 중복이 없어서 2단계가 끝난 뒤에 계획한다.
  const back = await backfillPlans(sql, today);
  if (back.length > 0) {
    log('info', '[보충] 시계열·추이 지표의 빈 날짜 구간 ' + back.length + '개를 채웁니다.');
    pending += await runRound(sql, http, { ...rest, refererDates: [], urlDates: [], plans: back }, log, report);
  }
  const { to } = rest;
  const round = { refetchFrom: quick.refetchFrom };

  const failures = report.failures > 0 ? ' 실패 ' + report.failures + '건은 내일 다시 받습니다.' : '';
  if (pending > 0) {
    finish('partial', '네이버가 아직 집계하지 않은 값 ' + pending + '건은 다음 확인 때 다시 받습니다.' + failures);
    return;
  }
  await setSetting(sql, S.completeDate, today);
  await setSetting(sql, S.missingAfter, today + '|' + (await missingWork(sql, today)));
  const redone = round.refetchFrom === null ? ''
    : ' ' + (round.refetchFrom === to ? '어제' : round.refetchFrom + ' ~ ' + to) + '는 다시 받아 덮어썼습니다.';
  finish('done', '어제(' + to + ')까지 받았습니다.' + redone + failures);
}

/** 계획 하나를 실행한다: 유입경로·검색어·상세 URL(날짜 동시) → 지표(단계 안 동시). 집계 전으로 미룬 수를 돌려준다. */
async function runRound(sql: Sql, http: StatGetter, round: Round, log: JobLog, report: RunReport): Promise<number> {
  // 1) 유입경로·검색어(다시 받는 날짜는 있어도 받아 날짜 단위로 교체)
  const referers = new SqlRefererStore(sql);
  await runPool(round.refererDates, POOL_LIMIT, async (d) => {
    try {
      const day = await fetchRefererDay(http, d, 100, log, true);
      if (await referers.save(day)) {
        report.saved.REFERER = (report.saved.REFERER ?? 0) + day.rows.length;
        if (day.urls) report.saved.REFERER_URL = (report.saved.REFERER_URL ?? 0) + day.urls.length;
        else report.failures++;
      }
    } catch (e) {
      if (!(e instanceof HttpStatusError) && !(e instanceof RefererParseError)) throw e;
      report.failures++;
      log('warn', '[경고] ' + d + ' 유입경로 수집 실패, 건너뜁니다: ' + e.message);
    }
  });

  // 1-2) 상세 URL 보충: 유입 합계는 다시 받지 않고 저장된 유입처 목록을 쓴다. 유입경로·검색어 행은 건드리지 않는다.
  await runPool(round.urlDates, POOL_LIMIT, async (d) => {
    const urls = await fetchRefererUrls(http, d, await storedReferers(sql, d), 100, log);
    if (!urls) { report.failures++; return; }
    await referers.saveUrls(d, urls);
    report.saved.REFERER_URL = (report.saved.REFERER_URL ?? 0) + urls.length;
  });

  // 2)·3) 지표. 계획끼리는 순서가 있어(다시 받기 → 빠진 것 채우기) 차례로 돈다.
  const job = new MetricJob(new SqlMetricStore(sql), log, POOL_LIMIT);
  let pending = 0;
  for (const plan of round.plans) {
    const r = await job.execute(http, plan);
    for (const [k, v] of Object.entries(r.saved)) report.saved[k] = (report.saved[k] ?? 0) + v;
    report.failures += r.failures;
    pending += r.pending;
    if (r.budgetStopped) throw new BudgetExceededError('상한');
  }
  return pending;
}

/**
 * 시계열(일 단위)·시간대별 추이·게시글별 추이에서 기간 안의 빈 날짜 구간마다 계획 하나.
 * 이 지표들은 "처음이면 전체, 이후엔 최신 창만"이라 범위를 늘리면 과거가 비어 있게 된다(2026-11-21 30→90일에서 발견:
 * 대시보드 조회수 카드가 90일 기간에 30일치만 합산). 구간의 끝을 to로 두면 MetricJob이 그 구간만 15일 창으로 받는다.
 * 주간 시계열은 한 번에 15주가 와서 빼고, 게시글은 그 구간 순위에 나온 글만, 이미 그 구간 끝에 행이 있는 글은 건너뛴다.
 */
export async function backfillPlans(sql: Sql, today: string): Promise<MetricPlan[]> {
  const to = addDays(today, -1);
  const from = addDays(to, -(RANGE_DAYS - 1));
  const store = new SqlMetricStore(sql);
  const daily = (s: MetricSpec) => isSeries(s) && s.timeDim === 'DATE';
  const groups: MetricSpec[][] = [
    ...COLLECTED.filter((s) => daily(s) && !s.perPost && !s.perHour).map((s) => [s]),
    COLLECTED.filter((s) => s.perHour),
    COLLECTED.filter((s) => s.perPost),
  ];
  const plans: MetricPlan[] = [];
  for (const specs of groups) {
    if (specs.length === 0) continue;
    const key = specs.find(isSeries) ?? specs[0]!;
    const have = await store.datesWith(key.id, from, to);
    if (have.size === 0) continue; // 한 번도 받지 않은 지표는 처음 수집(1·2단계)이 전체를 받는다
    for (const [gapFrom, gapTo] of gaps(from, to, have)) plans.push({ specs, from: gapFrom, to: gapTo, force: false, today });
  }
  return plans;
}

/** from~to 중 have에 없는 날짜의 연속 구간들(최신 구간부터). */
export function gaps(from: string, to: string, have: Set<string>): [string, string][] {
  const out: [string, string][] = [];
  let end: string | null = null;
  for (let d = to; d >= from; d = addDays(d, -1)) {
    if (!have.has(d)) {
      end ??= d;
      if (addDays(d, -1) < from || have.has(addDays(d, -1))) {
        out.push([d, end]);
        end = null;
      }
    }
  }
  return out;
}

/** 시계열을 한 번도 받지 않았는지(처음이면 시계열을 전체 기간으로 받는다). */
async function isFirstTime(sql: Sql): Promise<boolean> {
  return (await sql.query("SELECT 1 FROM metric_row WHERE metric = 'VIEWS' LIMIT 1")).length === 0;
}

export interface RoundOptions {
  /** 있으면 어제부터 이 일수만 계획한다(1단계). 시간대·게시글별 추이는 "빠진 것 채우기"에서 뺀다 */
  recentDays?: number;
  /** 시계열을 처음 받는지. 두 단계가 같은 판단을 쓰도록 수집 시작 때 한 번 정해 넘긴다 */
  firstTime?: boolean;
  /** 2단계: 시계열은 처음일 때만, 1단계가 받은 최신 창 이전부터 받는다 */
  rest?: boolean;
}

export interface Round {
  from: string;
  to: string;
  /** 다시 받아 덮어쓰는 첫 날짜(없으면 null). to까지 */
  refetchFrom: string | null;
  /** 받을 유입경로 날짜(최신순): 빠진 날짜 + 다시 받는 날짜 */
  refererDates: string[];
  /** 유입경로는 있는데 상세 URL이 없는 날짜(최신순). refererDates와 겹치지 않는다 */
  urlDates: string[];
  plans: MetricPlan[];
}

/** 이번 회차에 받을 것. 수집과 예상 요청 수 계산이 같은 계획을 쓴다. */
export async function planRound(sql: Sql, today: string, refetchDays: number, opts: RoundOptions = {}): Promise<Round> {
  const to = addDays(today, -1);
  const full = addDays(to, -(RANGE_DAYS - 1));
  const from = opts.recentDays !== undefined ? addDays(to, -(Math.max(1, opts.recentDays) - 1)) : full;
  const days = Math.min(Math.max(Math.floor(refetchDays) || 0, 0), REFETCH_MAX_DAYS);
  const refetchFrom = days > 0 ? addDays(to, -(days - 1)) : null;

  const have = await new SqlRefererStore(sql).datesWith(from, to);
  const refererDates: string[] = [];
  for (let d = to; d >= from; d = addDays(d, -1)) {
    if (have.has(d) && !(refetchFrom !== null && d >= refetchFrom)) continue;
    refererDates.push(d);
  }
  const haveUrls = await new SqlRefererStore(sql).urlDatesWith(from, to);
  const urlDates: string[] = [];
  for (let d = to; d >= from; d = addDays(d, -1)) {
    if (have.has(d) && !haveUrls.has(d) && !refererDates.includes(d)) urlDates.push(d);
  }

  const plainSeries = (s: MetricSpec) => isSeries(s) && !s.perPost && !s.perHour;
  const others = COLLECTED.filter((s) => !plainSeries(s));
  const firstTime = opts.firstTime ?? (await isFirstTime(sql));
  const plans: MetricPlan[] = [];
  if (!opts.rest) {
    // 시계열은 매번 어제를 포함한 15일 창을 받아 덮어쓴다(다시 받는 범위도 그 창 안에 있다).
    plans.push({ specs: COLLECTED.filter(plainSeries), from: firstTime ? from : (refetchFrom ?? to), to, force: false, today });
  } else if (firstTime) {
    // 2단계: 1단계가 받은 최신 창(어제까지 15일) 이전만 받는다.
    const before = addDays(to, -SERIES_WINDOW_DAYS);
    if (before >= from) plans.push({ specs: COLLECTED.filter(plainSeries), from, to: before, force: false, today });
  }
  // 다시 받기를 먼저 해서, 뒤의 "빠진 것 채우기"가 같은 날짜를 또 받지 않게 한다.
  if (refetchFrom !== null) {
    plans.push({ specs: others, from: refetchFrom, to, force: true, today, keepOnPending: true, knownPostsLatestOnly: true });
  }
  const fill = opts.recentDays !== undefined ? others.filter((s) => !s.perPost && !s.perHour) : others;
  plans.push({ specs: fill, from, to, force: false, today, knownPostsLatestOnly: true });
  return { from, to, refetchFrom, refererDates, urlDates, plans };
}

/**
 * 아직 받지 않은 것의 개수(요청 없이 로컬에서 계산): 빠진 유입경로 날짜 + 상세 URL만 빠진 날짜 + 빠진 지표 단위.
 * 매번 다시 받는 시계열 창(plans[0])은 "빠진 것"이 아니라 세지 않는다.
 */
export async function missingWork(sql: Sql, today: string): Promise<number> {
  const round = await planRound(sql, today, 0);
  const job = new MetricJob(new SqlMetricStore(sql));
  let n = round.refererDates.length + round.urlDates.length;
  for (const plan of round.plans.slice(1)) n += await job.estimateRequests(plan);
  for (const plan of await backfillPlans(sql, today)) n += await job.estimateRequests(plan);
  return n;
}

/**
 * 이번 회차의 예상 요청 수(user-info 포함, 재시도 제외). 게시글별은 지금 저장된 순위 기준이라 어림값이다.
 * 다시 받는 날짜가 아직 비어 있으면 "채우기" 계획에도 한 번 더 세어 실제보다 조금 많게 나올 수 있다.
 */
export async function estimateRound(sql: Sql, today: string, refetchDays: number): Promise<number> {
  const round = await planRound(sql, today, refetchDays);
  const job = new MetricJob(new SqlMetricStore(sql));
  let n = 1;
  for (const d of round.refererDates) n += 1 + (await detailCount(sql, d, true)) + (await detailCount(sql, d, false));
  for (const d of round.urlDates) n += await detailCount(sql, d, false);
  for (const plan of round.plans) n += await job.estimateRequests(plan);
  for (const plan of await backfillPlans(sql, today)) n += await job.estimateRequests(plan);
  return n;
}

/**
 * 그 날짜의 상세 요청 수: 검색 유입처 수(검색어) 또는 방문이 있는 검색 아닌 유입처 수(상세 URL).
 * 아직 없는 날짜는 가장 최근 날짜의 수로 어림한다.
 */
async function detailCount(sql: Sql, date: string, search: boolean): Promise<number> {
  const q = 'SELECT COUNT(*) AS n FROM referrer_daily WHERE search_engine = ' + (search ? 1 : 0) + ' AND visits > 0 AND stat_date = ';
  const own = Number((await sql.query(q + '?', [date]))[0]?.n ?? 0);
  if (own > 0) return own;
  return Number((await sql.query(q + '(SELECT MAX(stat_date) FROM referrer_daily)'))[0]?.n ?? 0);
}

/** 저장된 그 날의 유입처 목록(상세 URL 보충용). */
async function storedReferers(sql: Sql, date: string): Promise<RefererRow[]> {
  const rows = await sql.query(
    'SELECT referrer_name, search_engine, visits, ratio FROM referrer_daily WHERE stat_date = ? ORDER BY visits DESC', [date]);
  return rows.map((r) => ({
    date, referrer: String(r.referrer_name), searchEngine: Number(r.search_engine) === 1,
    visits: Number(r.visits), ratio: Number(r.ratio),
  }));
}

/** 받은 응답 원문을 남기는 StatGetter(파서를 고친 뒤 다시 읽기용, 14일 보관). */
function recording(client: StatClient, sql: Sql): StatGetter {
  return {
    async get(path, params, label) {
      const body = await client.get(path, params, label);
      await sql.query('INSERT INTO raw_response (fetched_at, path, query, body) VALUES (?, ?, ?, ?)',
        [new Date().toISOString(), path, buildQuery(params), body]);
      return body;
    },
  };
}
