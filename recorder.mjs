// 複数タブの操作を timeline.jsonl に記録する（v4: 生 CDP・隔離ワールド・SPA 軽量化版）。
// 必要環境: Node.js 22 以降（標準 WebSocket / fetch を使用・外部依存ゼロ）
// 使い方:
//   node recorder.mjs <接続先> <出力ファイル> --allow=host1,host2
//   node recorder.mjs <接続先> <出力ファイル> --all
//
// オプション:
//   --allow=host1,host2      対象ホスト名のみ記録（推奨・未許可タブには CDP アタッチしない）
//                            ※ サブドメインにも一致するため具体的なホスト名を指定してください
//                            ※ 判定は最上位ページのホストで行います（許可ページに埋め込まれた別ドメイン iframe も記録対象）
//   --all                    通常ページタブをすべて記録（chrome:// 等の内部ページは除外）
//   --user-data-dir=<dir>    remote-debugging:// 接続時に参照するプロファイルディレクトリを上書き
//
// 例:
//   node recorder.mjs remote-debugging://chrome logs/timeline.jsonl --allow=system-a.example.com,system-b.example.com
//   node recorder.mjs http://127.0.0.1:9222 logs/timeline.jsonl --all
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

if (typeof globalThis.WebSocket !== 'function' || typeof globalThis.fetch !== 'function') {
  console.error('エラー: Node.js 22 以降が必要です（標準 WebSocket / fetch を使用します）。');
  process.exit(1);
}

// === 引数検証（fail-closed: --allow=... または --all の明示を必須にする） ===
const VALID_ALLOW_DNS_RE = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/i;
const VALID_ALLOW_IPV6_RE = /^\[[0-9a-f:.]+\]$/i;

const normalizeAllowHost = (raw) => {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || /[/?#\s@*\\]/.test(trimmed) || trimmed.startsWith('.') || trimmed.endsWith('..')) return null;
  if (trimmed.includes(':') && !VALID_ALLOW_IPV6_RE.test(trimmed)) return null;
  const noTrail = trimmed.replace(/\.$/, '');
  if (!noTrail) return null;
  let hostname;
  try {
    hostname = new URL(`http://${noTrail}`).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
  if (!hostname) return null;
  if (VALID_ALLOW_IPV6_RE.test(hostname)) return hostname;
  if (hostname.length > 253 || !VALID_ALLOW_DNS_RE.test(hostname)) return null;
  return hostname;
};

const rawArgs = process.argv.slice(2);
const posArgs = [];
let allowHosts = null;
let allowAll = false;
let customUserDataDir = null;

for (const arg of rawArgs) {
  if (arg === '--all') {
    allowAll = true;
  } else if (arg.startsWith('--allow=')) {
    if (allowHosts !== null) {
      console.error('エラー: --allow= は1回のみ指定してください（複数ホストはカンマ区切りで指定: --allow=a.example.com,b.example.com）');
      process.exit(1);
    }
    const val = arg.slice('--allow='.length).trim();
    if (!val) {
      console.error('エラー: --allow= には1つ以上のホスト名を指定してください（例: --allow=example.com,app.local）');
      process.exit(1);
    }
    const items = val.split(',');
    const normalized = [];
    for (const item of items) {
      const h = normalizeAllowHost(item);
      if (!h) {
        console.error(`エラー: --allow= にはホスト名のみをカンマ区切り（空白なし・ワイルドカード不可）で指定してください: ${item}`);
        process.exit(1);
      }
      if (!h.includes('.') && h !== 'localhost' && !h.startsWith('[')) {
        console.error(`[警告] --allow=${h} は単一ラベルのホスト指定です（全サブドメイン *.${h} にも一致します）。`);
      }
      normalized.push(h);
    }
    allowHosts = Array.from(new Set(normalized));
  } else if (arg.startsWith('--user-data-dir=')) {
    const dir = arg.slice('--user-data-dir='.length).trim();
    if (!dir) {
      console.error('エラー: --user-data-dir= に有効なディレクトリを指定してください');
      process.exit(1);
    }
    customUserDataDir = dir;
  } else if (arg.startsWith('--')) {
    console.error(`エラー: 未知または不正なオプションです: ${arg}`);
    console.error('使用可能なオプション: --allow=host1,host2 | --all | --user-data-dir=<dir>');
    process.exit(1);
  } else {
    posArgs.push(arg);
  }
}

if (posArgs.length > 2) {
  console.error(`エラー: 余分な位置引数があります: ${posArgs.slice(2).join(' ')}（--allow= のカンマ後に空白を入れていないか確認してください）`);
  process.exit(1);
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
const effectiveAllowHosts = allowAll ? [] : allowHosts;

// 既存の非空ファイルへの追記（session_start 重複による inspect-log 不合格）を防止
if (fs.existsSync(outFile)) {
  try {
    const st = fs.statSync(outFile);
    if (st.isDirectory()) {
      console.error(`エラー: 出力先にディレクトリが指定されています: ${outFile}`);
      process.exit(1);
    }
    if (st.size > 0) {
      console.error(`エラー: 出力ファイルが既に存在し空ではありません: ${outFile}`);
      console.error('セッションごとに別ファイル名を指定してください（例: logs/timeline-YYYYMMDD-HHMMSS.jsonl）。');
      process.exit(1);
    }
  } catch (e) {
    console.error(`エラー: 出力先を確認できません: ${e.message}`);
    process.exit(1);
  }
}

const INTERNAL_SCHEMES = new Set([
  'chrome:', 'chrome-extension:', 'chrome-untrusted:', 'chrome-error:', 'devtools:', 'edge:', 'view-source:',
]);

const hostMatchesAllow = (host, list) => {
  const norm = String(host ?? '').toLowerCase().replace(/\.+$/, '');
  if (!norm) return false;
  return list.some((h) => norm === h || (!h.startsWith('[') && norm.endsWith('.' + h)));
};

const isAllowedUrl = (u) => {
  if (typeof u !== 'string' || !u) return false;
  if (u === 'about:blank') return allowAll;
  let parsed;
  try {
    parsed = new URL(u);
  } catch {
    return false;
  }
  if (INTERNAL_SCHEMES.has(parsed.protocol)) return false;
  if (allowAll) {
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'file:';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return hostMatchesAllow(parsed.hostname, effectiveAllowHosts);
};

// === 接続先（remote-debugging:// / http(s):// / ws(s)://）の WebSocket URL 解決 ===
const isLoopbackHost = (h) => {
  const norm = String(h ?? '').toLowerCase().replace(/\.+$/, '');
  return norm === 'localhost' || norm === '127.0.0.1' || norm === '[::1]' || norm === '::1';
};

const defaultUserDataDirForChannel = (channel) => {
  const ch = (channel || 'chrome').toLowerCase();
  const home = os.homedir();
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const winMap = {
      chrome: path.join(local, 'Google', 'Chrome', 'User Data'),
      'chrome-beta': path.join(local, 'Google', 'Chrome Beta', 'User Data'),
      'chrome-dev': path.join(local, 'Google', 'Chrome Dev', 'User Data'),
      'chrome-canary': path.join(local, 'Google', 'Chrome SxS', 'User Data'),
      msedge: path.join(local, 'Microsoft', 'Edge', 'User Data'),
      'msedge-beta': path.join(local, 'Microsoft', 'Edge Beta', 'User Data'),
      'msedge-dev': path.join(local, 'Microsoft', 'Edge Dev', 'User Data'),
    };
    return Object.hasOwn(winMap, ch) ? winMap[ch] : null;
  }
  if (process.platform === 'darwin') {
    const appSupport = path.join(home, 'Library', 'Application Support');
    const macMap = {
      chrome: path.join(appSupport, 'Google', 'Chrome'),
      'chrome-beta': path.join(appSupport, 'Google', 'Chrome Beta'),
      'chrome-dev': path.join(appSupport, 'Google', 'Chrome Dev'),
      'chrome-canary': path.join(appSupport, 'Google', 'Chrome Canary'),
      msedge: path.join(appSupport, 'Microsoft Edge'),
    };
    return Object.hasOwn(macMap, ch) ? macMap[ch] : null;
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  const linuxMap = {
    chrome: path.join(xdg, 'google-chrome'),
    'chrome-beta': path.join(xdg, 'google-chrome-beta'),
    'chrome-dev': path.join(xdg, 'google-chrome-unstable'),
    chromium: path.join(xdg, 'chromium'),
    msedge: path.join(xdg, 'microsoft-edge'),
  };
  return Object.hasOwn(linuxMap, ch) ? linuxMap[ch] : null;
};

const resolveWsCandidates = async (ep) => {
  if (/^wss?:\/\//i.test(ep)) {
    let parsed;
    try {
      parsed = new URL(ep);
    } catch {
      throw new Error(`WebSocket URL が不正です: ${ep}`);
    }
    if (!isLoopbackHost(parsed.hostname)) {
      console.error(`[警告] ループバック以外の接続先へ接続します: ${parsed.host}`);
    }
    return [parsed.href];
  }
  if (/^https?:\/\//i.test(ep)) {
    let parsed;
    try {
      parsed = new URL(ep);
    } catch {
      throw new Error(`HTTP 接続先 URL が不正です: ${ep}`);
    }
    if (!isLoopbackHost(parsed.hostname)) {
      console.error(`[警告] ループバック以外の接続先へ接続します: ${parsed.host}`);
    }
    const versionUrl = new URL('/json/version', parsed.origin).href;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(versionUrl, { signal: ctrl.signal, redirect: 'error' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const info = await res.json();
      if (typeof info?.webSocketDebuggerUrl !== 'string') {
        throw new Error('webSocketDebuggerUrl が見つかりません');
      }
      let wsParsed;
      try {
        wsParsed = new URL(info.webSocketDebuggerUrl);
      } catch {
        throw new Error(`webSocketDebuggerUrl が不正です: ${info.webSocketDebuggerUrl}`);
      }
      if (wsParsed.protocol !== 'ws:' && wsParsed.protocol !== 'wss:') {
        throw new Error(`webSocketDebuggerUrl のスキームが不正です: ${wsParsed.protocol}`);
      }
      const sameHost = wsParsed.hostname.toLowerCase() === parsed.hostname.toLowerCase();
      const bothLoopback = isLoopbackHost(wsParsed.hostname) && isLoopbackHost(parsed.hostname);
      if (!sameHost && !bothLoopback) {
        throw new Error(`webSocketDebuggerUrl のホストが接続先と一致しません: ${wsParsed.host}`);
      }
      return [wsParsed.href];
    } finally {
      clearTimeout(timer);
    }
  }
  if (/^remote-debugging:\/\//i.test(ep)) {
    const channel = ep.slice('remote-debugging://'.length).replace(/\/+$/, '') || 'chrome';
    const userDataDir = customUserDataDir ?? defaultUserDataDirForChannel(channel);
    if (!userDataDir) {
      throw new Error(`未対応のブラウザチャンネルです: ${channel}（--user-data-dir=<dir> で明示指定できます）`);
    }
    const activePortPath = path.join(userDataDir, 'DevToolsActivePort');
    if (!fs.existsSync(activePortPath)) {
      throw new Error(
        `DevToolsActivePort が見つかりません (${activePortPath})。Chrome で chrome://inspect/#remote-debugging を開き、リモートデバッグを有効にしてください。`
      );
    }
    const lines = fs.readFileSync(activePortPath, 'utf8').trim().split(/\r?\n/);
    const portStr = lines[0]?.trim() ?? '';
    const wsPath = lines[1]?.trim() ?? '';
    const port = /^\d+$/.test(portStr) ? Number(portStr) : NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^\/[A-Za-z0-9._~/-]+$/.test(wsPath)) {
      throw new Error(`DevToolsActivePort の形式が不正です: ${activePortPath}`);
    }
    return [`ws://127.0.0.1:${port}${wsPath}`, `ws://[::1]:${port}${wsPath}`];
  }
  throw new Error(`未対応の接続先形式です: ${ep}（remote-debugging://chrome / http://127.0.0.1:9222 / ws://...）`);
};

const connectWebSocket = (url, timeoutMs = 70000) =>
  new Promise((resolve, reject) => {
    let settled = false;
    const startedAt = performance.now();
    const ws = new WebSocket(url);
    const hintTimer = setTimeout(() => {
      if (!settled) {
        console.error('Chrome に「Allow remote debugging?」ダイアログが表示されたら Allow をクリックしてください...');
      }
    }, 2500);
    const failTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearTimeout(hintTimer);
      try { ws.close(); } catch {}
      const err = new Error(`WebSocket 接続がタイムアウトしました (${Math.round(timeoutMs / 1000)}秒): ${url}`);
      err.retryable = false;
      reject(err);
    }, timeoutMs);

    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(hintTimer);
      clearTimeout(failTimer);
      resolve(ws);
    }, { once: true });

    ws.addEventListener('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(hintTimer);
      clearTimeout(failTimer);
      const err = new Error(`WebSocket 接続に失敗しました: ${url}`);
      // 短時間の接続拒否のみ IPv6 フォールバックを許可（ダイアログ拒否や長時間待機後は再試行しない）
      err.retryable = performance.now() - startedAt < 2000;
      reject(err);
    }, { once: true });

    ws.addEventListener('close', (ev) => {
      if (settled) return;
      settled = true;
      clearTimeout(hintTimer);
      clearTimeout(failTimer);
      const err = new Error(`WebSocket 接続が拒否または切断されました (code=${ev.code}): ${url}`);
      err.retryable = false;
      reject(err);
    }, { once: true });
  });

const connectBrowserWs = async (ep) => {
  const candidates = await resolveWsCandidates(ep);
  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await connectWebSocket(candidates[i]);
    } catch (e) {
      lastErr = e;
      if (!e.retryable) break;
    }
  }
  throw lastErr ?? new Error(`接続できませんでした: ${ep}`);
};

