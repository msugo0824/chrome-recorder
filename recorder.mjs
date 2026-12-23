// 複数タブの操作を timeline.jsonl に記録する（v3: セキュリティ・実測レビュー反映版）。
// 使い方:
//   node recorder.mjs <接続先> <出力ファイル> --allow=host1,host2
//   node recorder.mjs <接続先> <出力ファイル> --all
//
// 例:
//   node recorder.mjs remote-debugging://chrome timeline.jsonl --allow=system-a.example.com,system-b.example.com
//   node recorder.mjs http://127.0.0.1:9222 timeline.jsonl --all
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

// === 引数検証（fail-closed: --allow=... または --all の明示を必須にする） ===
const rawArgs = process.argv.slice(2);
const posArgs = [];
let allowHosts = null;
let allowAll = false;

for (const arg of rawArgs) {
  if (arg === '--all') {
    allowAll = true;
  } else if (arg.startsWith('--allow=')) {
    const val = arg.slice('--allow='.length).trim();
    if (!val) {
      console.error('エラー: --allow= には1つ以上のホスト名を指定してください（例: --allow=example.com,app.local）');
      process.exit(1);
    }
    allowHosts = val.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (allowHosts.length === 0) {
      console.error('エラー: --allow= に有効なホスト名がありません');
      process.exit(1);
    }
    for (const h of allowHosts) {
      if (/[/:]/.test(h) || /\s/.test(h)) {
        console.error(`エラー: --allow= にはホスト名のみを指定してください（スキーム・ポート・パス不可）: ${h}`);
        process.exit(1);
      }
    }
  } else if (arg.startsWith('--')) {
    console.error(`エラー: 未知または不正なオプションです: ${arg}`);
    console.error('使用可能なオプション: --allow=host1,host2 または --all');
    process.exit(1);
  } else {
    posArgs.push(arg);
  }
}

if (!allowAll && !allowHosts) {
  console.error('エラー: 記録対象を明示してください。');
  console.error('  ドメイン限定（推奨）: node recorder.mjs <接続先> <出力ファイル> --allow=host1,host2');
  console.error('  全タブ記録:           node recorder.mjs <接続先> <出力ファイル> --all');
  process.exit(1);
}
if (allowAll && allowHosts) {
  console.error('エラー: --all と --allow= は同時に指定できません。');
  process.exit(1);
}

const endpoint = posArgs[0] ?? 'remote-debugging://chrome';
const outFile = posArgs[1] ?? 'timeline.jsonl';
const outDir = path.dirname(outFile);
if (outDir && outDir !== '.') fs.mkdirSync(outDir, { recursive: true });
const effectiveAllowHosts = allowAll ? [] : allowHosts;

const isAllowedUrl = (u) => {
  if (allowAll) return true;
  try {
    const host = new URL(u).hostname.toLowerCase();
    return effectiveAllowHosts.some((h) => host === h || host.endsWith('.' + h));
  } catch {
    return false;
  }
};

