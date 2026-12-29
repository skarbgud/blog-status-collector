// 대시보드 페이지의 fetch 가로채기. 화면 스크립트(Java 대시보드에서 가져옴)는 그대로 fetch('/api/dashboard/...')를 부르고,
// 이 스크립트가 그 요청을 오프스크린 문서의 로컬 조회 계층(DashboardQuery)으로 돌려 같은 모양의 JSON을 돌려준다.
// 네트워크로 나가는 요청은 없다. 다른 스크립트보다 먼저 일반 스크립트로 불러온다(모듈 아님).
(() => {
  const original = window.fetch.bind(window);
  const PREFIX = '/api/dashboard/';
  let ready: Promise<void> | null = null;

  function ensureOffscreen(): Promise<void> {
    ready ??= (chrome.runtime.sendMessage({ target: 'background', type: 'ensure-offscreen' }) as Promise<{ ok: boolean; error?: string }>)
      .then((r) => {
        if (!r?.ok) throw new Error(r?.error ?? '오프스크린 문서를 띄우지 못했습니다');
      })
      .catch((e: unknown) => {
        ready = null;
        throw e;
      });
    return ready;
  }

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith(PREFIX)) return original(input, init);
    try {
      await ensureOffscreen();
      const r = (await chrome.runtime.sendMessage({
        target: 'offscreen', type: 'api', name: url.pathname.slice(PREFIX.length), params: Object.fromEntries(url.searchParams),
      })) as { status: number; body: unknown } | undefined;
      if (!r) return json(503, { message: '저장소가 응답하지 않습니다' });
      return json(r.status, r.body);
    } catch (e) {
      return json(500, { message: String(e) });
    }
  };

  // 다중 계정 전환: 저장된 계정이 2개 이상이면 사이드바에 선택기를 보여 주고, 전환 시 페이지를 새로 읽는다.
  async function initAccountSwitcher(): Promise<void> {
    const box = document.getElementById('account-switcher');
    const sel = document.getElementById('account-select') as HTMLSelectElement | null;
    if (!box || !sel) return;
    try {
      await ensureOffscreen();
      const info = (await chrome.runtime.sendMessage({ target: 'offscreen', type: 'list-accounts' })) as
        { activeBlogId: string | null; accounts: { blogId: string }[] } | undefined;
      const accounts = info?.accounts ?? [];
      if (accounts.length < 2) {
        box.hidden = true;
        return;
      }
      sel.replaceChildren(...accounts.map((a) => {
        const opt = document.createElement('option');
        opt.value = a.blogId;
        opt.textContent = a.blogId;
        return opt;
      }));
      if (info?.activeBlogId) sel.value = info.activeBlogId;
      box.hidden = false;
      sel.onchange = async () => {
        const blogId = sel.value;
        if (!blogId) return;
        sel.disabled = true;
        try {
          const r = (await chrome.runtime.sendMessage({ target: 'offscreen', type: 'switch-account', blogId })) as
            { error?: string } | undefined;
          if (r?.error) throw new Error(r.error);
          location.reload();
        } catch (e) {
          sel.disabled = false;
          if (info?.activeBlogId) sel.value = info.activeBlogId;
          alert('계정을 바꾸지 못했습니다: ' + (e instanceof Error ? e.message : String(e)));
        }
      };
    } catch {
      box.hidden = true;
    }
  }

  chrome.runtime.onMessage.addListener((msg: { target?: string; type?: string }) => {
    if (msg?.target === 'dashboard' && msg.type === 'account-changed') {
      location.reload();
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { void initAccountSwitcher(); });
  } else {
    void initAccountSwitcher();
  }
})();