// === ページ側フック（隔離ワールド内で実行・メインワールドから不可視） ===
function hook(allowList, bindingName) {
  // Window 再利用（about:blank -> 同一オリジン遷移）に備え document 単位で冪等判定
  if (globalThis.__recDoc === document) return;

  const callBinding = typeof globalThis[bindingName] === 'function' ? globalThis[bindingName] : null;
  if (!callBinding) return;

  const isTop = window === window.top;
  if (location.protocol === 'chrome-error:') return;
  const topHost = () => {
    if (isTop) return (location.hostname || '').toLowerCase().replace(/\.+$/, '');
    try {
      const anc = location.ancestorOrigins;
      if (anc && anc.length > 0) {
        const topOrigin = anc[anc.length - 1];
        if (topOrigin && topOrigin !== 'null') {
          return new URL(topOrigin).hostname.toLowerCase().replace(/\.+$/, '');
        }
      }
    } catch {}
    return null;
  };
  if (Array.isArray(allowList) && allowList.length > 0) {
    const h = topHost();
    if (h !== null) {
      const ok = allowList.some((a) => h === a || (!a.startsWith('[') && h.endsWith('.' + a)));
      if (!ok) return;
    }
  }
  // binding・allow 検証を通過してから既存リスナ/Observer をクリーンアップし文書単位フラグを設定
  try { globalThis.__recCleanup?.(); } catch {}
  const abortCtrl = new AbortController();
  const activeObservers = [];
  globalThis.__recCleanup = () => {
    try { abortCtrl.abort(); } catch {}
    for (const obs of activeObservers) {
      try { obs.disconnect(); } catch {}
    }
    activeObservers.length = 0;
  };
  globalThis.__recDoc = document;

  const cut = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const normClip = (s) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();
  const hash = (t) => {
    let h = 5381;
    for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) >>> 0;
    return h.toString(16).padStart(8, '0');
  };
  const safeUrl = () => {
    try {
      const p = location.protocol;
      if (p === 'http:' || p === 'https:') {
        const base = location.origin + location.pathname;
        const hashRoute = location.hash?.startsWith('#/') ? location.hash.split('?')[0] : '';
        return (base + hashRoute).slice(0, 300);
      }
      if (p === 'data:') return 'data:';
      if (p === 'blob:') return 'blob:';
      return location.href.split(/[?#]/)[0].slice(0, 300);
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

  const parentAcrossShadow = (el) =>
    el?.assignedSlot ?? el?.parentElement ?? (el?.parentNode?.nodeType === 11 ? el.parentNode.host : null);
  const toElementAcrossShadow = (node) => {
    if (!node) return null;
    if (node.nodeType === 1) return node;
    if (node.nodeType === 11) return node.host ?? null;
    return parentAcrossShadow(node);
  };

  // 上限付きの可視テキスト取得（巨大コンテナの全文 innerText リフロー・非表示漏えいを回避し、Shadow DOM/slot も走査）
  const SKIP_TAGS = new Set([
    'script', 'style', 'noscript', 'template', 'textarea', 'select', 'option', 'optgroup', 'title', 'desc',
  ]);
  const visibleTextInternal = (root, limit, maxNodes = 400, checkSensitive = false) => {
    if (!root || root.nodeType !== 1 || limit <= 0) return { text: '', hitSensitive: false };
    // Shadow DOM 境界を含め祖先に display:none がある非表示要素からの漏えいを防止（display:contents は維持）
    for (let anc = parentAcrossShadow(root); anc; anc = parentAcrossShadow(anc)) {
      try {
        if (getComputedStyle(anc).display === 'none') return { text: '', hitSensitive: false };
      } catch {
        break;
      }
    }
    let out = '';
    let seen = 0;
    let hitSensitive = false;
    const targetLen = Math.max(limit * 4, 64);

    const appendText = (raw) => {
      if (!raw || out.length >= targetLen) return;
      const collapsed = raw.replace(/\s+/g, ' ');
      const trimmed = out.length === 0 || out.endsWith(' ') ? collapsed.trimStart() : collapsed;
      if (!trimmed) return;
      out += trimmed.slice(0, targetLen - out.length);
    };
    const appendSpace = () => {
      if (out.length > 0 && !out.endsWith(' ') && out.length < targetLen) out += ' ';
    };

    const walkChildren = (nodes, vis) => {
      for (const n of nodes) {
        if (hitSensitive || out.length >= targetLen || ++seen > maxNodes) return;
        if (n.nodeType === 3) {
          if (vis && n.data) appendText(n.data);
          continue;
        }
        if (n.nodeType !== 1) continue;
        const tag = n.localName;
        if (tag === 'br') {
          if (vis) appendSpace();
          continue;
        }
        if (SKIP_TAGS.has(tag) || n.hidden || (!rootEditable && n.isContentEditable)) continue;
        let cs;
        try {
          cs = getComputedStyle(n);
        } catch {
          continue;
        }
        if (cs.display === 'none') continue;
        if (checkSensitive && isSensitiveCandidateNode(n) && sensitive(n)) {
          hitSensitive = true;
          return;
        }
        if (tag === 'slot' && typeof n.assignedNodes === 'function') {
          const assigned = n.assignedNodes({ flatten: true });
          if (assigned.length > 0) {
            walkChildren(assigned, cs.visibility === 'visible');
            continue;
          }
        }
        const sep = !(cs.display.startsWith('inline') || cs.display === 'contents');
        if (sep) appendSpace();
        walk(n, cs);
        if (sep) appendSpace();
      }
    };

    const rootEditable = !!root.isContentEditable;
    const walk = (p, preCs) => {
      if (hitSensitive || out.length >= targetLen || seen >= maxNodes) return;
      let cs = preCs;
      if (!cs) {
        try {
          cs = getComputedStyle(p);
        } catch {
          return;
        }
        if (cs.display === 'none') return;
      }
      const vis = cs.visibility === 'visible';
      if (p.shadowRoot) {
        walkChildren(p.shadowRoot.childNodes, vis);
        return;
      }
      if (p.childNodes.length === 1 && p.firstChild.nodeType === 3) {
        if (vis && p.firstChild.data) appendText(p.firstChild.data);
        return;
      }
      walkChildren(p.childNodes, vis);
    };

    walk(root, null);
    return { text: hitSensitive ? '' : cut(out, limit), hitSensitive };
  };
  const visibleText = (root, limit, maxNodes = 400) => visibleTextInternal(root, limit, maxNodes, false).text;

  // 機密要素・ハッシュの記憶（true のみキャッシュ・サイズ上限付き・4文字未満の一般値はハッシュ伝播しない）
  const wasSensitive = new WeakSet();
  const wasSensitiveKeysByScope = new WeakMap(); // form/root -> { keys: Set<string>, href: string }
  const secretHashes = new Set();
  const syncedSecretHashes = new Set();
  const MAX_SECRET_HASHES = 10000;
  const MIN_SECRET_HASH_LEN = 4;
  const TEXT_INPUT_TYPES = new Set(['', 'text', 'password', 'search', 'tel', 'url', 'email', 'number']);

  const addSecretHash = (h, normLen, notifyNode = false) => {
    if (!h || (normLen !== undefined && normLen < MIN_SECRET_HASH_LEN)) return;
    if (secretHashes.size >= MAX_SECRET_HASHES && !secretHashes.has(h)) {
      const oldest = secretHashes.values().next().value;
      if (oldest !== undefined) secretHashes.delete(oldest);
    }
    secretHashes.add(h);
    if (notifyNode && !syncedSecretHashes.has(h) && syncedSecretHashes.size < MAX_SECRET_HASHES) {
      syncedSecretHashes.add(h);
      try {
        callBinding(JSON.stringify({ type: '_secret', _sh: h }));
      } catch {}
    }
  };

  const safeElementType = (el) => {
    if (!el || el.nodeType !== 1) return '';
    // INPUT はブラウザ実効型（el.type: 未知 type="foo" -> "text"）を優先しつつ form の名前衝突を回避
    if (el.tagName === 'INPUT' && typeof el.type === 'string') {
      return el.type.trim().toLowerCase();
    }
    const raw = el.getAttribute?.('type') || el.type;
    return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  };

  const isTextLikeField = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'TEXTAREA' || el.isContentEditable) return true;
    if (el.tagName === 'INPUT') return TEXT_INPUT_TYPES.has(safeElementType(el));
    return false;
  };

  const scopeKeyOf = (el) => {
    const scope = el?.form ?? el?.getRootNode?.() ?? document;
    const isDocScope = !el?.form;
    const nameAttr = el?.getAttribute?.('name');
    if (nameAttr) return { scope, isDocScope, key: `name:${nameAttr}` };
    const idAttr = el?.getAttribute?.('id');
    if (idAttr) return { scope, isDocScope, key: `id:${idAttr}` };
    return null;
  };
  const markSensitiveElement = (el, captureValue = false) => {
    if (!el || el.nodeType !== 1) return;
    wasSensitive.add(el);
    const sk = scopeKeyOf(el);
    if (sk) {
      let entry = wasSensitiveKeysByScope.get(sk.scope);
      const href = location.href;
      if (!entry || (sk.isDocScope && entry.href !== href)) {
        entry = { keys: new Set(), href };
        wasSensitiveKeysByScope.set(sk.scope, entry);
      }
      if (entry.keys.size < 200) entry.keys.add(sk.key);
    }
    if (captureValue && isTextLikeField(el) && el.tagName === 'INPUT' && typeof el.value === 'string' && el.value.length > 0) {
      const norm = normClip(el.value);
      if (norm.length >= MIN_SECRET_HASH_LEN) addSecretHash(hash(norm), norm.length, true);
    }
  };
  const isMarkedSensitive = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (wasSensitive.has(el)) return true;
    const sk = scopeKeyOf(el);
    if (sk) {
      const entry = wasSensitiveKeysByScope.get(sk.scope);
      if (entry && (!sk.isDocScope || entry.href === location.href) && entry.keys.has(sk.key)) {
        wasSensitive.add(el);
        return true;
      }
    }
    return false;
  };

  let lastPasswordScanAt = 0;
  const scanPasswordInputs = (roots, force = false) => {
    const now = Date.now();
    if (!force && now - lastPasswordScanAt < 250) return;
    lastPasswordScanAt = now;
    const visited = new Set();
    const queue = [];
    const enqueue = (r) => {
      if (r && typeof r.querySelectorAll === 'function' && !visited.has(r)) {
        visited.add(r);
        queue.push(r);
      }
    };
    if (Array.isArray(roots)) {
      for (const r of roots) enqueue(r);
    } else {
      enqueue(roots);
    }
    enqueue(document);
    let shadowVisited = 0;
    let totalWalked = 0;
    const MAX_WALK = 2500;
    while (queue.length > 0) {
      const container = queue.shift();
      try {
        const list = container.querySelectorAll('input[type="password"]');
        for (let i = 0; i < list.length && i < 200; i++) markSensitiveElement(list[i], true);
        // TreeWalker で遅延走査し querySelectorAll('*') の全ノード確保を回避しつつ open shadow root を探索
        if (shadowVisited < 50 && totalWalked < MAX_WALK) {
          const walkerRoot = container === document ? (document.body ?? document.documentElement) : container;
          if (walkerRoot) {
            const tw = document.createTreeWalker(walkerRoot, 1 /* SHOW_ELEMENT */);
            while (totalWalked < MAX_WALK && shadowVisited < 50 && tw.nextNode()) {
              totalWalked++;
              const sr = tw.currentNode.shadowRoot;
              if (sr && !visited.has(sr)) {
                shadowVisited++;
                enqueue(sr);
              }
            }
          }
        }
      } catch {}
    }
  };

  const rootsFromEvent = (e) => {
    const out = [];
    const path = e?.composedPath?.();
    if (Array.isArray(path)) {
      for (const node of path) {
        if (node && (node.nodeType === 9 || node.nodeType === 11)) out.push(node);
        else if (node?.getRootNode) {
          const r = node.getRootNode();
          if (r && (r.nodeType === 9 || r.nodeType === 11)) out.push(r);
        }
      }
    } else if (e?.target?.getRootNode) {
      out.push(e.target.getRootNode());
    }
    return out;
  };

  const splitCamel = (s) =>
    String(s ?? '')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');

  const SENSITIVE_ATTR_RE =
    /(^|[-_.\s[\]])(pass(word|phrase|code)?|passwd|pwd|pw|token|secret|otp|pin|mfa|2fa|totp|cvv|cvc|ccv|csc|cvn|ssn|recovery|backup[-_.\s]?code|api[-_.\s]?key|card[-_.\s]?num(ber)?|card[-_.\s]?no|credit[-_.\s]?card|cc[-_.\s]?num(ber)?|security[-_.\s]?code|verification[-_.\s]?code|auth[-_.\s]?code)($|[-_.\s\d[\]])/i;
  const SENSITIVE_ATTR_SUBSTR_RE = /password|passwd/i;
  const SENSITIVE_LABEL_RE =
    /パスワード|暗証番号|認証コード|認証番号|確認コード|ワンタイム|セキュリティコード|カード番号|秘密の質問|秘密鍵|パスコード|PINコード|マイナンバー|口座番号|APIキー|トークン|\b(password|passwd|passcode|passphrase|pin|otp|totp|mfa|2fa|ssn|security\s*code|verification\s*code|auth(?:entication)?\s*code|one[-\s]?time|card\s*num(?:ber)?|card\s*no|credit\s*card|cvv|cvc|csc|cvn|api\s*key|secret\s*key|access\s*token|backup\s*code|recovery\s*code)\b/i;

  const directTextOfLabel = (lblEl, limit) => {
    let direct = '';
    for (let n = lblEl.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3 && n.data) direct += n.data + ' ';
      if (direct.length >= limit * 2) break;
    }
    const trimmed = cut(direct, limit);
    return trimmed || visibleText(lblEl, limit, 120);
  };

  // 表示名候補（先頭を target.name に使用）と機密判定用フルテキスト候補（ネスト要素・非表示ラベル・隣接 td 含む）を同時収集
  const collectLabelInfo = (el, limit = 160) => {
    const display = [];
    const senseTexts = [];
    if (!el || el.nodeType !== 1) return { display, senseTexts };
    const pushDisp = (v) => {
      const c = cut(v, limit);
      if (c) display.push(c);
    };
    const pushSense = (v) => {
      const c = cut(v, 300);
      if (c) senseTexts.push(c);
    };

    const ariaLabel = el.getAttribute?.('aria-label');
    if (ariaLabel) {
      pushDisp(ariaLabel);
      pushSense(ariaLabel);
    }

    const labelledBy = el.getAttribute?.('aria-labelledby');
    if (labelledBy) {
      const root = el.getRootNode?.();
      const dispParts = [];
      const senseParts = [];
      for (const id of labelledBy.split(/\s+/).slice(0, 5)) {
        if (!id) continue;
        const ref = root?.getElementById?.(id) ?? document.getElementById(id);
        if (ref) {
          dispParts.push(visibleText(ref, limit, 120));
          senseParts.push(String(ref.textContent ?? '').slice(0, 300));
        }
      }
      pushDisp(dispParts.join(' '));
      pushSense(senseParts.join(' '));
    }

    if (el.tagName !== 'FORM' && el.labels instanceof NodeList && el.labels.length) {
      for (let i = 0; i < el.labels.length && i < 3; i++) {
        pushDisp(directTextOfLabel(el.labels[i], limit));
        pushSense(String(el.labels[i].textContent ?? '').slice(0, 300));
      }
    }

    if (el.tagName === 'INPUT') {
      const t = safeElementType(el);
      if (t === 'submit' || t === 'button' || t === 'reset') {
        pushDisp(el.value);
      }
    }

    const ph = el.getAttribute?.('placeholder');
    if (ph) { pushDisp(ph); pushSense(ph); }

    const tr = el.closest?.('tr');
    const th = tr?.cells ? Array.prototype.find.call(tr.cells, (c) => c.tagName === 'TH') : null;
    if (th) {
      pushDisp(visibleText(th, limit, 120));
      pushSense(String(th.textContent ?? '').slice(0, 300));
    }

    const titleAttr = el.getAttribute?.('title');
    if (titleAttr) { pushDisp(titleAttr); pushSense(titleAttr); }
    const altAttr = el.getAttribute?.('alt');
    if (altAttr) { pushDisp(altAttr); pushSense(altAttr); }

    const prevCell = el.closest?.('td')?.previousElementSibling;
    if (prevCell && prevCell !== th) {
      pushSense(String(prevCell.textContent ?? '').slice(0, 300));
    }
    const cell = el.closest?.('td,th');
    const table = cell?.closest?.('table');
    if (cell && table && cell.cellIndex >= 0) {
      const headRow = table.tHead?.rows?.[table.tHead.rows.length - 1] ?? table.rows?.[0];
      const colHead = headRow?.cells?.[cell.cellIndex];
      if (colHead && colHead !== cell && colHead !== th && colHead.tagName === 'TH') {
        pushSense(String(colHead.textContent ?? '').slice(0, 300));
      }
    }
    const dd = el.closest?.('dd');
    if (dd) {
      let dt = dd.previousElementSibling;
      while (dt && dt.tagName === 'DD') dt = dt.previousElementSibling;
      if (dt?.tagName === 'DT') pushSense(String(dt.textContent ?? '').slice(0, 300));
    }
    return { display, senseTexts };
  };

  const sensitive = (el, preLabelInfo) => {
    if (!el || el.nodeType !== 1) return false;
    if (isMarkedSensitive(el)) return true;
    const type = safeElementType(el);
    const ac = el.getAttribute?.('autocomplete') || '';
    const rawId = el.getAttribute?.('id') || '';
    const rawName = el.getAttribute?.('name') || '';
    const idAttr = splitCamel(rawId);
    const nameAttr = splitCamel(rawName);
    const info = preLabelInfo !== undefined ? preLabelInfo : collectLabelInfo(el, 160);
    const hit =
      type === 'password' ||
      /one-time-code|cc-|password/i.test(ac) ||
      SENSITIVE_ATTR_SUBSTR_RE.test(rawId) ||
      SENSITIVE_ATTR_SUBSTR_RE.test(rawName) ||
      SENSITIVE_ATTR_RE.test(idAttr) ||
      SENSITIVE_ATTR_RE.test(nameAttr) ||
      info.senseTexts.some((c) => SENSITIVE_LABEL_RE.test(c));
    if (hit) markSensitiveElement(el, false);
    return hit;
  };

  // コピー・貼り付け・クリック対象要素の祖先（Shadow 境界越え・最大4段）にも機密属性・ラベルがないか確認
  const isNodeOrAncestorSensitive = (el, maxDepth = 4) => {
    let cur = toElementAcrossShadow(el);
    for (let d = 0; cur && d <= maxDepth; d++, cur = parentAcrossShadow(cur)) {
      if (cur.tagName === 'BODY' || cur.tagName === 'HTML' || cur.tagName === 'FORM') break;
      if (sensitive(cur)) return true;
    }
    return false;
  };

  const isSensitiveCandidateNode = (n) =>
    Boolean(
      n &&
        n.nodeType === 1 &&
        (wasSensitive.has(n) ||
          n.tagName === 'INPUT' ||
          n.tagName === 'TEXTAREA' ||
          n.tagName === 'TD' ||
          n.tagName === 'DD' ||
          n.hasAttribute('id') ||
          n.hasAttribute('name') ||
          n.hasAttribute('aria-label') ||
          n.hasAttribute('aria-labelledby') ||
          n.hasAttribute('autocomplete') ||
          n.hasAttribute('title') ||
          n.hasAttribute('placeholder') ||
          n.hasAttribute('alt'))
    );

  // 貼り付け元が機密（他タブ含む）の場合に接頭辞＋貼付／追記／再コピーの平文漏えいを防ぐため要素単位で貼付ハッシュを保持
  const pastedHashes = new WeakMap(); // el -> { hashes: Set<string>, overflow: boolean, undo: Set<string>, undoOverflow: boolean, undoBySig: Map<string, { hashes: Set<string>, overflow: boolean }> }
  const pendingReplace = new WeakMap(); // el -> { keep: string, prevSig: string | null, timer: number }
  const pastingTimers = new WeakMap(); // el -> timer id（同一 paste タスク中の同期 execCommand 対策、マクロタスクで解除）
  const droppingTimers = new WeakMap(); // el -> timer id（同一 drop タスク中の focus()/同期 execCommand 対策、マクロタスクで解除）
  const recentPasteOrDropAt = new WeakMap(); // el -> timestamp（非同期カスタム paste/drop の変形挿入・2段処理・遅延 focus 対策）
  const droppedTextByHost = new WeakMap(); // el -> { text: string, timer: number }
  let lastDragState = null; // { hashes: Set<string>, overflow: boolean, confirmedSecret: boolean, at: number }
  let dragEndTimer = null;
  let lastCopy = null; // { e: Event, secret: boolean, hashes: Set<string> }
  const isRecentPasteOrDrop = (el) => {
    const at = el ? recentPasteOrDropAt.get(el) : 0;
    return Boolean(at && Date.now() - at < 2000);
  };
  const MAX_PASTED_HASHES_PER_EL = 16;
  const MAX_UNDO_HASHES_PER_EL = 32;
  const MAX_UNDO_SIGS_PER_EL = 8;
  const REPLACING_INPUT_RE =
    /^(?:insert(?:Text|CompositionText|ReplacementText|FromDrop|FromYank|LineBreak|Paragraph)$|delete)/;
  const isFieldEmpty = (el) =>
    !el || (el.isContentEditable ? normClip(el.textContent ?? '').length === 0 : String(el.value ?? '').length === 0);
  const fieldValueSig = (el) => {
    if (!el) return null;
    const v = el.isContentEditable ? String(el.textContent ?? '') : String(el.value ?? '');
    return v.length <= 5000
      ? `${v.length}:${hash(v)}`
      : `${v.length}:${hash(v.slice(0, 1024))}:${hash(v.slice(-1024))}`;
  };
  const ensurePastedRec = (el) => {
    let rec = pastedHashes.get(el);
    if (!rec) {
      rec = { hashes: new Set(), overflow: false, undo: new Set(), undoOverflow: false, undoBySig: new Map() };
      pastedHashes.set(el, rec);
    }
    return rec;
  };
  const recordPastedHash = (el, h) => {
    if (!el || el.nodeType !== 1 || !h) return;
    const rec = ensurePastedRec(el);
    if (rec.hashes.has(h)) return;
    if (rec.hashes.size >= MAX_PASTED_HASHES_PER_EL) {
      rec.overflow = true;
      return;
    }
    rec.hashes.add(h);
  };
  const applyDragPastedState = (el, dropText = '') => {
    if (!el || el.nodeType !== 1 || !lastDragState) return;
    if (Date.now() - lastDragState.at > 60000) {
      lastDragState = null;
      return;
    }
    if (lastDragState.confirmedSecret) {
      const dn = normClip(dropText);
      if (dn.length >= MIN_SECRET_HASH_LEN) {
        const dh = hash(dn);
        addSecretHash(dh, dn.length, true);
        recordPastedHash(el, dh);
      } else {
        ensurePastedRec(el).overflow = true;
      }
    }
    if (lastDragState.overflow) {
      ensurePastedRec(el).overflow = true;
    }
    for (const ph of lastDragState.hashes) {
      recordPastedHash(el, ph);
    }
  };
  // 空欄化・全置換時は旧ハッシュ（excludeHash 以外）を undo 和集合（上限32件）および prevSig 別スナップショットへ退避
  const archivePastedHashes = (el, excludeHash = '', prevSig = null) => {
    const rec = el ? pastedHashes.get(el) : null;
    if (!rec || (rec.hashes.size === 0 && !rec.overflow)) return;
    const saved = new Set();
    if (rec.overflow) rec.undoOverflow = true;
    for (const h of rec.hashes) {
      if (excludeHash && h === excludeHash) continue;
      saved.add(h);
      if (rec.undo.size >= MAX_UNDO_HASHES_PER_EL && !rec.undo.has(h)) {
        rec.undoOverflow = true;
        continue;
      }
      rec.undo.add(h);
    }
    if (prevSig && !prevSig.startsWith('0:') && (saved.size > 0 || rec.overflow)) {
      if (rec.undoBySig.size >= MAX_UNDO_SIGS_PER_EL && !rec.undoBySig.has(prevSig)) {
        const oldest = rec.undoBySig.keys().next().value;
        if (oldest !== undefined) rec.undoBySig.delete(oldest);
      }
      rec.undoBySig.set(prevSig, { hashes: saved, overflow: rec.overflow });
    }
    rec.hashes.clear();
    rec.overflow = false;
  };
  // 先に退避せず和集合を保持し、input 発火後（または値変化確認後のマクロタスク）に旧ハッシュを退避する（preventDefault 時は安全側維持）
  const markPendingReplace = (el, keep = '', prevSig = null) => {
    const prev = pendingReplace.get(el);
    if (prev) clearTimeout(prev.timer);
    const token = {
      keep,
      prevSig,
      timer: setTimeout(() => {
        if (abortCtrl.signal.aborted) return;
        if (pendingReplace.get(el) === token) settlePendingReplace(el, false);
      }, 0),
    };
    pendingReplace.set(el, token);
  };
  const settlePendingReplace = (el, fromInput = false) => {
    const p = el ? pendingReplace.get(el) : null;
    if (!p) return;
    // カスタム paste の 2 段処理（execCommand('delete') -> execCommand('insertText')）では一時空欄で確定しない
    if (fromInput && p.keep && isFieldEmpty(el)) return;
    clearTimeout(p.timer);
    pendingReplace.delete(el);
    if (fromInput || (p.prevSig !== null && fieldValueSig(el) !== p.prevSig)) {
      archivePastedHashes(el, p.keep, p.prevSig);
      if (p.keep) recordPastedHash(el, p.keep);
    }
  };
  const restoreArchivedPasted = (el) => {
    const rec = el ? pastedHashes.get(el) : null;
    if (!rec || (rec.undo.size === 0 && !rec.undoOverflow)) return;
    if (rec.undoOverflow) rec.overflow = true;
    for (const h of rec.undo) {
      if (rec.hashes.size >= MAX_PASTED_HASHES_PER_EL && !rec.hashes.has(h)) {
        rec.overflow = true;
        break;
      }
      rec.hashes.add(h);
    }
  };
  // historyUndo を伴わない独自 Undo（ProseMirror 等）や React 制御入力による旧値復元を prevSig 一致で復元
  const restorePastedIfUndoSigMatches = (el) => {
    const rec = el ? pastedHashes.get(el) : null;
    if (!rec || rec.undoBySig.size === 0) return;
    const sig = fieldValueSig(el);
    const snap = sig ? rec.undoBySig.get(sig) : null;
    if (!snap) return;
    if (snap.overflow) rec.overflow = true;
    for (const h of snap.hashes) {
      if (rec.hashes.size >= MAX_PASTED_HASHES_PER_EL && !rec.hashes.has(h)) {
        rec.overflow = true;
        break;
      }
      rec.hashes.add(h);
    }
  };
  const clearPastedIfEmpty = (el) => {
    if (!el || !pastedHashes.has(el)) return;
    if (isFieldEmpty(el)) archivePastedHashes(el);
  };
  const isFullFieldReplace = (el) => {
    if (!el || !isTextLikeField(el)) return false;
    if (el.isContentEditable) {
      const cur = normClip(el.textContent ?? '');
      if (cur.length === 0) return true;
      const root = el.getRootNode?.();
      const shadowSel =
        root?.nodeType === 11 && typeof root.getSelection === 'function' ? root.getSelection() : null;
      const sel = shadowSel?.rangeCount ? shadowSel : document.getSelection();
      if (!sel || sel.rangeCount === 0) return false;
      const range = sel.getRangeAt(0);
      if (!el.contains(range.commonAncestorContainer)) return false;
      return normClip(String(sel ?? '')) === cur;
    }
    const val = String(el.value ?? '');
    if (val.length === 0) return true;
    return typeof el.selectionStart === 'number' && el.selectionStart === 0 && el.selectionEnd === val.length;
  };
  // 要素のアクティブ貼付ハッシュを評価（confirmedSecret: 既知秘密と一致 / overflow: 上限超過のみで _sh 伝播しない）
  const inspectPasted = (el, outSet) => {
    const rec = el ? pastedHashes.get(el) : null;
    if (!rec || (rec.hashes.size === 0 && !rec.overflow)) {
      return { confirmedSecret: false, overflow: false };
    }
    for (const ph of rec.hashes) {
      if (secretHashes.has(ph)) return { confirmedSecret: true, overflow: false };
    }
    if (rec.overflow) return { confirmedSecret: false, overflow: true };
    if (outSet) {
      for (const ph of rec.hashes) {
        if (outSet.size >= MAX_PASTED_HASHES_PER_EL && !outSet.has(ph)) {
          return { confirmedSecret: false, overflow: true };
        }
        outSet.add(ph);
      }
    }
    return { confirmedSecret: false, overflow: false };
  };

  // Shadow ホスト／<slot>／draggable カード内部の子孫機密チェック（要素のみ数え・SKIP/非表示は子孫展開せず・上限到達時は onCap）
  const hasSensitiveDescendant = (el, maxNodes = 400, outPastedSet = null, onCap = 'secret') => {
    if (!el || el.nodeType !== 1) return false;
    let walked = 0;
    let capped = false;
    let sawOverflow = false;
    const walkElements = (elements) => {
      for (let i = 0; i < elements.length; i++) {
        const n = elements[i];
        if (!n || n.nodeType !== 1) continue;
        if (++walked > maxNodes) {
          capped = true;
          return false;
        }
        if (pastedHashes.has(n)) {
          const p = inspectPasted(n, outPastedSet);
          if (p.confirmedSecret) return true;
          if (p.overflow) sawOverflow = true;
        }
        if (isSensitiveCandidateNode(n) && sensitive(n)) return true;
        if (SKIP_TAGS.has(n.localName)) continue;
        try {
          if (getComputedStyle(n).display === 'none') continue;
        } catch {
          continue;
        }
        if (n.localName === 'slot' && typeof n.assignedElements === 'function') {
          const assigned = n.assignedElements({ flatten: true });
          if (assigned.length > 0) {
            if (walkElements(assigned)) return true;
            continue;
          }
        }
        if (n.shadowRoot) {
          if (walkElements(n.shadowRoot.children)) return true;
          continue;
        }
        if (n.children.length > 0 && walkElements(n.children)) return true;
      }
      return false;
    };
    try {
      let rootEls;
      if (el.localName === 'slot' && typeof el.assignedElements === 'function') {
        const assigned = el.assignedElements({ flatten: true });
        rootEls = assigned.length > 0 ? assigned : el.children;
      } else {
        rootEls = el.shadowRoot ? el.shadowRoot.children : el.children;
      }
      const hit = walkElements(rootEls);
      if (hit) return 'secret';
      if (capped) return onCap;
      return sawOverflow ? 'overflow' : false;
    } catch {
      return onCap;
    }
  };

  // 直近セクション見出しを短期 TTL キャッシュ付きで取得（見出し無し巨大 <main> の再走査を抑制）
  const contextCache = new WeakMap();
  const contextOf = (el) => {
    if (!el || el.nodeType !== 1) return '';
    const now = Date.now();
    const href = location.href;
    const section = el.closest?.('section,article,form,dialog,[role="dialog"],fieldset,main');
    if (section) {
      const cached = contextCache.get(section);
      if (cached && cached.href === href && now - cached.at < 1500) {
        if (cached.text) return cached.text;
      } else {
        const secHeading = section.querySelector?.('h1,h2,h3,legend');
        const text = secHeading ? visibleText(secHeading, 40, 120) : '';
        contextCache.set(section, { text, href, at: now });
        if (text) return text;
      }
    }
    const root = el.getRootNode?.();
    const cacheKey = root && typeof root === 'object' ? root : document;
    const cachedRoot = contextCache.get(cacheKey);
    if (cachedRoot && cachedRoot.href === href && now - cachedRoot.at < 1500) {
      return cachedRoot.text;
    }
    const topHeading = root?.querySelector?.('h1,h2') ?? document.querySelector('h1,h2');
    const topText = topHeading ? visibleText(topHeading, 40, 120) : '';
    contextCache.set(cacheKey, { text: topText, href, at: now });
    return topText;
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

  const BUTTON_INPUT_TYPES = new Set(['submit', 'button', 'reset']);
  const isButtonInput = (el) =>
    el?.tagName === 'INPUT' && BUTTON_INPUT_TYPES.has(safeElementType(el));
  const isEditableField = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
    if (el.tagName === 'INPUT') return !isButtonInput(el);
    return false;
  };

  // 入れ子 contenteditable でも paste と commit が常に同一の最外編集ホストを指すよう親方向へ遡る
  const resolveCeHost = (el) => {
    if (!el?.isContentEditable) return el;
    let cur = el;
    let steps = 0;
    while (cur.parentElement?.isContentEditable && steps++ < 32) {
      cur = cur.parentElement;
    }
    return cur;
  };

  const CLICK_INTERACTIVE =
    'button,a,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"],[role="checkbox"],[role="radio"],summary,label';
  const ICON_LIKE = 'svg,path,circle,rect,line,polyline,polygon,use,g,i,img,picture';
  const PROMOTE_ALWAYS = 'button,a,[role="button"],[role="tab"]';

  const resolveClickTarget = (raw) => {
    let el = toElementAcrossShadow(raw);
    if (!el) return null;
    if (isEditableField(el) || isButtonInput(el)) return el;
    const interactive = el.closest?.(CLICK_INTERACTIVE);
    if (interactive) {
      if (interactive.matches?.(PROMOTE_ALWAYS) || el.matches?.(ICON_LIKE)) {
        return interactive;
      }
      const hasOwnIdentity =
        !!el.getAttribute?.('id') || !!el.getAttribute?.('aria-label') || !!visibleText(el, 1, 60);
      if (!hasOwnIdentity) return interactive;
    }
    return el;
  };

  const ACTIONABLE_ANCESTOR_SEL = 'button,a,[role="button"],[role="link"],[role="tab"],[role="menuitem"]';
  const desc = (el, memo) => {
    el = toElementAcrossShadow(el);
    if (!el) return null;
    const editable = isEditableField(el);
    const labelInfo = memo?.labelInfo !== undefined ? memo.labelInfo : collectLabelInfo(el, 400);
    const isSens = memo?.isSensitive !== undefined ? memo.isSensitive : sensitive(el, labelInfo);
    const isActionable = isButtonInput(el) || Boolean(el.closest?.(ACTIONABLE_ANCESTOR_SEL));
    const ancestorSens =
      memo?.isSensitive === undefined && !editable && !isSens && !isActionable && isNodeOrAncestorSensitive(el, 4);
    const hideText = editable || isSens || ancestorSens;
    const tr = el.closest?.('tr');
    const rowIdx = tr && tr.rowIndex >= 0 ? tr.rowIndex + 1 : undefined;
    let displayText;
    let textHash;
    let textSensitive = false;
    if (!hideText) {
      // 単一パスで可視テキスト抽出と同時に実際に寄与した全ノードの機密判定を実施（走査ズレ・二重走査ゼロ）
      const visRes = isButtonInput(el)
        ? { text: String(el.value ?? ''), hitSensitive: false }
        : visibleTextInternal(el, 400, 400, true);
      if (visRes.hitSensitive) {
        textSensitive = true;
      } else {
        const fullText = visRes.text;
        const normFull = fullText ? normClip(fullText) : '';
        const th = normFull.length >= MIN_SECRET_HASH_LEN ? hash(normFull) : '';
        if (th && secretHashes.has(th)) {
          textSensitive = true;
        } else {
          const candidateText = cut(fullText, 80) || undefined;
          if (candidateText && !isActionable && SENSITIVE_LABEL_RE.test(fullText)) {
            textSensitive = true;
          } else {
            displayText = candidateText;
            if (displayText && th) textHash = th;
          }
        }
      }
    }
    // 非編集要素が機密判定（テキスト抑止含む）された場合は title 等からの値漏えいを防ぐため target.name も抑止
    const hideName = !editable && (isSens || ancestorSens || textSensitive);
    let displayName;
    let nameHash;
    if (!hideName && labelInfo.display[0]) {
      const rawName = labelInfo.display[0];
      const normName = normClip(rawName);
      const nh = normName.length >= MIN_SECRET_HASH_LEN ? hash(normName) : '';
      if (!nh || !secretHashes.has(nh)) {
        displayName = cut(rawName, 40) || undefined;
        if (displayName && nh) nameHash = nh;
      }
    }
    return {
      tag: el.tagName.toLowerCase(),
      type: el.tagName === 'INPUT' ? (safeElementType(el) || 'text') : undefined,
      role: el.getAttribute?.('role') || undefined,
      name: displayName,
      text: displayText,
      ...(textHash ? { _th: textHash } : {}),
      ...(nameHash ? { _nh: nameHash } : {}),
      selector: safeSelector(el),
      context: contextOf(el) || undefined,
      row: rowIdx,
    };
  };

  const send = (type, extra = {}) => {
    try {
      callBinding(JSON.stringify({ type, url: safeUrl(), title: document.title, ...extra }));
    } catch {}
  };

  const dirty = new WeakSet();
  const untrustedDirty = new WeakSet();
  const attachedEls = new WeakSet();
  const lastCommitted = new WeakMap();
  const handledChangeEvents = new WeakSet();

  const rememberPasswordIfApplicable = (el, captureValue = false) => {
    if (!el || el.nodeType !== 1) return;
    if (safeElementType(el) === 'password') {
      markSensitiveElement(el, captureValue);
    }
  };

  const commitElement = (el, sourceEvent) => {
    if (!el || el.nodeType !== 1) return;
    const isCheckable = el.tagName === 'INPUT' && (safeElementType(el) === 'checkbox' || safeElementType(el) === 'radio');
    const isSelect = el.tagName === 'SELECT';
    const isCE = !!el.isContentEditable;
    if (!isEditableField(el)) return;
    const pt = pastingTimers.get(el);
    const wasPasting = pt !== undefined;
    if (wasPasting) { clearTimeout(pt); pastingTimers.delete(el); }
    const dt = droppingTimers.get(el);
    const wasDropping = dt !== undefined;
    if (wasDropping) { clearTimeout(dt); droppingTimers.delete(el); }
    settlePendingReplace(el, false);
    restorePastedIfUndoSigMatches(el);

    const rawVal = isCE ? String(el.innerText ?? '') : String(el.value ?? '');
    const normalizedVal = rawVal.length > 0 ? normClip(rawVal) : '';
    if (normalizedVal.length > 0) {
      recentPasteOrDropAt.delete(el);
    } else if (!wasPasting && !wasDropping && !isRecentPasteOrDrop(el)) {
      archivePastedHashes(el);
    }
    const fullHash = normalizedVal.length > 0 ? hash(normalizedVal) : '';
    const canTrackValueHash = !isCheckable && !isSelect && isTextLikeField(el) && normalizedVal.length >= MIN_SECRET_HASH_LEN;
    const labelInfo = collectLabelInfo(el, 400);
    const isSens = sensitive(el, labelInfo);
    const pastedOut = new Set();
    const pasted = normalizedVal.length > 0 ? inspectPasted(el, pastedOut) : { confirmedSecret: false, overflow: false };
    const masked = isSens || (canTrackValueHash && secretHashes.has(fullHash)) || pasted.confirmedSecret || pasted.overflow;
    const propagateSecret = isSens || pasted.confirmedSecret;
    if (propagateSecret && canTrackValueHash) addSecretHash(fullHash, normalizedVal.length);

    const sig = isCheckable ? `chk:${el.checked}:${rawVal}` : `val:${rawVal}`;
    const prev = lastCommitted.get(el);
    const now = Date.now();
    if (prev && prev.sig === sig && now - prev.at < 300) return;
    lastCommitted.set(el, { sig, at: now });
    const wasUntrustedDirty = untrustedDirty.has(el);
    dirty.delete(el);
    untrustedDirty.delete(el);

    const truncated = !masked && rawVal.length > 200;
    const payload = {
      target: desc(el, { labelInfo, isSensitive: masked }),
      value: masked ? null : rawVal.slice(0, 200),
      masked,
      ...(masked
        ? (propagateSecret && canTrackValueHash ? { _sh: fullHash } : {})
        : {
            len: rawVal.length,
            ...(canTrackValueHash ? { _vh: fullHash } : {}),
            ...(pastedOut.size ? { _ph: Array.from(pastedOut) } : {}),
          }),
    };
    if (truncated) payload.truncated = true;
    if (isCheckable) payload.checked = !!el.checked;
    if ((sourceEvent && sourceEvent.isTrusted === false) || wasUntrustedDirty) payload.untrusted = true;
    if (isSelect && !masked) {
      const selText = Array.from(el.selectedOptions ?? [])
        .map((o) => cut(o.text, 40))
        .filter(Boolean)
        .join(', ');
      if (selText) payload.selected_text = selText;
    }
    send('input_commit', payload);
  };

  // Shadow DOM 内の同一 shadow root 移動でも focusout / change を確実に取るため要素直接リスナを付与
  const PASSIVE_OPT = { passive: true, signal: abortCtrl.signal };
  const PASSIVE_CAP = { capture: true, passive: true, signal: abortCtrl.signal };

  const ensureElementListeners = (el) => {
    if (!el || el.nodeType !== 1 || attachedEls.has(el)) return;
    attachedEls.add(el);
    const flush = (e) => {
      if (dirty.has(el)) commitElement(el, e);
    };
    el.addEventListener('focusout', flush, PASSIVE_OPT);
    el.addEventListener('change', (e) => {
      if (handledChangeEvents.has(e)) return;
      handledChangeEvents.add(e);
      commitElement(el, e);
    }, PASSIVE_OPT);
  };

  // 事前入力済みパスワード欄の表示切替ボタン先行クリックにも対応するため、初期時と操作前キャプチャで記憶
  scanPasswordInputs(document, true);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => scanPasswordInputs(document, true), { once: true, signal: abortCtrl.signal });
  }

  document.addEventListener('pointerdown', (e) => {
    scanPasswordInputs(rootsFromEvent(e));
  }, PASSIVE_CAP);

  document.addEventListener('click', (e) => {
    scanPasswordInputs(rootsFromEvent(e));
    const el = resolveClickTarget(targetOf(e));
    const extra = { target: desc(el), detail: e.detail };
    if (e.detail === 0) extra.implicit = true;
    if (!e.isTrusted) extra.untrusted = true;
    send('click', extra);
  }, PASSIVE_CAP);

  document.addEventListener('change', (e) => {
    if (handledChangeEvents.has(e)) return;
    handledChangeEvents.add(e);
    commitElement(targetOf(e), e);
  }, PASSIVE_CAP);

  document.addEventListener('focusin', (e) => {
    const raw = targetOf(e);
    rememberPasswordIfApplicable(raw, true);
    const host = resolveCeHost(raw);
    if (
      !pastingTimers.has(host) &&
      !droppingTimers.has(host) &&
      !pendingReplace.get(host)?.keep &&
      !isRecentPasteOrDrop(host)
    ) {
      clearPastedIfEmpty(host);
    }
  }, PASSIVE_CAP);

  document.addEventListener('drop', (e) => {
    const raw = targetOf(e);
    const el = toElementAcrossShadow(raw);
    const host = el?.isContentEditable ? resolveCeHost(el) : (el?.closest?.('input,textarea') ?? el);
    if (!host || !isTextLikeField(host)) return;
    recentPasteOrDropAt.set(host, Date.now());
    const prevDt = droppingTimers.get(host);
    if (prevDt !== undefined) clearTimeout(prevDt);
    droppingTimers.set(
      host,
      setTimeout(() => {
        if (abortCtrl.signal.aborted) return;
        droppingTimers.delete(host);
        settlePendingReplace(host, false);
      }, 0)
    );
    restorePastedIfUndoSigMatches(host);
    // ProseMirror / Quill 等が drop を preventDefault して insertFromDrop を発火させない場合にも備え、drop 時点で即時追跡
    const text = e.dataTransfer?.getData?.('text/plain') ?? '';
    applyDragPastedState(host, text);
    const dn = normClip(text);
    if (dn.length >= MIN_SECRET_HASH_LEN) recordPastedHash(host, hash(dn));
    if (!text) return;
    const prev = droppedTextByHost.get(host);
    if (prev) clearTimeout(prev.timer);
    const entry = {
      text,
      timer: setTimeout(() => {
        if (abortCtrl.signal.aborted) return;
        if (droppedTextByHost.get(host) === entry) droppedTextByHost.delete(host);
      }, 0),
    };
    droppedTextByHost.set(host, entry);
  }, PASSIVE_CAP);

  document.addEventListener('beforeinput', (e) => {
    const host = resolveCeHost(targetOf(e));
    if (!host || pastingTimers.has(host)) return;
    restorePastedIfUndoSigMatches(host);
    const it = e.inputType || '';
    // ドラッグ＆ドロップ挿入（paste 非発火）も貼付ハッシュとして追跡（Blink では非空選択欄へのドロップが挿入になるため空欄のみ全置換扱い）
    if (it === 'insertFromDrop' && isTextLikeField(host)) {
      settlePendingReplace(host, false);
      const full = isFieldEmpty(host);
      const prevSig = full ? fieldValueSig(host) : null;
      const dropEntry = droppedTextByHost.get(host);
      if (dropEntry) {
        clearTimeout(dropEntry.timer);
        droppedTextByHost.delete(host);
      }
      const ds =
        e.dataTransfer?.getData?.('text/plain') ||
        (typeof e.data === 'string' && e.data ? e.data : '') ||
        (dropEntry?.text ?? '');
      applyDragPastedState(host, ds);
      const dn = normClip(ds);
      const dh = dn.length >= MIN_SECRET_HASH_LEN ? hash(dn) : '';
      if (dh) recordPastedHash(host, dh);
      if (full && !lastDragState?.confirmedSecret && !lastDragState?.hashes?.size && !lastDragState?.overflow) {
        markPendingReplace(host, dh, prevSig);
      }
      return;
    }
    if (droppingTimers.has(host)) return;
    if (!pastedHashes.has(host) || pendingReplace.has(host)) return;
    // insertFromPaste（paste で処理済み）・historyUndo/Redo・formatBold 等の非置換書式操作では退避しない
    if (!REPLACING_INPUT_RE.test(it)) return;
    if (isFullFieldReplace(host)) {
      const insNorm = typeof e.data === 'string' ? normClip(e.data) : '';
      const insHash = insNorm.length >= MIN_SECRET_HASH_LEN ? hash(insNorm) : '';
      const rec = pastedHashes.get(host);
      if (insHash && (rec?.hashes.has(insHash) || secretHashes.has(insHash))) {
        markPendingReplace(host, insHash, fieldValueSig(host));
      } else if ((rec?.hashes.size > 0 || rec?.overflow) && isRecentPasteOrDrop(host)) {
        // 非同期カスタム paste/drop（setTimeout 後の変形挿入・非同期 2 段処理・短尺機密ドロップ）では直前状態を維持
        return;
      } else {
        markPendingReplace(host, '', fieldValueSig(host));
      }
    }
  }, PASSIVE_CAP);

  document.addEventListener('input', (e) => {
    const el = targetOf(e);
    if (!el || el.nodeType !== 1) return;
    // input 中は途中経過の1〜3文字をハッシュ登録せず要素マークのみ行う
    rememberPasswordIfApplicable(el, false);
    if (el.tagName === 'INPUT' && (safeElementType(el) === 'checkbox' || safeElementType(el) === 'radio')) {
      commitElement(el, e);
      return;
    }
    const host = resolveCeHost(el);
    const it = e.inputType || '';
    if (it === 'historyUndo' || it === 'historyRedo') {
      const p = pendingReplace.get(host);
      if (p) { clearTimeout(p.timer); pendingReplace.delete(host); }
      restoreArchivedPasted(host);
    } else {
      settlePendingReplace(host, true);
      restorePastedIfUndoSigMatches(host);
      if (!isFieldEmpty(host)) recentPasteOrDropAt.delete(host);
      if (it === 'insertFromPaste' || it === 'insertFromPasteAsQuotation') {
        const pt = pastingTimers.get(host);
        if (pt !== undefined) { clearTimeout(pt); pastingTimers.delete(host); }
      } else if (it === 'insertFromDrop') {
        const dt = droppingTimers.get(host);
        if (dt !== undefined) { clearTimeout(dt); droppingTimers.delete(host); }
      }
      if (
        !pastingTimers.has(host) &&
        !droppingTimers.has(host) &&
        !pendingReplace.get(host)?.keep &&
        !isRecentPasteOrDrop(host)
      ) {
        clearPastedIfEmpty(host);
      }
    }
    if (!e.isTrusted) untrustedDirty.add(host);
    if (dirty.has(host) && attachedEls.has(host)) return;
    dirty.add(host);
    ensureElementListeners(host);
  }, PASSIVE_CAP);

  document.addEventListener('focusout', (e) => {
    const host = resolveCeHost(targetOf(e));
    if (host && dirty.has(host)) commitElement(host, e);
  }, PASSIVE_CAP);

  // Enter で JS 遷移する前に未確定の入力値を確定し、key_enter を記録する（独自 Undo キー押下時は退避ハッシュも復元）
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'z' || e.key === 'Z' || e.key === 'y' || e.key === 'Y')) {
      const h = resolveCeHost(targetOf(e));
      if (h && pastedHashes.has(h)) restoreArchivedPasted(h);
    }
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    const el = targetOf(e);
    if (!el || el.nodeType !== 1) return;
    scanPasswordInputs(rootsFromEvent(e));
    if (!isEditableField(el)) return;
    if (el.tagName === 'TEXTAREA' && !e.ctrlKey && !e.metaKey) return;
    const host = resolveCeHost(el);
    // 巨大リッチエディタでの通常改行 Enter は毎回の全文 innerText を避け、focusout 確定に委ねる
    if (host.isContentEditable && !e.ctrlKey && !e.metaKey && (host.textContent?.length ?? 0) > 5000) {
      return;
    }
    if (dirty.has(host)) commitElement(host, e);
    const extra = { target: desc(host) };
    if (!e.isTrusted) extra.untrusted = true;
    send('key_enter', extra);
  }, PASSIVE_CAP);

  window.addEventListener('pagehide', () => {
    const active = resolveCeHost(deepActiveElement());
    if (active && dirty.has(active)) commitElement(active, null);
  }, { signal: abortCtrl.signal });

  document.addEventListener('submit', (e) => {
    const extra = { target: desc(targetOf(e)) };
    if (!e.isTrusted) extra.untrusted = true;
    send('submit', extra);
  }, PASSIVE_CAP);

  const rangeContainsSensitive = (sel, selText, outPastedSet = null) => {
    if (!sel || sel.rangeCount === 0) return selText ? 'secret' : false;
    let sawOverflow = false;
    const checkPastedNode = (n) => {
      if (!n || !pastedHashes.has(n)) return false;
      const p = inspectPasted(n, outPastedSet);
      if (p.confirmedSecret) return true;
      if (p.overflow) sawOverflow = true;
      return false;
    };
    const checkDesc = (n) => {
      const r = hasSensitiveDescendant(n, 400, outPastedSet);
      if (r === 'secret') return true;
      if (r === 'overflow') sawOverflow = true;
      return false;
    };
    try {
      const range = sel.getRangeAt(0);
      // Chrome が Shadow DOM 内選択をホスト上で折りたたんだ場合（range.collapsed なのに文字列あり）は安全側でマスク
      if (range.collapsed && selText) return 'secret';
      const common = range.commonAncestorContainer;
      const rootEl =
        common?.nodeType === 9
          ? (document.body ?? document.documentElement)
          : toElementAcrossShadow(common);
      if (!rootEl) return false;
      if (checkPastedNode(rootEl)) return 'secret';
      if (rootEl.tagName !== 'BODY' && rootEl.tagName !== 'HTML' && rootEl.tagName !== 'FORM' && sensitive(rootEl)) {
        return 'secret';
      }
      if (common?.nodeType !== 11 && (rootEl.shadowRoot || rootEl.localName === 'slot') && checkDesc(rootEl)) {
        return 'secret';
      }
      // commonAncestorContainer が ShadowRoot の場合は Shadow 内部を走査し、範囲開始位置から開始する
      const walkRoot = common?.nodeType === 11 ? common : rootEl;
      const sc = range.startContainer;
      const startNode =
        sc?.nodeType === 1 || sc?.nodeType === 11 ? (sc.childNodes[range.startOffset] ?? sc) : sc;
      // assignedSlot 経由で Shadow DOM に入った場合も parentAcrossShadow でライト DOM 側の機密祖先・Shadow ホストまで遡る
      let ancSteps = 0;
      for (
        let a = toElementAcrossShadow(startNode);
        a && a !== rootEl && a !== walkRoot && ancSteps < 64;
        a = parentAcrossShadow(a), ancSteps++
      ) {
        if (checkPastedNode(a)) return 'secret';
        if (a.tagName === 'BODY' || a.tagName === 'HTML' || a.tagName === 'FORM') break;
        if (sensitive(a)) return 'secret';
        if (a.shadowRoot && checkDesc(a)) return 'secret';
      }
      const tw = document.createTreeWalker(walkRoot, 1 /* SHOW_ELEMENT */);
      if (startNode && startNode !== walkRoot) {
        try {
          tw.currentNode = startNode;
          if (startNode.nodeType === 1 && range.intersectsNode(startNode)) {
            if (checkPastedNode(startNode)) return 'secret';
            if (isSensitiveCandidateNode(startNode) && sensitive(startNode)) return 'secret';
            if ((startNode.shadowRoot || startNode.localName === 'slot') && checkDesc(startNode)) return 'secret';
          }
        } catch {}
      }
      let walked = 0;
      let checked = 0;
      while (tw.nextNode()) {
        if (++walked > 2000) return 'secret'; // 範囲走査上限到達時は安全側（マスク）へ倒す
        const node = tw.currentNode;
        try {
          if (range.comparePoint(node, 0) > 0) break;
        } catch {}
        if (!range.intersectsNode(node)) continue;
        if (checkPastedNode(node)) return 'secret';
        if ((node.shadowRoot || node.localName === 'slot') && checkDesc(node)) return 'secret';
        if (!isSensitiveCandidateNode(node)) continue;
        if (++checked > 200) return 'secret';
        if (sensitive(node)) return 'secret';
      }
    } catch {
      return 'secret';
    }
    return sawOverflow ? 'overflow' : false;
  };

  const isTextInputOrTextarea = (el) =>
    Boolean(el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && isTextLikeField(el))));

  const analyzeSelectionOrField = (e, allowDataTransfer = false) => {
    const pathTarget = targetOf(e);
    const active = deepActiveElement();
    const pathRoot = pathTarget?.getRootNode?.();
    const shadowSel =
      pathRoot?.nodeType === 11 && typeof pathRoot.getSelection === 'function' ? pathRoot.getSelection() : null;
    const sel = shadowSel?.rangeCount ? shadowSel : document.getSelection();
    const selText = String(sel ?? '') || String(document.getSelection() ?? '');
    const pathIsField = isTextInputOrTextarea(pathTarget);
    const activeIsField = isTextInputOrTextarea(active);
    const activeHasSelection =
      activeIsField && typeof active.selectionStart === 'number' && active.selectionStart !== active.selectionEnd;
    const fieldEl =
      (pathIsField ? pathTarget : null) ??
      (!allowDataTransfer && activeIsField && (activeHasSelection || !selText) ? active : null);

    const dragTargetInSel = () => {
      if (!sel || !selText || !pathTarget) return false;
      try {
        if (
          pathTarget.nodeType === 1 &&
          pathTarget.getAttribute?.('draggable') === 'true' &&
          typeof sel.containsNode === 'function' &&
          !sel.containsNode(pathTarget, false)
        ) {
          return false;
        }
        if (typeof sel.containsNode === 'function' && sel.containsNode(pathTarget, true)) return true;
        if (sel.rangeCount > 0) {
          const r = sel.getRangeAt(0);
          if (r.collapsed) {
            for (let cur = pathTarget; cur; cur = cur.nodeType === 1 ? parentAcrossShadow(cur) : (cur.parentNode ?? null)) {
              if (cur === sel.anchorNode || cur === r.commonAncestorContainer) return true;
            }
          } else if (r.intersectsNode(pathTarget)) {
            return true;
          }
        }
      } catch {
        return true;
      }
      return false;
    };
    const useSel = !fieldEl && Boolean(sel && (!allowDataTransfer || dragTargetInSel()));
    const hasRange = !!fieldEl && typeof fieldEl.selectionStart === 'number';
    const fieldVal = fieldEl ? String(fieldEl.value ?? '') : '';
    let s = hasRange
      ? fieldVal.substring(fieldEl.selectionStart, fieldEl.selectionEnd)
      : (useSel
          ? selText
          : (fieldEl
              ? (active === fieldEl && selText && fieldVal.includes(selText) ? selText : (allowDataTransfer ? '' : fieldVal))
              : ''));
    if (allowDataTransfer && !s) {
      s = e.dataTransfer?.getData?.('text/plain') ?? '';
    }

    const normalized = normClip(s);
    const h = normalized ? hash(normalized) : '';
    const trackableHash = normalized.length >= MIN_SECRET_HASH_LEN;

    if (fieldEl) {
      settlePendingReplace(fieldEl, false);
      restorePastedIfUndoSigMatches(fieldEl);
      const labelInfo = collectLabelInfo(fieldEl, 400);
      const isSensField = sensitive(fieldEl, labelInfo);
      const fieldPastedOut = new Set();
      const fieldPasted = inspectPasted(fieldEl, fieldPastedOut);
      if (isSensField || fieldPasted.confirmedSecret || fieldPasted.overflow) {
        const propagate = isSensField || fieldPasted.confirmedSecret;
        return {
          targetEl: fieldEl,
          labelInfo,
          normalized,
          h,
          trackableHash,
          masked: true,
          propagate,
          overflowOnly: !propagate,
          pastedOut: fieldPastedOut,
        };
      }
    }

    const copyTarget = fieldEl ?? (useSel && sel.anchorNode ? sel.anchorNode : pathTarget);
    const copyTargetEl = toElementAcrossShadow(copyTarget);
    const copyHost = resolveCeHost(copyTargetEl);
    const hostInfo = copyHost ? collectLabelInfo(copyHost, 400) : { display: [], senseTexts: [] };
    const focusEl = useSel ? toElementAcrossShadow(sel.focusNode) : null;
    const pastedOut = new Set();
    const pastedSource = fieldEl ?? (copyHost && isTextLikeField(copyHost) ? copyHost : null);
    if (pastedSource) {
      settlePendingReplace(pastedSource, false);
      restorePastedIfUndoSigMatches(pastedSource);
    }
    const pastedMain = pastedSource ? inspectPasted(pastedSource, pastedOut) : { confirmedSecret: false, overflow: false };
    const focusHost = resolveCeHost(focusEl);
    if (focusHost && focusHost !== pastedSource && isTextLikeField(focusHost)) {
      settlePendingReplace(focusHost, false);
      restorePastedIfUndoSigMatches(focusHost);
    }
    const pastedFocus =
      focusHost && focusHost !== pastedSource && isTextLikeField(focusHost)
        ? inspectPasted(focusHost, pastedOut)
        : { confirmedSecret: false, overflow: false };
    const confirmedSensCopy =
      sensitive(copyHost, hostInfo) ||
      pastedMain.confirmedSecret ||
      pastedFocus.confirmedSecret ||
      isNodeOrAncestorSensitive(copyTargetEl, 4) ||
      (pathTarget !== copyTargetEl && isNodeOrAncestorSensitive(pathTarget, 4)) ||
      (focusEl && focusEl !== copyTargetEl && isNodeOrAncestorSensitive(focusEl, 4)) ||
      (!fieldEl && useSel && SENSITIVE_LABEL_RE.test(selText)) ||
      (trackableHash && secretHashes.has(h));
    let rangeHit = false;
    let rangeOverflowOnly = false;
    if (!confirmedSensCopy && !fieldEl && useSel) {
      const rRes = rangeContainsSensitive(sel, selText, pastedOut);
      rangeHit = rRes === 'secret';
      rangeOverflowOnly = rRes === 'overflow';
    } else if (
      !confirmedSensCopy &&
      !fieldEl &&
      !useSel &&
      allowDataTransfer &&
      copyTargetEl &&
      copyTargetEl.tagName !== 'BODY' &&
      copyTargetEl.tagName !== 'HTML'
    ) {
      const dRes = hasSensitiveDescendant(copyTargetEl, 400, pastedOut, 'overflow');
      rangeHit = dRes === 'secret';
      rangeOverflowOnly = dRes === 'overflow';
    }
    const overflowOnly = !confirmedSensCopy && !rangeHit && (pastedMain.overflow || pastedFocus.overflow || rangeOverflowOnly);
    const masked = confirmedSensCopy || rangeHit || overflowOnly;
    return {
      targetEl: copyHost,
      labelInfo: hostInfo,
      normalized,
      h,
      trackableHash,
      masked,
      propagate: confirmedSensCopy || rangeHit,
      overflowOnly,
      pastedOut,
    };
  };

  const handleCopyOrCut = (evType) => (e) => {
    const res = analyzeSelectionOrField(e, false);
    lastCopy = res.propagate || res.pastedOut.size > 0 ? { e, secret: res.propagate, hashes: res.pastedOut } : null;
    const untrustedExtra = !e.isTrusted ? { untrusted: true } : {};
    if (res.masked) {
      if (res.propagate && res.trackableHash) addSecretHash(res.h, res.normalized.length);
      return send(evType, {
        target: desc(res.targetEl, { labelInfo: res.labelInfo, isSensitive: true }),
        masked: true,
        ...untrustedExtra,
        ...(res.propagate && res.trackableHash ? { _sh: res.h } : {}),
      });
    }
    const clipId = res.h || hash('');
    send(evType, {
      target: desc(res.targetEl, { labelInfo: res.labelInfo, isSensitive: false }),
      clip: { id: clipId, preview: cut(res.normalized, 40), len: res.normalized.length },
      ...untrustedExtra,
      ...(res.pastedOut.size ? { _ph: Array.from(res.pastedOut) } : {}),
    });
  };

  // ページ側 copy/cut ハンドラが clipboardData.setData() で加工した文字列も window バブル相で秘密ハッシュへ同期
  const syncCustomClip = (e) => {
    if (lastCopy?.e !== e) return;
    const { secret, hashes } = lastCopy;
    lastCopy = null;
    const n = normClip(e.clipboardData?.getData?.('text/plain') ?? '');
    if (n.length < MIN_SECRET_HASH_LEN) return;
    const h = hash(n);
    if (secret) addSecretHash(h, n.length, true);
    else if (hashes.size > 0) send('_secret', { _sh: h, _ph: Array.from(hashes) });
  };

  document.addEventListener('copy', handleCopyOrCut('copy'), PASSIVE_CAP);
  document.addEventListener('cut', handleCopyOrCut('cut'), PASSIVE_CAP);
  window.addEventListener('copy', syncCustomClip, PASSIVE_OPT);
  window.addEventListener('cut', syncCustomClip, PASSIVE_OPT);

  // ドラッグ元の機密性・貼付ハッシュをドロップ先（他タブ含む）へ引き継ぐ（ログイベント自体は出さない）
  document.addEventListener('dragstart', (e) => {
    if (dragEndTimer !== null) { clearTimeout(dragEndTimer); dragEndTimer = null; }
    const res = analyzeSelectionOrField(e, true);
    if (res.propagate && res.trackableHash) {
      addSecretHash(res.h, res.normalized.length, true);
    } else if (res.pastedOut.size > 0 && res.trackableHash) {
      // 他タブ由来貼付の途中部分ドラッグも Node 側の既知秘密と照合して別タブドロップへ伝播
      send('_secret', { _sh: res.h, _ph: Array.from(res.pastedOut) });
    }
    lastDragState =
      res.propagate || res.pastedOut.size > 0 || res.overflowOnly
        ? {
            hashes: new Set(res.pastedOut),
            overflow: res.overflowOnly,
            confirmedSecret: res.propagate,
            at: Date.now(),
          }
        : null;
  }, PASSIVE_CAP);

  // 要素側・document 委譲バブル dragstart で dataTransfer.setData('text/plain', ...) される機密文字列も window バブル相で同期
  window.addEventListener('dragstart', (e) => {
    if (e.defaultPrevented) {
      lastDragState = null;
      return;
    }
    if (!lastDragState) return;
    const ds = e.dataTransfer?.getData?.('text/plain') ?? '';
    const dn = normClip(ds);
    if (dn.length < MIN_SECRET_HASH_LEN) return;
    const dh = hash(dn);
    if (lastDragState.confirmedSecret) {
      addSecretHash(dh, dn.length, true);
    } else if (lastDragState.hashes.size > 0) {
      send('_secret', { _sh: dh, _ph: Array.from(lastDragState.hashes) });
    }
  }, PASSIVE_OPT);

  document.addEventListener('dragend', () => {
    if (dragEndTimer !== null) clearTimeout(dragEndTimer);
    dragEndTimer = setTimeout(() => {
      dragEndTimer = null;
      lastDragState = null;
    }, 0);
  }, PASSIVE_CAP);

  document.addEventListener('paste', (e) => {
    const raw = targetOf(e);
    const el = toElementAcrossShadow(raw);
    const host = el?.isContentEditable
      ? resolveCeHost(el)
      : (el?.closest?.(`input,textarea`) ?? el);
    const s = e.clipboardData?.getData('text/plain') ?? '';
    const normalized = normClip(s);
    const h = normalized ? hash(normalized) : '';
    const trackableHash = normalized.length >= MIN_SECRET_HASH_LEN;
    if (host && isTextLikeField(host)) {
      settlePendingReplace(host, false);
      restorePastedIfUndoSigMatches(host);
      recentPasteOrDropAt.set(host, Date.now());
      const full = isFullFieldReplace(host);
      const prevSig = full ? fieldValueSig(host) : null;
      if (trackableHash) recordPastedHash(host, h);
      if (full) markPendingReplace(host, trackableHash ? h : '', prevSig);
      const prevT = pastingTimers.get(host);
      if (prevT !== undefined) clearTimeout(prevT);
      pastingTimers.set(
        host,
        setTimeout(() => {
          if (abortCtrl.signal.aborted) return;
          pastingTimers.delete(host);
          settlePendingReplace(host, false);
        }, 0)
      );
    }
    const hostInfo = host ? collectLabelInfo(host, 400) : { display: [], senseTexts: [] };
    const untrustedExtra = !e.isTrusted ? { untrusted: true } : {};

    if (
      sensitive(host, hostInfo) ||
      isNodeOrAncestorSensitive(el, 4) ||
      (trackableHash && secretHashes.has(h))
    ) {
      if (trackableHash) addSecretHash(h, normalized.length);
      return send('paste', {
        target: desc(host, { labelInfo: hostInfo, isSensitive: true }),
        masked: true,
        ...untrustedExtra,
        ...(trackableHash ? { _sh: h } : {}),
      });
    }
    const clipId = h || hash('');
    send('paste', {
      target: desc(host, { labelInfo: hostInfo, isSensitive: false }),
      clip: { id: clipId, preview: cut(normalized, 40), len: normalized.length },
      ...untrustedExtra,
    });
  }, PASSIVE_CAP);

  if (isTop) {
    let lastActivatedAt = 0;
    const activated = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastActivatedAt < 200) return;
      lastActivatedAt = now;
      send('tab_activated');
    };
    document.addEventListener('visibilitychange', activated, PASSIVE_OPT);
    window.addEventListener('focus', activated, PASSIVE_OPT);

    // タイトル監視: <title> 単体のみ文字変化監視、<head>/<html> は childList のみ（subtree なし）
    // loading 中に注入された場合は DOMContentLoaded で初期タイトルを送出（nav 時点の空タイトル取りこぼし対策）
    let lastTitle = '';
    let observedTitleEl = null;
    let observedHeadEl = null;

    const checkTitle = () => {
      if (document.title && document.title !== lastTitle) {
        lastTitle = document.title;
        send('title_changed');
      }
    };

    let observedDocEl = null;
    const titleObserver = new MutationObserver(checkTitle);
    const headObserver = new MutationObserver(() => bindTitleElement());
    const docElObserver = new MutationObserver(() => bindHead());
    const docRootObserver = new MutationObserver(() => bindDocEl());
    activeObservers.push(titleObserver, headObserver, docElObserver, docRootObserver);

    const bindTitleElement = () => {
      const t = document.head?.querySelector('title') ?? document.querySelector('title');
      if (t === observedTitleEl) {
        checkTitle();
        return;
      }
      titleObserver.disconnect();
      observedTitleEl = t;
      if (t) {
        titleObserver.observe(t, { childList: true, characterData: true, subtree: true });
      }
      checkTitle();
    };

    const bindHead = () => {
      const h = document.head;
      if (h !== observedHeadEl) {
        headObserver.disconnect();
        observedHeadEl = h;
        if (h) headObserver.observe(h, { childList: true });
      }
      bindTitleElement();
    };

    const bindDocEl = () => {
      const de = document.documentElement;
      if (de !== observedDocEl) {
        docElObserver.disconnect();
        observedDocEl = de;
        if (de) docElObserver.observe(de, { childList: true });
      }
      bindHead();
    };

    const watchTitle = (wasLoading) => {
      if (!wasLoading) lastTitle = document.title;
      docRootObserver.observe(document, { childList: true });
      bindDocEl();
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => watchTitle(true), { once: true, signal: abortCtrl.signal });
    } else {
      watchTitle(false);
    }
  }
}