// ページ内で動くフック。全タブ・全フレームに入れる。
// 引数 allowList: [] なら全許可、配列なら対象ホストのみ記録
function hook(allowList) {
  const HOOK_VERSION = 3;
  if (window.__recHook === HOOK_VERSION) return;
  window.__recHook = HOOK_VERSION;

  const isTop = window === window.top;
  // 許可外ホストではトップレベルで早期終了（iframe は親判定を Node 側でも実施）
  if (isTop && Array.isArray(allowList) && allowList.length > 0) {
    const host = (location.hostname || '').toLowerCase();
    const ok = allowList.some((h) => host === h || host.endsWith('.' + h));
    if (!ok) return;
  }

  const cut = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const normClip = (s) => String(s ?? '').replace(/\r\n?/g, '\n').trim();
  const hash = (s) => {
    const t = normClip(s);
    let h = 5381;
    for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) >>> 0;
    return h.toString(16).padStart(8, '0');
  };
  const safeUrl = () => {
    try {
      if (location.origin === 'null') return location.href.split(/[?#]/)[0];
      const base = location.origin + location.pathname;
      const hashRoute = location.hash?.startsWith('#/') ? location.hash.split('?')[0] : '';
      return base + hashRoute;
    } catch {
      return '';
    }
  };
  const targetOf = (e) => e.composedPath?.()[0] ?? e.target;
  const deepActiveElement = () => {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el;
  };

  // 一度でも password だった要素・機密欄からコピーされた値のハッシュを記憶
  const wasSensitive = new WeakSet();
  const secretHashes = new Set();

  const SENSITIVE_ATTR_RE =
    /(^|[-_.\s])(pass(word|phrase|code)?|pwd|token|secret|otp|pin|mfa|totp|cvv|cvc|ccv|card[-_]?num(ber)?|credit[-_]?card|security[-_]?code|verification[-_]?code|auth[-_]?code)($|[-_.\s\d])/i;
  const SENSITIVE_LABEL_RE =
    /パスワード|暗証番号|認証コード|確認コード|ワンタイム|セキュリティコード|カード番号|秘密の質問|秘密鍵|パスコード/i;

  const labelOf = (el) => {
    if (!el || el.nodeType !== 1) return '';
    const labelledBy = el.getAttribute?.('aria-labelledby');
    const labelledText = labelledBy
      ? labelledBy.split(/\s+/).map((id) => el.getRootNode?.()?.getElementById?.(id)?.innerText ?? document.getElementById(id)?.innerText ?? '').join(' ')
      : '';
    return (
      el.getAttribute?.('aria-label') ||
      cut(labelledText, 40) ||
      cut((el.labels?.[0] ? Array.from(el.labels[0].childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ') || el.labels[0].innerText : ''), 40) ||
      el.getAttribute?.('placeholder') ||
      el.getAttribute?.('title') ||
      el.getAttribute?.('alt') ||
      cut(el.closest?.('tr')?.querySelector('th')?.innerText, 40) ||
      ''
    );
  };

  const sensitive = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (wasSensitive.has(el)) return true;
    const type = (el.getAttribute?.('type') || el.type || '').toLowerCase();
    const ac = el.getAttribute?.('autocomplete') || '';
    const idAttr = el.getAttribute?.('id') || '';
    const nameAttr = el.getAttribute?.('name') || '';
    const lbl = labelOf(el);
    const hit =
      type === 'password' ||
      /one-time-code|cc-|password/i.test(ac) ||
      SENSITIVE_ATTR_RE.test(idAttr) ||
      SENSITIVE_ATTR_RE.test(nameAttr) ||
      SENSITIVE_LABEL_RE.test(lbl);
    if (hit) wasSensitive.add(el);
    return hit;
  };

  // 直近のセクション見出しを優先取得（無関係なページ先頭 h1 固定を避ける）
  const contextOf = (el) => {
    if (!el || el.nodeType !== 1) return '';
    const section = el.closest?.('section,article,form,dialog,[role="dialog"],fieldset,main');
    const secHeading = section?.querySelector?.('h1,h2,h3,legend');
    if (secHeading && cut(secHeading.innerText, 40)) return cut(secHeading.innerText, 40);
    const root = el.getRootNode?.();
    const topHeading = (root?.querySelector?.('h1,h2') ?? document.querySelector('h1,h2'));
    return cut(topHeading?.innerText, 40) || '';
  };

  const safeSelector = (el) => {
    const idAttr = el.getAttribute?.('id');
    if (idAttr) {
      const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(idAttr) : idAttr;
      return `#${esc}`;
    }
    const nameAttr = el.getAttribute?.('name');
    if (nameAttr) {
      const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(nameAttr) : nameAttr.replace(/"/g, '\\"');
      return `[name="${esc}"]`;
    }
    return undefined;
  };

  const CLICK_INTERACTIVE = 'button,a,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"],[role="checkbox"],[role="radio"],summary,label';
  const ICON_LIKE = 'svg,path,circle,rect,line,polyline,polygon,use,g,i,img,picture';
  const resolveClickTarget = (raw) => {
    let el = raw?.nodeType === 1 ? raw : raw?.parentElement;
    if (!el) return null;
    if (el.matches?.('input,textarea,select') || el.isContentEditable) return el;
    const interactive = el.closest?.(CLICK_INTERACTIVE);
    if (interactive) {
      const isIcon = el.matches?.(ICON_LIKE);
      const hasOwnIdentity = !!el.getAttribute?.('id') || !!el.getAttribute?.('aria-label') || !!cut(el.innerText, 1);
      if (isIcon || !hasOwnIdentity || interactive.matches?.('button,a,[role="button"],[role="tab"]')) {
        return interactive;
      }
    }
    return el;
  };

  const desc = (el) => {
    if (!el || el.nodeType !== 1) el = el?.parentElement;
    if (!el) return null;
    const editable = el.matches?.('input,textarea,select') || el.isContentEditable;
    const hideText = editable || sensitive(el);
    const tr = el.closest?.('tr');
    const rowIdx = tr && tr.rowIndex >= 0 ? tr.rowIndex + 1 : undefined;
    return {
      tag: el.tagName.toLowerCase(),
      type: el.tagName === 'INPUT' ? ((el.getAttribute('type') || 'text').toLowerCase()) : undefined,
      role: el.getAttribute?.('role') || undefined,
      name: labelOf(el) || undefined,
      text: hideText ? undefined : cut(el.innerText, 80) || undefined,
      selector: safeSelector(el),
      context: contextOf(el) || undefined,
      row: rowIdx,
    };
  };

  const send = (type, extra = {}) => {
    try {
      window.__rec({ type, url: safeUrl(), title: document.title, ...extra });
    } catch {}
  };

  const dirty = new WeakSet();
  const attachedEls = new WeakSet();
  const lastCommitted = new WeakMap();

  const commitElement = (el) => {
    if (!el || el.nodeType !== 1) return;
    const isCheckable = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
    const isSelect = el.tagName === 'SELECT';
    const isCE = !!el.isContentEditable;
    if (!el.matches?.('input,textarea,select') && !isCE) return;

    const rawVal = isCE ? String(el.innerText ?? '') : String(el.value ?? '');
    const masked = sensitive(el) || (rawVal.length > 0 && secretHashes.has(hash(rawVal)));
    const sig = isCheckable ? `chk:${el.checked}:${rawVal}` : `val:${rawVal}`;
    const prev = lastCommitted.get(el);
    const now = Date.now();
    if (prev && prev.sig === sig && now - prev.at < 300) return;
    lastCommitted.set(el, { sig, at: now });
    dirty.delete(el);

    const truncated = !masked && rawVal.length > 200;
    const payload = {
      target: desc(el),
      value: masked ? null : rawVal.slice(0, 200),
      masked,
      ...(masked ? {} : { len: rawVal.length }),
    };
    if (truncated) payload.truncated = true;
    if (isCheckable) payload.checked = !!el.checked;
    if (isSelect && !masked) {
      const selText = Array.from(el.selectedOptions ?? []).map((o) => cut(o.text, 40)).filter(Boolean).join(', ');
      if (selText) payload.selected_text = selText;
    }
    send('input_commit', payload);
  };

  // Shadow DOM 内の同一 shadow root 移動でも focusout / change を確実に取るため要素直接リスナを付与
  const ensureElementListeners = (el) => {
    if (!el || el.nodeType !== 1 || attachedEls.has(el)) return;
    attachedEls.add(el);
    const flush = () => {
      if (dirty.has(el)) commitElement(el);
    };
    el.addEventListener('focusout', flush, { passive: true });
    el.addEventListener('change', () => commitElement(el), { passive: true });
  };

  document.addEventListener('click', (e) => {
    const el = resolveClickTarget(targetOf(e));
    const extra = { target: desc(el), detail: e.detail };
    if (e.detail === 0) extra.implicit = true;
    if (!e.isTrusted) extra.untrusted = true;
    send('click', extra);
  }, true);

  document.addEventListener('change', (e) => {
    const el = targetOf(e);
    commitElement(el);
  }, true);

  document.addEventListener('input', (e) => {
    const el = targetOf(e);
    if (!el || el.nodeType !== 1) return;
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      commitElement(el);
    } else {
      const host = el.isContentEditable ? (el.closest?.('[contenteditable="true"],[contenteditable=""]') ?? el) : el;
      dirty.add(host);
      ensureElementListeners(host);
    }
  }, true);

  document.addEventListener('focusout', (e) => {
    const el = targetOf(e);
    const host = el?.isContentEditable ? (el.closest?.('[contenteditable="true"],[contenteditable=""]') ?? el) : el;
    if (host && dirty.has(host)) commitElement(host);
  }, true);

  // Enter で JS 遷移する前に未確定の入力値を確定し、key_enter を記録する
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    const el = targetOf(e);
    if (!el || el.nodeType !== 1) return;
    if (!el.matches?.('input,textarea,select') && !el.isContentEditable) return;
    if (el.tagName === 'TEXTAREA' && !e.ctrlKey && !e.metaKey) return;
    const host = el.isContentEditable ? (el.closest?.('[contenteditable="true"],[contenteditable=""]') ?? el) : el;
    if (dirty.has(host)) commitElement(host);
    send('key_enter', { target: desc(host) });
  }, true);

  // ページ離脱時に未確定の入力値があれば flush
  window.addEventListener('pagehide', () => {
    const active = deepActiveElement();
    if (active && dirty.has(active)) commitElement(active);
  });

  document.addEventListener('submit', (e) => send('submit', { target: desc(targetOf(e)) }), true);

  const handleCopyOrCut = (evType) => (e) => {
    const pathTarget = targetOf(e);
    const active = deepActiveElement();
    const fieldEl =
      (active?.matches?.('input,textarea') ? active : null) ??
      (pathTarget?.matches?.('input,textarea') ? pathTarget : null);

    const hasRange = !!fieldEl && typeof fieldEl.selectionStart === 'number';
    const sel = document.getSelection();
    const s = hasRange
      ? fieldEl.value.substring(fieldEl.selectionStart, fieldEl.selectionEnd)
      : String(sel ?? '') || (fieldEl ? String(fieldEl.value ?? '') : '');

    if (fieldEl && sensitive(fieldEl)) {
      const sh = s ? hash(s) : undefined;
      if (sh) secretHashes.add(sh);
      return send(evType, { target: desc(fieldEl), masked: true, ...(sh ? { _sh: sh } : {}) });
    }

    const copyTarget = fieldEl ?? (sel?.anchorNode || pathTarget);
    const copyTargetEl = copyTarget?.nodeType === 1 ? copyTarget : copyTarget?.parentElement;
    if (sensitive(copyTargetEl) || (s && secretHashes.has(hash(s)))) {
      const sh = s ? hash(s) : undefined;
      if (sh) secretHashes.add(sh);
      return send(evType, { target: desc(copyTargetEl), masked: true, ...(sh ? { _sh: sh } : {}) });
    }
    const normalized = normClip(s);
    send(evType, { target: desc(copyTargetEl), clip: { id: hash(s), preview: cut(normalized, 40), len: normalized.length } });
  };

  document.addEventListener('copy', handleCopyOrCut('copy'), true);
  document.addEventListener('cut', handleCopyOrCut('cut'), true);

  document.addEventListener('paste', (e) => {
    const raw = targetOf(e);
    const el = raw?.nodeType === 1 ? raw : raw?.parentElement;
    const host = el?.closest?.('input,textarea,[contenteditable]') ?? el;
    const s = e.clipboardData?.getData('text/plain') ?? '';
    if (sensitive(host) || sensitive(el) || (s && secretHashes.has(hash(s)))) {
      if (s) secretHashes.add(hash(s));
      return send('paste', { target: desc(host), masked: true });
    }
    const normalized = normClip(s);
    send('paste', { target: desc(host), clip: { id: hash(s), preview: cut(normalized, 40), len: normalized.length } });
  }, true);

  if (isTop) {
    let lastActivatedAt = 0;
    const activated = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastActivatedAt < 200) return;
      lastActivatedAt = now;
      send('tab_activated');
    };
    document.addEventListener('visibilitychange', activated);
    window.addEventListener('focus', activated);

    let lastTitle = '';
    const watchTitle = () => {
      lastTitle = document.title;
      const target = document.head ?? document.documentElement;
      if (!target) return;
      new MutationObserver(() => {
        if (document.title && document.title !== lastTitle) {
          lastTitle = document.title;
          send('title_changed');
        }
      }).observe(target, { childList: true, characterData: true, subtree: true });
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', watchTitle, { once: true });
    } else {
      watchTitle();
    }
  }
}

