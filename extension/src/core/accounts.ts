// 다중 계정(블로그) 관리. 계정마다 별도 SQLite 파일을 써서 A/B 계정의 데이터가 물리적으로 섞이지 않게 한다.
// 기존 단일 DB 파일(/blogstat.sqlite3)은 처음 수집한 계정(레거시)에 그대로 묶어 마이그레이션 없이 보존한다.

export const DEFAULT_DB_FILE = '/blogstat.sqlite3';
export const ACCOUNTS_STORAGE_KEY = 'blogstat_accounts_v1';

export interface AccountEntry {
  blogId: string;
  file: string;
  lastSeenAt: string;
}

export interface AccountsState {
  activeBlogId: string | null;
  accounts: AccountEntry[];
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * blogId로 안전한 OPFS DB 파일명을 만든다.
 * 영숫자·`_`·`-`만 남긴 앞부분 + FNV-1a(32비트) 2개 해시로 경로 탈출·특수문자·충돌을 막는다.
 */
export function dbFileForBlog(blogId: string): string {
  const safe = blogId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'blog';
  const h1 = fnv1a(blogId, 0x811c9dc5);
  const h2 = fnv1a('v1:' + blogId, 0x050c5d1f);
  return '/blogstat-' + safe + '-' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0') + '.sqlite3';
}

function fnv1a(input: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function isValidDbFile(file: string): boolean {
  return file === DEFAULT_DB_FILE || /^\/blogstat-[A-Za-z0-9_-]{1,64}\.sqlite3$/.test(file);
}

/** 메모리/localStorage 기반 계정 레지스트리. 저장소가 깨져 있으면 빈 상태로 복구한다. */
export class AccountRegistry {
  private state: AccountsState;

  constructor(private readonly storage: StorageLike) {
    this.state = this.load();
  }

  private load(): AccountsState {
    try {
      const raw = this.storage.getItem(ACCOUNTS_STORAGE_KEY);
      if (!raw) return { activeBlogId: null, accounts: [] };
      const parsed = JSON.parse(raw) as Partial<AccountsState> | null;
      const list = Array.isArray(parsed?.accounts)
        ? parsed!.accounts.filter((a): a is AccountEntry =>
          !!a && typeof a.blogId === 'string' && a.blogId.length > 0
          && typeof a.file === 'string' && isValidDbFile(a.file)
          && typeof a.lastSeenAt === 'string')
        : [];
      const seen = new Set<string>();
      const accounts = list.filter((a) => {
        if (seen.has(a.blogId)) return false;
        seen.add(a.blogId);
        return true;
      });
      const active = typeof parsed?.activeBlogId === 'string' && seen.has(parsed.activeBlogId)
        ? parsed.activeBlogId
        : (accounts[0]?.blogId ?? null);
      return { activeBlogId: active, accounts };
    } catch {
      return { activeBlogId: null, accounts: [] };
    }
  }

  private save(): void {
    this.storage.setItem(ACCOUNTS_STORAGE_KEY, JSON.stringify(this.state));
  }

  list(): AccountEntry[] {
    return this.state.accounts.map((a) => ({ ...a }));
  }

  activeBlogId(): string | null {
    return this.state.activeBlogId;
  }

  activeFile(): string {
    const entry = this.state.activeBlogId ? this.find(this.state.activeBlogId) : null;
    return entry?.file ?? DEFAULT_DB_FILE;
  }

  find(blogId: string): AccountEntry | null {
    return this.state.accounts.find((a) => a.blogId === blogId) ?? null;
  }

  fileFor(blogId: string): string | null {
    return this.find(blogId)?.file ?? null;
  }

  /**
   * 기존 단일 DB(/blogstat.sqlite3)에 이미 데이터가 있는 계정을 등록한다.
   * 레지스트리가 비어 있을 때만 호출하며, 기존 A 계정의 DB 파일을 그대로 재사용한다.
   */
  registerLegacy(blogId: string, now = new Date().toISOString()): AccountEntry {
    const existing = this.find(blogId);
    if (existing) return { ...existing };
    const entry: AccountEntry = { blogId, file: DEFAULT_DB_FILE, lastSeenAt: now };
    this.state.accounts.push(entry);
    this.state.activeBlogId = blogId;
    this.save();
    return { ...entry };
  }

  /**
   * 계정의 DB 파일 항목을 확보한다(없으면 새로 배정).
   * 아직 아무 계정도 등록되지 않은 상태라면 기본 DB 파일(/blogstat.sqlite3)을 쓴다.
   */
  ensure(blogId: string, now = new Date().toISOString()): AccountEntry {
    const existing = this.find(blogId);
    if (existing) {
      existing.lastSeenAt = now;
      this.save();
      return { ...existing };
    }
    const defaultInUse = this.state.accounts.some((a) => a.file === DEFAULT_DB_FILE);
    const file = !defaultInUse ? DEFAULT_DB_FILE : dbFileForBlog(blogId);
    const entry: AccountEntry = { blogId, file, lastSeenAt: now };
    this.state.accounts.push(entry);
    if (this.state.activeBlogId === null) this.state.activeBlogId = blogId;
    this.save();
    return { ...entry };
  }

  /** 등록된 계정을 활성 계정으로 바꾼다. */
  setActive(blogId: string, now = new Date().toISOString()): AccountEntry {
    const entry = this.find(blogId);
    if (!entry) throw new Error('등록되지 않은 계정입니다: ' + blogId);
    entry.lastSeenAt = now;
    this.state.activeBlogId = blogId;
    this.save();
    return { ...entry };
  }
}