// === Node 側（信頼境界） ===
const t0Wall = Date.now();
const t0Mono = performance.now();
let seq = 0;
let nextTabId = 0;
const tabIds = new Map();       // targetId -> 連番
const announcedTabs = new Set(); // session_start または tab_created を出力済みの tab 番号
const tabOf = (targetId) => {
  if (!tabIds.has(targetId)) tabIds.set(targetId, ++nextTabId);
  return tabIds.get(targetId);
};

// URL 整形（クエリ値・フラグメント［ハッシュルート除く］・data:/blob: ペイロードを除去し 300 字上限）
const cleanUrl = (u) => {
  const raw = String(u ?? '');
  if (!raw) return '';
  try {
    const x = new URL(raw);
    if (x.protocol === 'http:' || x.protocol === 'https:') {
      const hashRoute = x.hash?.startsWith('#/') ? x.hash.split('?')[0] : '';
      return (x.origin + x.pathname + hashRoute).slice(0, 300);
    }
    if (x.protocol === 'data:') {
      const m = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)/i.exec(raw);
      return m ? `data:${m[1].toLowerCase()}` : 'data:';
    }
    if (x.protocol === 'blob:') {
      if (x.origin && x.origin !== 'null' && /^https?:\/\//i.test(x.origin)) {
        return `blob:${x.origin}`.slice(0, 300);
      }
      return 'blob:';
    }
    return raw.split(/[?#]/)[0].slice(0, 300);
  } catch {
    return raw.split(/[?#]/)[0].slice(0, 300);
  }
};

const EMAIL_RE = /[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,24}/gi;
const redactEmailBounded = (v, max) => {
  if (typeof v !== 'string') return '';
  const limit = max + 320;
  const sliced = v.length > limit;
  let s = sliced ? v.slice(0, limit) : v;
  if (sliced) {
    // 境界で途切れたメールアドレス断片のみ除去（直前の日本語本文は温存）
    s = s.replace(/[A-Za-z0-9._%+-]*@[A-Za-z0-9.-]*$/, '[REDACTED_EMAIL]');
  }
  return s.replace(EMAIL_RE, '[REDACTED_EMAIL]').slice(0, max);
};

const SAFE_QUERY_KEY_RE = /^[A-Za-z0-9_.\[\]-]{1,40}$/;
const queryInfo = (u) => {
  try {
    const x = new URL(u);
    const keys = [];
    const seen = new Set();
    // ?<token> 形式の単独トークン漏えいを防ぐため、「=」を伴う識別子キーのみ抽出
    const rawSearch = x.search.startsWith('?') ? x.search.slice(1) : '';
    for (const part of rawSearch.split('&')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const rhs = part.slice(eq + 1);
      // ?<base64token>== や長大な値なしトークンをキー扱いしない
      if (/^=+$/.test(rhs) || (rhs === '' && eq >= 16)) continue;
      let decoded;
      try {
        decoded = decodeURIComponent(part.slice(0, eq).replace(/\+/g, ' '));
      } catch {
        continue;
      }
      if (!SAFE_QUERY_KEY_RE.test(decoded)) continue;
      if (!seen.has(decoded)) {
        seen.add(decoded);
        keys.push(decoded);
        if (keys.length >= 20) break;
      }
    }
    return { raw: x.search, keys };
  } catch {
    return { raw: '', keys: [] };
  }
};

// 単一 FD で同期書き込み（接続成功後にオープンして 0 バイト残骸を防ぎ、I/O 失敗時は安全終了）
let outFd = null;
let fdClosed = false;
let wroteAny = false;
let stopping = false;
let sessionStarted = false;
const preStartBuffer = [];
let preStartOverflowWarned = false;
const MAX_PRE_START_BUFFER = 200;

const openOutFile = () => {
  const outDir = path.dirname(outFile);
  if (outDir && outDir !== '.') fs.mkdirSync(outDir, { recursive: true });
  outFd = fs.openSync(outFile, 'a', 0o600);
};
const closeOutFd = () => {
  if (fdClosed || outFd === null) return;
  fdClosed = true;
  try { fs.closeSync(outFd); } catch {}
  if (!wroteAny) {
    try {
      const st = fs.statSync(outFile);
      if (st.size === 0) fs.unlinkSync(outFile);
    } catch {}
  }
};
const writeRaw = (ev, explicitT) => {
  if (fdClosed || outFd === null) return;
  try {
    const t = explicitT !== undefined ? explicitT : Math.max(0, Math.round(performance.now() - t0Mono));
    fs.writeSync(outFd, JSON.stringify({ ...ev, seq: ++seq, t }) + '\n');
    wroteAny = true;
  } catch (e) {
    console.error(`[recorder] ログ書き込みに失敗したため終了します: ${e.message}`);
    stopping = true;
    closeOutFd();
    process.exit(1);
  }
};
const emitEvent = (ev) => {
  if (!sessionStarted && ev.type !== 'session_start' && ev.type !== 'session_end') {
    if (preStartBuffer.length < MAX_PRE_START_BUFFER) {
      preStartBuffer.push({ ev, t: Math.max(0, Math.round(performance.now() - t0Mono)) });
    } else if (!preStartOverflowWarned) {
      preStartOverflowWarned = true;
      console.error('[recorder] 起動中バッファが上限に達したため一部イベントを破棄しました');
    }
    return;
  }
  writeRaw(ev);
};

// ページ側からのイベントを厳格にサニタイズ（ログ偽造・フィールド上書き防止）
const globalSecretHashes = new Set();
const MAX_GLOBAL_SECRET_HASHES = 10000;
const addGlobalSecretHash = (h) => {
  if (!h) return;
  if (globalSecretHashes.size >= MAX_GLOBAL_SECRET_HASHES && !globalSecretHashes.has(h)) {
    const oldest = globalSecretHashes.values().next().value;
    if (oldest !== undefined) globalSecretHashes.delete(oldest);
  }
  globalSecretHashes.add(h);
};

const hashClipNode = (s) => {
  const t = String(s ?? '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();
  let h = 5381;
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, '0');
};
const ALLOWED_PAGE_TYPES = new Set([
  'click', 'input_commit', 'submit', 'copy', 'cut', 'paste', 'key_enter', 'tab_activated', 'title_changed',
]);
const sanitizeStr = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const sanitizeTitle = (v, max = 200) => redactEmailBounded(v, max);
const isHex8 = (v) => typeof v === 'string' && /^[0-9a-f]{8}$/.test(v);
const nonNegInt = (v, cap = 1e6) =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), cap) : undefined;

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
  const row = nonNegInt(t.row, 1e6);
  if (row !== undefined && row > 0) out.row = row;
  return Object.keys(out).length ? out : undefined;
};
const sanitizeClip = (c) => {
  if (!c || typeof c !== 'object') return undefined;
  if (!isHex8(c.id)) return undefined;
  return {
    id: c.id,
    preview: sanitizeStr(c.preview, 40) ?? '',
    len: nonNegInt(c.len, 1e6) ?? 0,
  };
};
const sanitizePageEvent = (raw) => {
  if (!raw || typeof raw !== 'object' || !ALLOWED_PAGE_TYPES.has(raw.type)) return null;
  if (raw.masked === true && isHex8(raw._sh)) {
    addGlobalSecretHash(raw._sh);
  }
  const out = {
    type: raw.type,
    url: cleanUrl(sanitizeStr(raw.url, 300) ?? ''),
    title: sanitizeTitle(raw.title, 200),
  };
  const target = sanitizeTarget(raw.target);
  if (target) out.target = target;
  if (out.target?.text) {
    const trimmedText = out.target.text.trim();
    const rawTextHash = isHex8(raw.target?._th) ? raw.target._th : '';
    const textHitSecret =
      (rawTextHash && globalSecretHashes.has(rawTextHash)) ||
      (trimmedText.length >= 4 && globalSecretHashes.has(hashClipNode(trimmedText)));
    if (raw.masked === true || textHitSecret) {
      delete out.target.text;
      // 非編集要素で他タブ由来の機密テキストに一致した場合は title 由来 name も連動して抑止
      if (textHitSecret) delete out.target.name;
    }
  }
  if (out.target?.name) {
    const trimmedName = out.target.name.trim();
    const rawNameHash = isHex8(raw.target?._nh) ? raw.target._nh : '';
    if (
      (rawNameHash && globalSecretHashes.has(rawNameHash)) ||
      (trimmedName.length >= 4 && globalSecretHashes.has(hashClipNode(trimmedName)))
    ) {
      delete out.target.name;
    }
  }
  if (raw.untrusted === true && raw.type !== 'tab_activated' && raw.type !== 'title_changed') {
    out.untrusted = true;
  }
  const pastedHitSecret =
    Array.isArray(raw._ph) &&
    raw._ph.slice(0, 16).some((ph) => isHex8(ph) && globalSecretHashes.has(ph));
  if (raw.type === 'click') {
    const det = nonNegInt(raw.detail, 10);
    if (det !== undefined) out.detail = det;
    if (raw.implicit === true) out.implicit = true;
  } else if (raw.type === 'input_commit') {
    const rawStr = sanitizeStr(raw.value, 200) ?? '';
    const fullHashMatch = !raw.masked && isHex8(raw._vh) && globalSecretHashes.has(raw._vh);
    const shortHashMatch = !raw.masked && rawStr.length > 0 && globalSecretHashes.has(hashClipNode(rawStr));
    out.masked = Boolean(raw.masked) || fullHashMatch || shortHashMatch || pastedHitSecret;
    if (out.masked) {
      const isNonTextControl = out.target?.tag === 'select' || typeof raw.checked === 'boolean';
      if (!isNonTextControl && (fullHashMatch || shortHashMatch || pastedHitSecret)) {
        if (isHex8(raw._vh)) addGlobalSecretHash(raw._vh);
        else if (rawStr.trim().length >= 4) addGlobalSecretHash(hashClipNode(rawStr));
      }
      if (out.target) delete out.target.text;
    }
    out.value = out.masked ? null : rawStr;
    if (!out.masked) out.len = nonNegInt(raw.len, 1e6) ?? 0;
    if (!out.masked && raw.truncated === true) out.truncated = true;
    if (typeof raw.checked === 'boolean') out.checked = raw.checked;
    if (!out.masked && typeof raw.selected_text === 'string') out.selected_text = raw.selected_text.slice(0, 120);
  } else if (raw.type === 'copy' || raw.type === 'cut' || raw.type === 'paste') {
    const clip = sanitizeClip(raw.clip);
    const clipHitSecret = Boolean(clip && globalSecretHashes.has(clip.id));
    const copyPastedSecret = (raw.type === 'copy' || raw.type === 'cut') && pastedHitSecret;
    if (raw.masked === true || clipHitSecret || copyPastedSecret) {
      out.masked = true;
      if (copyPastedSecret && clip && clip.len >= 4) {
        addGlobalSecretHash(clip.id);
      }
      if (out.target) {
        delete out.target.text;
        if (
          (clipHitSecret || copyPastedSecret) &&
          raw.type !== 'paste' &&
          out.target.tag !== 'input' &&
          out.target.tag !== 'textarea' &&
          out.target.tag !== 'select'
        ) {
          delete out.target.name;
        }
      }
    } else if (clip) {
      out.clip = clip;
    }
  }
  return out;
};