// === Node 側（信頼境界） ===
const t0 = Date.now();
let seq = 0;
const tabIds = new Map(); // Page -> 連番
const announcedTabs = new Set(); // session_start または tab_created を出力済みの tab 番号
const tabOf = (page) => {
  if (!tabIds.has(page)) tabIds.set(page, tabIds.size + 1);
  return tabIds.get(page);
};

// URL からクエリ値・フラグメント（ハッシュルート除く）を除去
const cleanUrl = (u) => {
  try {
    const x = new URL(u);
    if (x.origin === 'null') return u.split(/[?#]/)[0];
    const hashRoute = x.hash?.startsWith('#/') ? x.hash.split('?')[0] : '';
    return x.origin + x.pathname + hashRoute;
  } catch {
    return u;
  }
};
const queryInfo = (u) => {
  try {
    const x = new URL(u);
    const keys = Array.from(new Set(x.searchParams.keys())).slice(0, 20);
    return { raw: x.search, keys };
  } catch {
    return { raw: '', keys: [] };
  }
};
const withTimeout = (promise, ms, fallback) =>
  Promise.race([promise, new Promise((r) => setTimeout(() => r(fallback), ms))]);

let stopping = false;
// 信頼できるフィールド（seq, t）を最後に展開して上書きを防止
const write = (ev) => {
  fs.appendFileSync(outFile, JSON.stringify({ ...ev, seq: ++seq, t: Date.now() - t0 }) + '\n');
};

// ページ側からのイベントを厳格にサニタイズ（ログ偽造・フィールド上書き防止）
const globalSecretHashes = new Set();
const hashClipNode = (s) => {
  const t = String(s ?? '').replace(/\r\n?/g, '\n').trim();
  let h = 5381;
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, '0');
};
const ALLOWED_PAGE_TYPES = new Set([
  'click', 'input_commit', 'submit', 'copy', 'cut', 'paste', 'key_enter', 'tab_activated', 'title_changed',
]);
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const redactEmail = (s) => (typeof s === 'string' ? s.replace(EMAIL_RE, '[REDACTED_EMAIL]') : '');
const sanitizeStr = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const sanitizeTitle = (v, max = 200) => (typeof v === 'string' ? redactEmail(v).slice(0, max) : '');
const sanitizeTarget = (t) => {
  if (!t || typeof t !== 'object') return undefined;
  const out = {};
  if (typeof t.tag === 'string') out.tag = t.tag.slice(0, 32);
  if (typeof t.type === 'string') out.type = t.type.slice(0, 32);
  if (typeof t.role === 'string') out.role = t.role.slice(0, 40);
  if (typeof t.name === 'string') out.name = t.name.slice(0, 80);
  if (typeof t.text === 'string') out.text = t.text.slice(0, 80);
  if (typeof t.selector === 'string') out.selector = t.selector.slice(0, 120);
  if (typeof t.context === 'string') out.context = t.context.slice(0, 80);
  if (typeof t.row === 'number' && Number.isInteger(t.row) && t.row > 0) out.row = t.row;
  return Object.keys(out).length ? out : undefined;
};
const sanitizeClip = (c) => {
  if (!c || typeof c !== 'object') return undefined;
  if (typeof c.id !== 'string' || !/^[0-9a-f]{8}$/.test(c.id)) return undefined;
  return {
    id: c.id,
    preview: sanitizeStr(c.preview, 40) ?? '',
    len: typeof c.len === 'number' && c.len >= 0 ? Math.floor(c.len) : 0,
  };
};
const sanitizePageEvent = (raw) => {
  if (!raw || typeof raw !== 'object' || !ALLOWED_PAGE_TYPES.has(raw.type)) return null;
  if (raw.masked === true && typeof raw._sh === 'string' && /^[0-9a-f]{8}$/.test(raw._sh)) {
    globalSecretHashes.add(raw._sh);
  }
  const out = {
    type: raw.type,
    url: sanitizeStr(raw.url, 300) ?? '',
    title: sanitizeTitle(raw.title, 200),
  };
  const target = sanitizeTarget(raw.target);
  if (target) out.target = target;
  if (raw.masked === true && out.target) delete out.target.text;
  if (raw.type === 'click') {
    if (typeof raw.detail === 'number') out.detail = Math.floor(raw.detail);
    if (raw.implicit === true) out.implicit = true;
    if (raw.untrusted === true) out.untrusted = true;
  } else if (raw.type === 'input_commit') {
    const rawStr = sanitizeStr(raw.value, 200) ?? '';
    const hitSecret = !raw.masked && rawStr.length > 0 && globalSecretHashes.has(hashClipNode(rawStr));
    out.masked = Boolean(raw.masked) || hitSecret;
    if (out.masked && out.target) delete out.target.text;
    out.value = out.masked ? null : rawStr;
    if (!out.masked) out.len = typeof raw.len === 'number' && raw.len >= 0 ? Math.floor(raw.len) : 0;
    if (!out.masked && raw.truncated === true) out.truncated = true;
    if (typeof raw.checked === 'boolean') out.checked = raw.checked;
    if (!out.masked && typeof raw.selected_text === 'string') out.selected_text = raw.selected_text.slice(0, 120);
  } else if (raw.type === 'copy' || raw.type === 'cut' || raw.type === 'paste') {
    const clip = sanitizeClip(raw.clip);
    if (raw.masked === true || (clip && globalSecretHashes.has(clip.id))) {
      out.masked = true;
      if (out.target) delete out.target.text;
    } else if (clip) {
      out.clip = clip;
    }
  }
  return out;
};

const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
const context = browser.contexts()[0];

const lastNavByTab = new Map(); // tab -> { rawUrl, clean, queryRaw, title, at }
const watchedPages = new WeakSet();

const watch = (page, created) => {
  if (watchedPages.has(page)) return;
  watchedPages.add(page);
  const tab = tabOf(page);
  if (created && isAllowedUrl(page.url())) {
    announcedTabs.add(tab);
    write({ type: 'tab_created', tab, url: cleanUrl(page.url()) });
  }
  page.on('framenavigated', async (frame) => {
    if (frame !== page.mainFrame()) return;
    const rawUrl = frame.url();
    if (!isAllowedUrl(rawUrl)) return;
    if (!announcedTabs.has(tab)) {
      announcedTabs.add(tab);
      write({ type: 'tab_created', tab, url: cleanUrl(rawUrl) });
    }
    const clean = cleanUrl(rawUrl);
    const qi = queryInfo(rawUrl);
    const title = sanitizeTitle(await withTimeout(page.title().catch(() => ''), 2000, ''), 200);
    const now = Date.now();
    const prev = lastNavByTab.get(tab);
    if (prev && prev.rawUrl === rawUrl && prev.title === title && now - prev.at < 1500) return;
    const queryChanged = !!prev && prev.clean === clean && prev.queryRaw !== qi.raw;
    lastNavByTab.set(tab, { rawUrl, clean, queryRaw: qi.raw, title, at: now });
    write({
      type: 'nav',
      tab,
      url: clean,
      title,
      ...(qi.keys.length ? { query_keys: qi.keys } : {}),
      ...(queryChanged ? { query_changed: true } : {}),
    });
  });
  page.on('close', () => {
    if (!stopping && announcedTabs.has(tab)) write({ type: 'tab_closed', tab });
  });
};

// P0-1: dialog リスナーを登録し、Playwright の自動 dismiss を防止する（応答は人に任せる）
context.on('dialog', (dialog) => {
  const page = dialog.page?.();
  const pageUrl = page?.url?.() ?? '';
  if (page && !isAllowedUrl(pageUrl)) return;
  const tab = page ? tabOf(page) : undefined;
  write({
    type: 'dialog',
    ...(tab !== undefined ? { tab } : {}),
    dialog_type: dialog.type(),
    message: redactEmail(String(dialog.message() ?? '').replace(/\s+/g, ' ').trim()).slice(0, 120),
  });
});

// 新規タブ取りこぼし防止のため on('page') を起動ループより先に登録
context.on('page', (page) => watch(page, true));

const startTabs = [];
for (const page of context.pages()) {
  const u = page.url();
  const tab = tabOf(page);
  if (!isAllowedUrl(u)) continue;
  const title = sanitizeTitle(await withTimeout(page.title().catch(() => ''), 3000, ''), 200);
  const qi = queryInfo(u);
  lastNavByTab.set(tab, { rawUrl: u, clean: cleanUrl(u), queryRaw: qi.raw, title, at: Date.now() });
  announcedTabs.add(tab);
  startTabs.push({ tab, url: cleanUrl(u), title });
}
write({
  type: 'session_start',
  started_at: new Date(t0).toISOString(),
  ...(effectiveAllowHosts.length ? { allow_hosts: effectiveAllowHosts } : { allow_all: true }),
  tabs: startTabs,
});

await context.exposeBinding('__rec', (source, rawEv) => {
  if (!isAllowedUrl(source.page.url())) return;
  const cleanEv = sanitizePageEvent(rawEv);
  if (!cleanEv) return;
  const tab = tabOf(source.page);
  // Node 側でも直前 nav と同じタイトルの重複 title_changed を抑止
  if (cleanEv.type === 'title_changed') {
    const prev = lastNavByTab.get(tab);
    if (prev && prev.title === cleanEv.title) return;
    if (prev) prev.title = cleanEv.title;
  }
  const frame = source.frame === source.page.mainFrame() ? 0 : 1;
  const authoritativeUrl = cleanUrl(source.frame.url());
  // 信頼できる url / tab / frame を後ろに展開してページ側からの偽装を防ぐ
  write({ ...cleanEv, url: authoritativeUrl, tab, frame });
});

await context.addInitScript(hook, effectiveAllowHosts);

for (const page of context.pages()) {
  watch(page, false);
  if (!isAllowedUrl(page.url())) continue;
  for (const frame of page.frames()) {
    await withTimeout(
      frame.evaluate(hook, effectiveAllowHosts).catch((e) => {
        write({ type: 'hook_failed', tab: tabOf(page), url: cleanUrl(frame.url()), error: String(e).slice(0, 120) });
      }),
      3000,
      null
    );
  }
}

console.log(`recording -> ${outFile} (${allowAll ? 'all tabs' : `allow: ${effectiveAllowHosts.join(', ')}`}) (Ctrl+C で終了)`);

const stop = async (reason = 'signal') => {
  if (stopping) return;
  stopping = true;
  write({ type: 'session_end', reason });
  await browser.close().catch(() => {});
  process.exit(0);
};
browser.on('disconnected', () => {
  if (!stopping) {
    stopping = true;
    write({ type: 'session_end', reason: 'browser_disconnected' });
    process.exit(0);
  }
});
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