// タブごと・種別別（title_changed 独立）トークンバケット（ログ仕様を汚さず stderr 通知も間隔制限）
const rateBuckets = new Map(); // tab -> { main: bucket, title: bucket }
const takeToken = (tab, kind) => {
  const now = performance.now();
  let pair = rateBuckets.get(tab);
  if (!pair) {
    pair = {
      main: { tokens: 100, cap: 100, rate: 50, last: now, lastWarnAt: -Infinity },
      title: { tokens: 20, cap: 20, rate: 10, last: now, lastWarnAt: -Infinity },
    };
    rateBuckets.set(tab, pair);
  }
  const b = kind === 'title' ? pair.title : pair.main;
  b.tokens = Math.min(b.cap, b.tokens + ((now - b.last) / 1000) * b.rate);
  b.last = now;
  if (b.tokens >= 1) {
    b.tokens -= 1;
    return true;
  }
  if (now - b.lastWarnAt > 5000) {
    b.lastWarnAt = now;
    console.error(`[recorder] tab=${tab} (${kind}) のイベント頻度が上限を超えたため一部を間引きました`);
  }
  return false;
};

// === 生 CDP クライアント（単一 WebSocket・flatten セッション多重化） ===
const createCdpClient = (ws) => {
  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();

  const on = (method, fn) => {
    let set = listeners.get(method);
    if (!set) {
      set = new Set();
      listeners.set(method, set);
    }
    set.add(fn);
  };

  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
      else p.resolve(msg.result ?? {});
      return;
    }
    const set = listeners.get(msg.method);
    if (set) {
      for (const fn of set) {
        try {
          fn(msg.params ?? {}, msg.sessionId);
        } catch {}
      }
    }
  });

  const rejectAll = (reason) => {
    for (const [id, p] of pending) {
      pending.delete(id);
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
  };
  const rejectSession = (sid) => {
    for (const [id, p] of pending) {
      if (p.sessionId !== sid) continue;
      pending.delete(id);
      clearTimeout(p.timer);
      p.reject(new Error('Session closed'));
    }
  };
  ws.addEventListener('close', () => rejectAll('browser_disconnected'));
  ws.addEventListener('error', () => rejectAll('ws_error'));

  const send = (method, params = {}, sessionId = undefined, timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) {
        reject(new Error('WebSocket is not open'));
        return;
      }
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, sessionId });
      try {
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (e) {
        pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });

  return { send, on, rejectSession, close: () => { try { ws.close(); } catch {} } };
};

const mapLimit = async (items, limit, fn) => {
  const results = new Array(items.length);
  let idx = 0;
  const worker = async () => {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await fn(items[cur], cur);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

const WS_ABORT_ERR_RE = /WebSocket is not open|ws_error|browser_disconnected/i;
const TRANSIENT_CDP_ERR_RE =
  /No frame|detached|not found|No target with given id|Target closed|Session closed|Execution context was destroyed|Cannot find context|navigated or closed|WebSocket is not open|ws_error|browser_disconnected/i;

// CDP セッション単位の隔離ワールド名・バインディング名（再アタッチ・bfcache 復元時の旧ワールドからの二重記録を防止）
const sessionNonce = crypto.randomBytes(8).toString('hex');
const hookFnStr = hook.toString();
const allowHostsJson = JSON.stringify(effectiveAllowHosts);
const makeSessionHook = (sessionId) => {
  const sidTag = crypto.createHash('sha256').update(`${sessionNonce}:${sessionId}`).digest('hex').slice(0, 12);
  const worldName = `__chrome_rec_iso_${sidTag}`;
  const bindingName = `__chrome_rec_bind_${sidTag}`;
  const hookSource = `(${hookFnStr})(${allowHostsJson}, ${JSON.stringify(bindingName)});`;
  return { worldName, bindingName, hookSource };
};

const ws = await connectBrowserWs(endpoint).catch((e) => {
  console.error(`エラー: ${e.message}`);
  process.exit(1);
});
try {
  openOutFile();
} catch (e) {
  try { ws.close(); } catch {}
  console.error(`エラー: 出力ファイルを開けません: ${e.message}`);
  process.exit(1);
}
const cdp = createCdpClient(ws);

// 終了ハンドラは接続直後に登録（起動中の切断・Ctrl+C でも安全終了し session_start 前に壊れたログを書かない）
const stop = (reason = 'signal', exitCode = 0) => {
  if (stopping) {
    if (exitCode !== 0) process.exit(exitCode);
    return;
  }
  stopping = true;
  if (sessionStarted) {
    writeRaw({ type: 'session_end', reason });
  }
  closeOutFd();
  cdp.close();
  process.exit(exitCode);
};
ws.addEventListener('close', () => {
  if (!stopping) {
    stopping = true;
    if (sessionStarted) {
      writeRaw({ type: 'session_end', reason: 'browser_disconnected' });
    }
    closeOutFd();
    process.exit(sessionStarted ? 0 : 1);
  }
});
process.on('SIGINT', () => stop('SIGINT', 0));
process.on('SIGTERM', () => stop('SIGTERM', 0));
process.on('SIGHUP', () => stop('signal', 0));
process.on('SIGBREAK', () => stop('signal', 0));
process.on('unhandledRejection', (err) => {
  console.error(`[recorder] 未捕捉の拒否が発生しました: ${err?.message ?? err}`);
  stop('signal', 1);
});
process.on('uncaughtException', (err) => {
  console.error(`[recorder] 未捕捉の例外が発生しました: ${err?.message ?? err}`);
  stop('signal', 1);
});

// 状態管理
const pages = new Map();        // targetId -> page state
const sessions = new Map();     // sessionId -> session state (parentSessionId + childSessionIds 階層管理)
const lastNavByTab = new Map(); // tab -> { rawUrl, clean, queryRaw, title, at }
const navQueueByTab = new Map(); // tab -> { running, inFlightUrl, latestRawUrl }

const isRecordablePageTarget = (info) => Boolean(info && info.type === 'page' && !info.subtype);

const clearPageRetryTimer = (page) => {
  if (page.retryTimer !== null) {
    clearTimeout(page.retryTimer);
    page.retryTimer = null;
  }
};

const getOrCreatePage = (targetInfo) => {
  let p = pages.get(targetInfo.targetId);
  if (!p) {
    p = {
      targetId: targetInfo.targetId,
      url: targetInfo.url ?? '',
      infoAttached: Boolean(targetInfo.attached),
      attached: false,
      attaching: false,
      epoch: 0,
      retries: 0,
      commitRetries: 0,
      lastFailUrl: '',
      lastFailAt: 0,
      retryTimer: null,
      detachedRecovery: false,
      sessionId: null,
      childSessions: new Set(),
    };
    pages.set(targetInfo.targetId, p);
  } else {
    if (typeof targetInfo.url === 'string') p.url = targetInfo.url;
    if (typeof targetInfo.attached === 'boolean') p.infoAttached = targetInfo.attached;
  }
  return p;
};

// 隔離ワールドのみからタイトルを読む（最新コンテキストを優先・メインワールド非接触・クエリ漏れ防止のためフォールバックなし）
const readSessionTitle = async (page, expectedSid) => {
  const sid = expectedSid ?? page.sessionId;
  if (!sid) return '';
  const s = sessions.get(sid);
  if (!s) return '';
  let isoCtxId;
  for (const [cid, ctx] of s.contexts) {
    if (!ctx.isDefault && ctx.name === s.worldName && (!s.mainFrameId || ctx.frameId === s.mainFrameId)) {
      isoCtxId = cid;
    }
  }
  if (isoCtxId === undefined) return '';
  try {
    const res = await cdp.send(
      'Runtime.evaluate',
      { expression: 'document.title', returnByValue: true, silent: true, contextId: isoCtxId },
      sid,
      1500
    );
    if (typeof res?.result?.value === 'string') return sanitizeTitle(res.result.value, 200);
  } catch {}
  return '';
};

const cleanupSessionRecursive = (sid) => {
  cdp.rejectSession(sid);
  const s = sessions.get(sid);
  if (!s) return;
  sessions.delete(sid);
  const page = pages.get(s.pageTargetId);
  if (page) {
    page.childSessions.delete(sid);
    if (page.sessionId === sid) {
      page.sessionId = null;
      page.attached = false;
    }
  }
  if (s.parentSessionId) {
    const parent = sessions.get(s.parentSessionId);
    if (parent) parent.childSessionIds.delete(sid);
  }
  for (const childSid of Array.from(s.childSessionIds)) {
    cleanupSessionRecursive(childSid);
  }
};

const detachSessionTree = (page) => {
  page.epoch += 1; // 進行中の attachPageTarget / setupSession を無効化（attaching フラグは上書きしない）
  clearPageRetryTimer(page);
  page.detachedRecovery = false;
  page.retries = 0;
  page.commitRetries = 0;
  page.lastFailUrl = '';
  page.lastFailAt = 0;
  const rootSid = page.sessionId;
  page.sessionId = null;
  page.attached = false;
  if (rootSid) {
    cleanupSessionRecursive(rootSid);
    cdp.send('Target.detachFromTarget', { sessionId: rootSid }, undefined, 2000).catch(() => {});
  }
  for (const leftoverSid of Array.from(page.childSessions)) {
    cleanupSessionRecursive(leftoverSid);
  }
  page.childSessions.clear();
};

const scheduleTopNav = (pageTargetId, rawUrl) => {
  const page = pages.get(pageTargetId);
  if (!page || !isAllowedUrl(rawUrl) || stopping) return;
  const tab = tabOf(pageTargetId);
  if (!announcedTabs.has(tab)) {
    announcedTabs.add(tab);
    emitEvent({ type: 'tab_created', tab, url: cleanUrl(rawUrl) });
  }

  let q = navQueueByTab.get(tab);
  if (!q) {
    q = { running: false, inFlightUrl: null, latestRawUrl: null };
    navQueueByTab.set(tab, q);
  }
  if (q.running) {
    const compareUrl = q.latestRawUrl ?? q.inFlightUrl;
    if (compareUrl === rawUrl) return;
    q.latestRawUrl = rawUrl;
    return;
  }

  const prev = lastNavByTab.get(tab);
  if (prev && prev.rawUrl === rawUrl && prev.title && performance.now() - prev.at < 1500) return;

  q.latestRawUrl = rawUrl;
  q.running = true;
  (async () => {
    try {
      while (q.latestRawUrl && !stopping) {
        const curUrl = q.latestRawUrl;
        q.latestRawUrl = null;
        q.inFlightUrl = curUrl;
        const p = pages.get(pageTargetId);
        if (!p || !p.attached || !isAllowedUrl(curUrl) || !isAllowedUrl(p.url)) continue;
        const expectedSid = p.sessionId;
        const expectedEpoch = p.epoch;
        const title = await readSessionTitle(p, expectedSid);
        // await 後にページ生存・セッション・世代・許可状態を厳格再検証（許可外遷移・閉鎖後の出力を防止）
        if (
          stopping ||
          pages.get(pageTargetId) !== p ||
          !p.attached ||
          p.sessionId !== expectedSid ||
          p.epoch !== expectedEpoch ||
          !isAllowedUrl(p.url) ||
          !isAllowedUrl(curUrl)
        ) {
          continue;
        }
        const curClean = cleanUrl(curUrl);
        const qi = queryInfo(curUrl);
        const tNow = performance.now();
        const prevNav = lastNavByTab.get(tab);
        if (prevNav && prevNav.rawUrl === curUrl && tNow - prevNav.at < 1500) {
          if (title && !prevNav.title) {
            prevNav.title = title;
            emitEvent({ type: 'title_changed', tab, frame: 0, url: curClean, title });
          }
          continue;
        }
        const queryChanged = !!prevNav && prevNav.clean === curClean && prevNav.queryRaw !== qi.raw;
        lastNavByTab.set(tab, { rawUrl: curUrl, clean: curClean, queryRaw: qi.raw, title, at: tNow });
        emitEvent({
          type: 'nav',
          tab,
          url: curClean,
          title,
          ...(qi.keys.length ? { query_keys: qi.keys } : {}),
          ...(queryChanged ? { query_changed: true } : {}),
        });
      }
    } catch {} finally {
      q.inFlightUrl = null;
      q.running = false;
    }
  })();
};

const collectFramesFromTree = (node, out = []) => {
  if (!node?.frame) return out;
  out.push(node.frame);
  if (Array.isArray(node.childFrames)) {
    for (const child of node.childFrames) collectFramesFromTree(child, out);
  }
  return out;
};

const setupSession = async (sessionId, pageTargetId, isOopif, parentSessionId, expectedEpoch, reportFailureOnCatch = false, oopifUrl = '') => {
  const { worldName, bindingName, hookSource } = makeSessionHook(sessionId);
  const s = {
    sessionId,
    pageTargetId,
    isOopif,
    parentSessionId,
    childSessionIds: new Set(),
    mainFrameId: null,
    frames: new Map(),
    contexts: new Map(),
    worldName,
    bindingName,
    hookSource,
  };
  sessions.set(sessionId, s);
  if (parentSessionId) {
    const parent = sessions.get(parentSessionId);
    if (parent) parent.childSessionIds.add(sessionId);
  }

  const stillValid = () => {
    if (stopping || !sessions.has(sessionId)) return false;
    const p = pages.get(pageTargetId);
    return Boolean(p && p.epoch === expectedEpoch && isAllowedUrl(p.url));
  };

  try {
    await cdp.send('Page.enable', {}, sessionId, 3000);
    if (!stillValid()) return { status: 'failed', reported: false };

    // 初期フレームツリーと mainFrameId をフック注入より前に確定
    const treeRes = await cdp.send('Page.getFrameTree', {}, sessionId, 3000);
    if (!stillValid()) return { status: 'failed', reported: false };
    const allFrames = treeRes?.frameTree?.frame ? collectFramesFromTree(treeRes.frameTree) : [];
    if (treeRes?.frameTree?.frame) {
      const rf = treeRes.frameTree.frame;
      const rootFrameUrl = (rf.url || '') + (rf.urlFragment || '');
      // 接続エラーページ（chrome-error://）は unreachableUrl で許可判定し、許可ホストなら再読込復帰を待てるようセッション維持
      const effectiveRootUrl =
        rootFrameUrl.startsWith('chrome-error:') && rf.unreachableUrl ? rf.unreachableUrl : rootFrameUrl;
      // 未コミット遷移による許可外ページへの誤注入を防止（通常失敗と区別して専用再試行へ回す）
      if (!isOopif && effectiveRootUrl && !isAllowedUrl(effectiveRootUrl)) return { status: 'uncommitted', reported: false };
      s.mainFrameId = rf.id;
      for (const f of allFrames) {
        const fUrl = (f.url || '') + (f.urlFragment || '');
        const storedUrl = fUrl.startsWith('chrome-error:') && f.unreachableUrl ? f.unreachableUrl : fUrl;
        s.frames.set(f.id, storedUrl);
      }
    }

    await cdp.send('Runtime.enable', {}, sessionId, 3000);
    if (!stillValid()) return { status: 'failed', reported: false };
    await cdp.send('Runtime.addBinding', { name: bindingName, executionContextName: worldName }, sessionId, 3000);
    if (!stillValid()) return { status: 'failed', reported: false };
    await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: hookSource, worldName, runImmediately: true },
      sessionId,
      3000
    );
    if (!stillValid()) return { status: 'failed', reported: false };

    // 入れ子 OOPIF を含めて iframe のみ自動アタッチ（worker 等を除外、デバッガ一時停止なし）
    try {
      await cdp.send(
        'Target.setAutoAttach',
        {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
          filter: [{ type: 'iframe', exclude: false }],
        },
        sessionId,
        3000
      );
    } catch (e) {
      const msg = String(e?.message ?? e);
      if (!TRANSIENT_CDP_ERR_RE.test(msg) && stillValid()) {
        const p = pages.get(pageTargetId);
        emitEvent({
          type: 'hook_failed',
          tab: tabOf(pageTargetId),
          url: cleanUrl(isOopif ? oopifUrl : (p?.url || '')),
          error: `setAutoAttach: ${msg}`.slice(0, 120),
        });
      }
    }
    if (!stillValid()) return { status: 'failed', reported: false };

    // runImmediately で未注入の既存同一オリジン子フレームにも確実に注入
    await mapLimit(allFrames, 6, async (f) => {
      if (!stillValid()) return;
      for (const ctx of s.contexts.values()) {
        if (!ctx.isDefault && ctx.frameId === f.id && ctx.name === worldName) return;
      }
      try {
        const { executionContextId } = await cdp.send(
          'Page.createIsolatedWorld',
          { frameId: f.id, worldName, grantUniveralAccess: false },
          sessionId,
          3000
        );
        if (!stillValid() || !executionContextId) return;
        s.contexts.set(executionContextId, { frameId: f.id, name: worldName, isDefault: false });
        const evalRes = await cdp.send(
          'Runtime.evaluate',
          { contextId: executionContextId, expression: hookSource, silent: true },
          sessionId,
          3000
        );
        if (evalRes?.exceptionDetails && stillValid()) {
          const desc = evalRes.exceptionDetails.exception?.description || evalRes.exceptionDetails.text || 'hook exception';
          emitEvent({
            type: 'hook_failed',
            tab: tabOf(pageTargetId),
            url: cleanUrl(f.url || ''),
            error: String(desc).slice(0, 120),
          });
        }
      } catch (e) {
        const msg = String(e?.message ?? e);
        if (!TRANSIENT_CDP_ERR_RE.test(msg) && stillValid()) {
          emitEvent({
            type: 'hook_failed',
            tab: tabOf(pageTargetId),
            url: cleanUrl(f.url || ''),
            error: msg.slice(0, 120),
          });
        }
      }
    });

    return stillValid() ? { status: 'ok', reported: false } : { status: 'failed', reported: false };
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (WS_ABORT_ERR_RE.test(msg)) {
      return { status: 'aborted', reported: false };
    }
    let reported = false;
    if (!TRANSIENT_CDP_ERR_RE.test(msg) && stillValid() && reportFailureOnCatch) {
      const page = pages.get(pageTargetId);
      emitEvent({
        type: 'hook_failed',
        tab: tabOf(pageTargetId),
        url: cleanUrl(isOopif ? oopifUrl : (page?.url || '')),
        error: msg.slice(0, 120),
      });
      reported = true;
    }
    return { status: 'failed', reported };
  }
};

const attachAndNav = async (page) => {
  if (sessionStarted && isAllowedUrl(page.url)) {
    const tab = tabOf(page.targetId);
    if (!announcedTabs.has(tab)) {
      announcedTabs.add(tab);
      emitEvent({ type: 'tab_created', tab, url: cleanUrl(page.url) });
    }
  }
  const skipSameUrlNav = page.detachedRecovery;
  const ok = await attachPageTarget(page);
  if (ok) page.detachedRecovery = false;
  if (ok && sessionStarted && pages.get(page.targetId) === page && isAllowedUrl(page.url)) {
    const tab = tabOf(page.targetId);
    const prevNav = lastNavByTab.get(tab);
    if (!skipSameUrlNav || !prevNav || prevNav.rawUrl !== page.url) {
      scheduleTopNav(page.targetId, page.url);
    }
  }
  return ok;
};

const schedulePageRetry = (page, myEpoch, mode = 'failed', alreadyReported = false) => {
  if (
    stopping ||
    ws.readyState !== WebSocket.OPEN ||
    pages.get(page.targetId) !== page ||
    page.epoch !== myEpoch ||
    !isAllowedUrl(page.url)
  ) {
    return false;
  }
  clearPageRetryTimer(page);
  if (mode === 'uncommitted') {
    // 応答の遅い許可ページがコミット完了するまで最大 30 秒待機（通常失敗枠を消費しない）
    if (page.commitRetries >= 30) {
      page.lastFailUrl = page.url;
      page.lastFailAt = performance.now();
      emitEvent({
        type: 'hook_failed',
        tab: tabOf(page.targetId),
        url: cleanUrl(page.url || ''),
        error: 'navigation did not commit within 30s',
      });
      return false;
    }
    page.commitRetries += 1;
    const delay = page.commitRetries <= 2 ? 500 : 1000;
    page.retryTimer = setTimeout(() => {
      page.retryTimer = null;
      if (
        !stopping &&
        pages.get(page.targetId) === page &&
        page.epoch === myEpoch &&
        !page.attached &&
        !page.attaching &&
        isAllowedUrl(page.url)
      ) {
        attachAndNav(page);
      }
    }, delay);
    return true;
  }
  page.lastFailUrl = page.url;
  page.lastFailAt = performance.now();
  if (page.retries >= 2) {
    if (!alreadyReported) {
      emitEvent({
        type: 'hook_failed',
        tab: tabOf(page.targetId),
        url: cleanUrl(page.url || ''),
        error: 'attach retries exhausted',
      });
    }
    return false;
  }
  page.retries += 1;
  const delay = page.retries * 500;
  page.retryTimer = setTimeout(() => {
    page.retryTimer = null;
    if (
      !stopping &&
      pages.get(page.targetId) === page &&
      page.epoch === myEpoch &&
      !page.attached &&
      !page.attaching &&
      isAllowedUrl(page.url)
    ) {
      attachAndNav(page);
    }
  }, delay);
  return true;
};

const attachPageTarget = async (page) => {
  if (stopping || page.attached || page.attaching || !isAllowedUrl(page.url)) return false;
  clearPageRetryTimer(page);
  const myEpoch = ++page.epoch;
  page.attaching = true;
  let mySid = null;
  try {
    const { sessionId } = await cdp.send(
      'Target.attachToTarget',
      { targetId: page.targetId, flatten: true },
      undefined,
      3000
    );
    mySid = sessionId ?? null;
    if (!mySid || stopping || pages.get(page.targetId) !== page || page.epoch !== myEpoch || !isAllowedUrl(page.url)) {
      if (mySid) cdp.send('Target.detachFromTarget', { sessionId: mySid }, undefined, 2000).catch(() => {});
      return false;
    }
    page.sessionId = mySid;
    page.attached = true;
    const { status, reported } = await setupSession(mySid, page.targetId, false, undefined, myEpoch, page.retries >= 2);
    if (status !== 'ok') {
      if (page.epoch === myEpoch) {
        cleanupSessionRecursive(mySid);
      }
      cdp.send('Target.detachFromTarget', { sessionId: mySid }, undefined, 2000).catch(() => {});
      if (status !== 'aborted') {
        schedulePageRetry(page, myEpoch, status === 'uncommitted' ? 'uncommitted' : 'failed', reported);
      }
      return false;
    }
    page.retries = 0;
    page.commitRetries = 0;
    page.lastFailUrl = '';
    page.lastFailAt = 0;
    return true;
  } catch (e) {
    if (mySid) {
      cleanupSessionRecursive(mySid);
      cdp.send('Target.detachFromTarget', { sessionId: mySid }, undefined, 2000).catch(() => {});
    }
    const msg = String(e?.message ?? e);
    // タイムアウト枯渇時の二重 hook_failed を防ぐため alreadyReported=true を渡し、下の具体エラー1件のみ出力
    const retried = /CDP timeout/i.test(msg) ? schedulePageRetry(page, myEpoch, 'failed', true) : false;
    if (!stopping && !retried && !TRANSIENT_CDP_ERR_RE.test(msg) && pages.get(page.targetId) === page && page.epoch === myEpoch && isAllowedUrl(page.url)) {
      page.retries = 2;
      page.lastFailUrl = page.url;
      page.lastFailAt = performance.now();
      emitEvent({
        type: 'hook_failed',
        tab: tabOf(page.targetId),
        url: cleanUrl(page.url || ''),
        error: msg.slice(0, 120),
      });
    }
    return false;
  } finally {
    // 同一ページでの並行 attachPageTarget は先頭ガードで排他済みのため無条件解除し、
    // アタッチ中の高速往復遷移（許可→許可外→許可）を取りこぼさないよう再アタッチする
    page.attaching = false;
    if (
      !stopping &&
      page.epoch !== myEpoch &&
      pages.get(page.targetId) === page &&
      !page.attached &&
      isAllowedUrl(page.url)
    ) {
      queueMicrotask(() => attachAndNav(page));
    }
  }
};

// === CDP イベントハンドラ ===
cdp.on('Target.targetCreated', ({ targetInfo }) => {
  if (!isRecordablePageTarget(targetInfo)) return;
  const page = getOrCreatePage(targetInfo);
  if (!sessionStarted) return;
  if (isAllowedUrl(page.url)) {
    const tab = tabOf(page.targetId);
    if (!announcedTabs.has(tab)) {
      announcedTabs.add(tab);
      emitEvent({ type: 'tab_created', tab, url: cleanUrl(page.url) });
    }
    attachPageTarget(page).then((ok) => {
      if (ok && pages.get(page.targetId) === page && isAllowedUrl(page.url) && !lastNavByTab.has(tab)) {
        scheduleTopNav(page.targetId, page.url);
      }
    });
  }
});

cdp.on('Target.targetInfoChanged', ({ targetInfo }) => {
  if (!targetInfo || targetInfo.type !== 'page') return;
  if (targetInfo.subtype) return; // prerender 中は記録対象にしない（昇格して subtype が外れたら処理）
  const prev = pages.get(targetInfo.targetId);
  const prevUrl = prev?.url ?? '';
  const prevAttached = prev?.infoAttached;
  const page = getOrCreatePage(targetInfo);
  if (prevUrl !== page.url) {
    clearPageRetryTimer(page);
    page.detachedRecovery = false;
    page.retries = 0;
    page.commitRetries = 0;
    page.lastFailUrl = '';
    page.lastFailAt = 0;
  }
  const onlyAttachFlip = Boolean(prev) && prevUrl === page.url && prevAttached !== page.infoAttached;
  const allowedNow = isAllowedUrl(page.url);

  // 起動中を含め、許可外ホストへ遷移したタブはアタッチ中／済みを問わず即座に切り離す
  if (!allowedNow) {
    if (page.attached || page.attaching || page.retryTimer !== null) detachSessionTree(page);
    return;
  }
  if (!sessionStarted) return;

  if (!page.attached && !page.attaching) {
    const exhaustedSameUrl =
      page.lastFailUrl === page.url && (page.retries >= 2 || page.commitRetries >= 30);
    const remainingCooldown = exhaustedSameUrl
      ? 5000 - (performance.now() - page.lastFailAt)
      : 0;
    if (!onlyAttachFlip && page.retryTimer === null) {
      if (remainingCooldown > 0) {
        // クールダウン中の復帰イベントを捨てず、残り時間後に1回だけ再アタッチを予約
        const waitEpoch = page.epoch;
        page.retryTimer = setTimeout(() => {
          page.retryTimer = null;
          if (
            stopping ||
            pages.get(page.targetId) !== page ||
            page.epoch !== waitEpoch ||
            page.attached ||
            page.attaching ||
            !isAllowedUrl(page.url)
          ) {
            return;
          }
          page.retries = 0;
          page.commitRetries = 0;
          attachAndNav(page);
        }, Math.max(100, Math.ceil(remainingCooldown)));
      } else {
        if (exhaustedSameUrl) {
          page.retries = 0;
          page.commitRetries = 0;
        }
        attachAndNav(page);
      }
    }
  } else if (prevUrl !== page.url) {
    scheduleTopNav(page.targetId, page.url);
  }
});

cdp.on('Target.targetDestroyed', ({ targetId }) => {
  const page = pages.get(targetId);
  if (!page) return;
  pages.delete(targetId);
  detachSessionTree(page);
  const tab = tabIds.get(targetId);
  if (tab !== undefined) {
    const wasAnnounced = announcedTabs.has(tab);
    tabIds.delete(targetId);
    announcedTabs.delete(tab);
    lastNavByTab.delete(tab);
    navQueueByTab.delete(tab);
    rateBuckets.delete(tab);
    if (!stopping && wasAnnounced) {
      emitEvent({ type: 'tab_closed', tab });
    }
  }
});

const setupOopifWithRetry = async (childSid, pageTargetId, parentSid, expectedEpoch, oopifUrl, attempt = 0) => {
  const { status } = await setupSession(childSid, pageTargetId, true, parentSid, expectedEpoch, attempt >= 1, oopifUrl);
  if (status === 'ok' || status === 'aborted') return;
  const p = pages.get(pageTargetId);
  if (!stopping && p && p.epoch === expectedEpoch && p.attached && isAllowedUrl(p.url) && sessions.has(parentSid) && attempt < 1) {
    cleanupSessionRecursive(childSid);
    p.childSessions.add(childSid);
    setTimeout(() => {
      const curP = pages.get(pageTargetId);
      if (!stopping && curP && curP.epoch === expectedEpoch && curP.attached && isAllowedUrl(curP.url) && sessions.has(parentSid)) {
        setupOopifWithRetry(childSid, pageTargetId, parentSid, expectedEpoch, oopifUrl, attempt + 1);
      } else {
        curP?.childSessions.delete(childSid);
        cleanupSessionRecursive(childSid);
        cdp.send('Target.detachFromTarget', { sessionId: childSid }, parentSid, 2000).catch(() => {});
      }
    }, 500);
    return;
  }
  pages.get(pageTargetId)?.childSessions.delete(childSid);
  cleanupSessionRecursive(childSid);
  cdp.send('Target.detachFromTarget', { sessionId: childSid }, parentSid, 2000).catch(() => {});
};

cdp.on('Target.attachedToTarget', ({ sessionId: childSid, targetInfo }, parentSid) => {
  if (!childSid) return;
  if (!parentSid) {
    // タイムアウト後に遅延成立した孤児ルートセッションを安全に解放
    setTimeout(() => {
      if (!sessions.has(childSid)) {
        let owned = false;
        for (const p of pages.values()) {
          if (p.sessionId === childSid) { owned = true; break; }
        }
        if (!owned) {
          cdp.send('Target.detachFromTarget', { sessionId: childSid }, undefined, 2000).catch(() => {});
        }
      }
    }, 200);
    return;
  }
  const parent = sessions.get(parentSid);
  if (!parent) {
    cdp.send('Target.detachFromTarget', { sessionId: childSid }, parentSid, 2000).catch(() => {});
    return;
  }
  if (targetInfo?.type !== 'iframe') {
    cdp.send('Target.detachFromTarget', { sessionId: childSid }, parentSid, 2000).catch(() => {});
    return;
  }
  const page = pages.get(parent.pageTargetId);
  if (!page || !page.attached || !isAllowedUrl(page.url)) {
    cdp.send('Target.detachFromTarget', { sessionId: childSid }, parentSid, 2000).catch(() => {});
    return;
  }
  page.childSessions.add(childSid);
  setupOopifWithRetry(childSid, parent.pageTargetId, parentSid, page.epoch, targetInfo?.url || '', 0);
});

cdp.on('Target.detachedFromTarget', ({ sessionId: detachedSid }) => {
  if (!detachedSid) return;
  const s = sessions.get(detachedSid);
  const unexpectedRootPage =
    !stopping && sessionStarted && s && !s.isOopif ? pages.get(s.pageTargetId) : null;
  const expectedEpoch = unexpectedRootPage ? unexpectedRootPage.epoch : -1;
  cleanupSessionRecursive(detachedSid);
  if (
    unexpectedRootPage &&
    pages.get(unexpectedRootPage.targetId) === unexpectedRootPage &&
    unexpectedRootPage.epoch === expectedEpoch &&
    !unexpectedRootPage.attached &&
    !unexpectedRootPage.attaching &&
    isAllowedUrl(unexpectedRootPage.url)
  ) {
    unexpectedRootPage.detachedRecovery = true;
    schedulePageRetry(unexpectedRootPage, expectedEpoch, 'failed', false);
  }
});

cdp.on('Runtime.executionContextCreated', ({ context }, sid) => {
  const s = sessions.get(sid);
  if (!s || !context) return;
  s.contexts.set(context.id, {
    frameId: context.auxData?.frameId ?? null,
    name: context.name ?? '',
    isDefault: Boolean(context.auxData?.isDefault),
  });
});

cdp.on('Runtime.executionContextDestroyed', ({ executionContextId }, sid) => {
  const s = sessions.get(sid);
  if (s) s.contexts.delete(executionContextId);
});

cdp.on('Runtime.executionContextsCleared', (_params, sid) => {
  const s = sessions.get(sid);
  if (s) s.contexts.clear();
});

cdp.on('Page.frameNavigated', ({ frame }, sid) => {
  const s = sessions.get(sid);
  if (!s || !frame) return;
  const fullUrl = (frame.url || '') + (frame.urlFragment || '');
  const storedUrl = fullUrl.startsWith('chrome-error:') && frame.unreachableUrl ? frame.unreachableUrl : fullUrl;
  s.frames.set(frame.id, storedUrl);
  // 子フレーム誤認防止のため !frame.parentId を必須条件にする
  if (!s.isOopif && !frame.parentId) {
    s.mainFrameId = frame.id;
    const page = pages.get(s.pageTargetId);
    if (!page) return;
    // 許可ホストの接続エラーページ（chrome-error://）は unreachableUrl で許可判定し、無限再アタッチ循環を防止
    if (fullUrl.startsWith('chrome-error:') && frame.unreachableUrl && isAllowedUrl(frame.unreachableUrl)) {
      page.url = frame.unreachableUrl;
      if (sessionStarted) scheduleTopNav(page.targetId, page.url);
      return;
    }
    page.url = fullUrl || page.url;
    if (!isAllowedUrl(page.url)) {
      detachSessionTree(page);
      return;
    }
    if (sessionStarted) scheduleTopNav(page.targetId, page.url);
  }
});

cdp.on('Page.navigatedWithinDocument', ({ frameId, url }, sid) => {
  const s = sessions.get(sid);
  if (!s || !frameId) return;
  if (typeof url === 'string') s.frames.set(frameId, url);
  if (!s.isOopif && s.mainFrameId && frameId === s.mainFrameId) {
    const page = pages.get(s.pageTargetId);
    if (!page) return;
    if (typeof url === 'string' && url === page.url) return; // URL 無変化の replaceState を除外
    if (typeof url === 'string') page.url = url;
    if (!isAllowedUrl(page.url)) {
      detachSessionTree(page);
      return;
    }
    if (sessionStarted) scheduleTopNav(page.targetId, page.url);
  }
});

cdp.on('Page.frameDetached', ({ frameId }, sid) => {
  const s = sessions.get(sid);
  if (s && frameId) s.frames.delete(frameId);
});

// document.open() は既存 document リスナを消去するため、該当フレームの隔離ワールドで再フックする
cdp.on('Page.documentOpened', ({ frame }, sid) => {
  const s = sessions.get(sid);
  if (!s || !frame?.id) return;
  const page = pages.get(s.pageTargetId);
  if (!page || !page.attached || !isAllowedUrl(page.url)) return;
  const fullUrl = (frame.url || '') + (frame.urlFragment || '');
  if (fullUrl) s.frames.set(frame.id, fullUrl);
  let isoCtxId;
  for (const [cid, ctx] of s.contexts) {
    if (!ctx.isDefault && ctx.frameId === frame.id && ctx.name === s.worldName) {
      isoCtxId = cid;
    }
  }
  const rehookExpr = `globalThis.__recDoc = null;\n${s.hookSource}`;
  if (isoCtxId !== undefined) {
    cdp.send('Runtime.evaluate', { contextId: isoCtxId, expression: rehookExpr, silent: true }, sid, 3000).catch(() => {});
  } else {
    cdp.send('Page.createIsolatedWorld', { frameId: frame.id, worldName: s.worldName, grantUniveralAccess: false }, sid, 3000)
      .then(({ executionContextId }) => {
        if (!executionContextId || !sessions.has(sid)) return;
        s.contexts.set(executionContextId, { frameId: frame.id, name: s.worldName, isDefault: false });
        return cdp.send('Runtime.evaluate', { contextId: executionContextId, expression: rehookExpr, silent: true }, sid, 3000);
      })
      .catch(() => {});
  }
});

// dialog（alert / confirm / prompt / beforeunload）: 生 CDP は自動応答しないため人がそのまま操作できる
// ルート URL 検証（mainFrameId 確定）前の未コミット許可外ページでの誤記録も防止
cdp.on('Page.javascriptDialogOpening', ({ type: dialogType, message }, sid) => {
  const s = sessions.get(sid);
  if (!s || !s.mainFrameId) return;
  const page = pages.get(s.pageTargetId);
  if (!page || !isAllowedUrl(page.url)) return;
  const tab = tabOf(page.targetId);
  const rawMsg = String(message ?? '').slice(0, 1000).replace(/\s+/g, ' ').trim();
  emitEvent({
    type: 'dialog',
    tab,
    dialog_type: sanitizeStr(dialogType, 32) ?? 'alert',
    message: redactEmailBounded(rawMsg, 120),
  });
});

// 隔離ワールドからのバインディング呼び出し（メインワールドの呼び出し・偽装を拒否）
cdp.on('Runtime.bindingCalled', ({ name, payload, executionContextId }, sid) => {
  const s = sessions.get(sid);
  if (!s || name !== s.bindingName) return;
  const ctx = s.contexts.get(executionContextId);
  if (!ctx || ctx.isDefault || ctx.name !== s.worldName) return;

  const page = pages.get(s.pageTargetId);
  if (!page || !isAllowedUrl(page.url)) return;

  let rawEv;
  try {
    rawEv = JSON.parse(payload);
  } catch {
    return;
  }
  // 事前スキャン・ドラッグ元で検出した機密ハッシュの内部同期（ログへは一切出力しない）
  if (rawEv?.type === '_secret') {
    if (isHex8(rawEv._sh)) {
      if (!Array.isArray(rawEv._ph)) {
        addGlobalSecretHash(rawEv._sh);
      } else if (rawEv._ph.slice(0, 16).some((ph) => isHex8(ph) && globalSecretHashes.has(ph))) {
        addGlobalSecretHash(rawEv._sh);
      }
    }
    return;
  }
  // レート制限前にサニタイズ＆秘密ハッシュ _sh 登録を実行（間引かれても別タブへの機密転記を確実にマスク）
  const cleanEv = sanitizePageEvent(rawEv);
  if (!cleanEv) return;

  const tab = tabOf(page.targetId);
  if (sessionStarted && !announcedTabs.has(tab)) {
    announcedTabs.add(tab);
    emitEvent({ type: 'tab_created', tab, url: cleanUrl(page.url) });
  }
  if (!takeToken(tab, cleanEv.type === 'title_changed' ? 'title' : 'main')) return;

  if (cleanEv.type === 'title_changed') {
    const prev = lastNavByTab.get(tab);
    if (prev && prev.title === cleanEv.title) return;
    if (prev) prev.title = cleanEv.title;
  }

  const isMainFrame = !s.isOopif && Boolean(s.mainFrameId) && ctx.frameId === s.mainFrameId;
  const frame = isMainFrame ? 0 : 1;
  const frameUrl = (ctx.frameId && s.frames.get(ctx.frameId)) || (isMainFrame ? page.url : cleanEv.url);
  const authoritativeUrl = cleanUrl(frameUrl);
  // 信頼できる url / tab / frame を後ろに展開してページ側からの偽装を防ぐ
  emitEvent({ ...cleanEv, url: authoritativeUrl, tab, frame });
});

// === 起動シーケンス ===
try {
  await cdp.send('Target.setDiscoverTargets', { discover: true });
  const { targetInfos = [] } = await cdp.send('Target.getTargets');

  const initialAllowedPages = [];
  for (const info of targetInfos) {
    if (!isRecordablePageTarget(info)) continue;
    const page = getOrCreatePage(info);
    if (isAllowedUrl(page.url)) {
      initialAllowedPages.push(page);
    }
  }

  // 対象タブのみ並列アタッチし、正確な初期タイトルも並列取得してから session_start を出力
  await mapLimit(initialAllowedPages, 6, async (page) => {
    await attachPageTarget(page);
  });

  const startTabSnapshots = await mapLimit(initialAllowedPages, 6, async (page) => {
    if (stopping || pages.get(page.targetId) !== page || !page.attached || !isAllowedUrl(page.url)) return null;
    const snapUrl = page.url;
    const snapSid = page.sessionId;
    const snapEpoch = page.epoch;
    const title = await readSessionTitle(page, snapSid);
    if (
      stopping ||
      pages.get(page.targetId) !== page ||
      !page.attached ||
      page.sessionId !== snapSid ||
      page.epoch !== snapEpoch ||
      !isAllowedUrl(page.url)
    ) {
      return null;
    }
    return { page, snapUrl, title };
  });

  if (stopping || ws.readyState !== WebSocket.OPEN) {
    closeOutFd();
    process.exit(1);
  }

  const startTabs = [];
  const startUrlByTargetId = new Map();
  for (const item of startTabSnapshots) {
    if (!item) continue;
    const { page, snapUrl, title } = item;
    if (pages.get(page.targetId) !== page || !page.attached || !isAllowedUrl(page.url)) continue;
    const tab = tabOf(page.targetId);
    const qi = queryInfo(snapUrl);
    lastNavByTab.set(tab, { rawUrl: snapUrl, clean: cleanUrl(snapUrl), queryRaw: qi.raw, title, at: performance.now() });
    announcedTabs.add(tab);
    startUrlByTargetId.set(page.targetId, snapUrl);
    startTabs.push({ tab, url: cleanUrl(snapUrl), title });
  }

  const nowStartT = Math.max(0, Math.round(performance.now() - t0Mono));
  const startT = preStartBuffer.length > 0 ? Math.min(nowStartT, preStartBuffer[0].t) : nowStartT;
  writeRaw({
    type: 'session_start',
    started_at: new Date(t0Wall).toISOString(),
    ...(effectiveAllowHosts.length ? { allow_hosts: effectiveAllowHosts } : { allow_all: true }),
    tabs: startTabs,
  }, startT);
  sessionStarted = true;

  // 起動中に先行発生したイベントを session_start の直後に出力（閉鎖・未告知タブや重複 title_changed は抑止）
  for (const { ev: buffered, t: origT } of preStartBuffer.splice(0)) {
    if (buffered.type !== 'hook_failed' && buffered.tab !== undefined && !announcedTabs.has(buffered.tab)) {
      continue;
    }
    if (buffered.type === 'title_changed') {
      const prev = lastNavByTab.get(buffered.tab);
      if (prev && (prev.title === buffered.title || prev.clean !== buffered.url)) continue;
      if (prev) prev.title = buffered.title;
    }
    writeRaw(buffered, origT);
  }

  // 起動中に新規作成・遷移したタブを取りこぼさないよう再走査（未許可遷移済みタブの明示デタッチ、既存タイマー・失敗クールダウンの保護を含む）
  for (const page of pages.values()) {
    if (!isAllowedUrl(page.url)) {
      if (page.attached || page.attaching || page.retryTimer !== null) detachSessionTree(page);
      continue;
    }
    const startUrl = startUrlByTargetId.get(page.targetId);
    if (startUrl === undefined) {
      const inCooldown =
        page.lastFailUrl === page.url &&
        (page.retries >= 2 || page.commitRetries >= 30) &&
        performance.now() - page.lastFailAt < 5000;
      if (!page.attached && !page.attaching) {
        if (page.retryTimer !== null || inCooldown) continue;
        if (page.lastFailUrl === page.url && (page.retries >= 2 || page.commitRetries >= 30)) {
          page.retries = 0;
          page.commitRetries = 0;
        }
        attachAndNav(page);
      } else {
        const tab = tabOf(page.targetId);
        if (!announcedTabs.has(tab)) {
          announcedTabs.add(tab);
          emitEvent({ type: 'tab_created', tab, url: cleanUrl(page.url) });
        }
        if (page.attached) scheduleTopNav(page.targetId, page.url);
      }
    } else if (page.url !== startUrl) {
      scheduleTopNav(page.targetId, page.url);
    }
  }

  console.log(`recording -> ${outFile} (${allowAll ? 'all tabs' : `allow: ${effectiveAllowHosts.join(', ')}`}) (Ctrl+C で終了)`);
} catch (e) {
  if (!stopping) {
    stopping = true;
    console.error(`エラー: 記録の初期化に失敗しました: ${e.message}`);
    closeOutFd();
    cdp.close();
    process.exit(1);
  }
}
