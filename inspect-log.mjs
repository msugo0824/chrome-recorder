// 記録ログ（*.jsonl）を LLM へ渡す前にローカル端末で確認するための補助スクリプト（依存ゼロ）。
// 使い方:
//   node ./inspect-log.mjs --summary <file1.jsonl> [file2.jsonl ...]   # 件数・URLホスト名・健全性・SHA-256のみ（入力値・タイトル非表示）
//   node ./inspect-log.mjs --pii <file1.jsonl> [file2.jsonl ...]       # LLM へ送信される全テキスト項目と壊れた生行を表示
import crypto from 'node:crypto';
import fs from 'node:fs';

const mode = process.argv[2];
const files = process.argv.slice(3);

// ページャ途中終了（EPIPE）時はスタックトレースを出さず確認不成立（終了コード 1）とする
process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') {
    process.exitCode = 1;
    return;
  }
  throw err;
});

// 型・上限を厳密分離した構造メタデータパス（文字列・型違い・範囲外数値は --pii で表示する）
const SAFE_BOOL_PATHS = new Set([
  'masked', 'implicit', 'untrusted', 'query_changed', 'truncated', 'checked', 'allow_all',
]);
const SAFE_INT_LIMITS = new Map([
  ['seq', 1e6],
  ['t', 86400000],       // 24時間（ms）
  ['tab', 10000],
  ['frame', 1],
  ['detail', 10],
  ['len', 1e6],
  ['target.row', 1e6],
  ['clip.len', 1e6],
]);

// 既知のイベント種別と操作イベント種別
const KNOWN_EVENT_TYPES = new Set([
  'session_start', 'session_end', 'tab_created', 'tab_closed', 'nav',
  'title_changed', 'tab_activated', 'dialog', 'click', 'key_enter',
  'input_commit', 'submit', 'copy', 'cut', 'paste', 'hook_failed',
]);
const ACTION_EVENT_TYPES = new Set([
  'click', 'input_commit', 'key_enter', 'submit', 'copy', 'cut', 'paste',
]);

// recorder.mjs が通常出力する既知キー（未知キーに null / 空文字等が入って隠蔽されるのを --pii で検出）
const KNOWN_KEYS = new Set([
  'seq', 't', 'type', 'tab', 'frame', 'url', 'title', 'started_at',
  'allow_hosts', 'allow_all', 'tabs', 'reason', 'query_keys', 'query_changed',
  'dialog_type', 'message', 'error', 'target', 'tag', 'role', 'name', 'text',
  'selector', 'context', 'row', 'detail', 'implicit', 'untrusted', 'value',
  'masked', 'len', 'truncated', 'checked', 'selected_text', 'clip', 'id', 'preview',
]);

// 厳密形式に一致する文字列のみ --pii 出力から除外
const isSafeMetadataString = (path, val, evType) => {
  if (path === 'type') return KNOWN_EVENT_TYPES.has(val);
  if (path === 'started_at' && evType === 'session_start') {
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(val);
  }
  if (path === 'clip.id' && (evType === 'copy' || evType === 'cut' || evType === 'paste')) {
    return /^[0-9a-f]{8}$/.test(val);
  }
  if (path === 'reason' && evType === 'session_end') {
    return /^(SIGINT|SIGTERM|browser_disconnected|signal)$/.test(val);
  }
  return false;
};

// C0/C1 制御文字・Bidi・不可視書式文字・Unicode タグ文字・異体字セレクタ・特殊空白・孤立サロゲートを網羅エスケープ
const CTRL_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Variation_Selector}\u00a0\u1680\u2000-\u200a\u202f\u205f\u2800\u3000]/gu;
// 整形済み JSON 出力用（JSON.stringify が文字列内の \n は既に \\n へエスケープ済みのため整形用 LF は維持）
const CTRL_NO_LF_RE = /(?!\n)[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Variation_Selector}\u00a0\u1680\u2000-\u200a\u202f\u205f\u2800\u3000]/gu;
const escChar = (c) => {
  const cp = c.codePointAt(0);
  return cp > 0xffff ? `\\u{${cp.toString(16)}}` : '\\u' + cp.toString(16).padStart(4, '0');
};
const escapeCtrl = (s) => String(s).replace(CTRL_RE, escChar);
const escapeCtrlKeepLf = (s) => String(s).replace(CTRL_NO_LF_RE, escChar);
const safePrint = (v) => escapeCtrl(JSON.stringify(v));
const SAFE_KEY_DISPLAY_RE = /^[A-Za-z0-9_.\[\]]+$/;
const formatKey = (k) => (SAFE_KEY_DISPLAY_RE.test(k) ? k : safePrint(k));

// 妥当なホスト名（社内アンダースコア・末尾ドット含む DNS 253 文字以内 または角括弧 IPv6）のみ --summary へ許可
const VALID_DNS_HOST_RE = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*\.?$/i;
const VALID_IPV6_HOST_RE = /^\[[0-9a-f:.]+\]$/i;
const collectHostFromUrl = (u, set, invalidState, lineNo) => {
  if (typeof u !== 'string' || !/^https?:\/\//i.test(u)) return;
  try {
    const h = new URL(u).hostname;
    if (!h) return;
    const dnsBody = h.endsWith('.') ? h.slice(0, -1) : h;
    if ((dnsBody.length > 0 && dnsBody.length <= 253 && VALID_DNS_HOST_RE.test(h)) || VALID_IPV6_HOST_RE.test(h)) {
      set.add(h);
    } else {
      invalidState.count++;
      invalidState.lines.add(lineNo);
    }
  } catch {
    invalidState.count++;
    invalidState.lines.add(lineNo);
  }
};

// JSON オブジェクト内の重複キー・非正規数値リテラル・極端なネスト深度（--summary / --pii 間の健全性一致とスタック超過防止）を検出
const MAX_JSON_DEPTH = 100;
const scanJsonAnomalies = (str) => {
  const stack = [];
  let dupKeys = false;
  let nonCanonicalNum = false;
  let tooDeep = false;
  let i = 0;
  const n = str.length;
  while (i < n) {
    const ch = str[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      while (i < n) {
        if (str[i] === '\\') {
          i += 2;
          continue;
        }
        if (str[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      const top = stack[stack.length - 1];
      if (top && top.type === 'obj' && top.expectKey) {
        let key;
        try {
          key = JSON.parse(str.slice(start, i));
        } catch {
          return { dupKeys, nonCanonicalNum, tooDeep };
        }
        if (top.keys.has(key)) dupKeys = true;
        top.keys.add(key);
        top.expectKey = false;
      }
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const start = i;
      i++;
      while (i < n && /[0-9eE.+\-]/.test(str[i])) i++;
      const token = str.slice(start, i);
      if (String(Number(token)) !== token) nonCanonicalNum = true;
      continue;
    }
    if (ch === '{') {
      stack.push({ type: 'obj', expectKey: true, keys: new Set() });
      if (stack.length > MAX_JSON_DEPTH) tooDeep = true;
    } else if (ch === '[') {
      stack.push({ type: 'arr' });
      if (stack.length > MAX_JSON_DEPTH) tooDeep = true;
    } else if (ch === '}' || ch === ']') {
      stack.pop();
    } else if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top && top.type === 'obj') top.expectKey = true;
    } else if (ch === ':') {
      const top = stack[stack.length - 1];
      if (top && top.type === 'obj') top.expectKey = false;
    }
    i++;
  }
  return { dupKeys, nonCanonicalNum, tooDeep };
};

const isSafePrimitive = (prefix, val) => {
  if (typeof val === 'boolean') return SAFE_BOOL_PATHS.has(prefix);
  if (typeof val === 'number') {
    const max = SAFE_INT_LIMITS.get(prefix);
    return max !== undefined && Number.isSafeInteger(val) && val >= 0 && val <= max;
  }
  return false;
};

const walkValues = (val, prefix, out, evType) => {
  const dispKey = formatKey(prefix);
  if (val === null || val === undefined) return;
  if (typeof val === 'string') {
    if (!isSafeMetadataString(prefix, val, evType) && val.length > 0) {
      out.push(`${dispKey}=${safePrint(val)}`);
    }
    return;
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    if (!isSafePrimitive(prefix, val)) {
      out.push(`${dispKey}=${safePrint(val)}`);
    }
    return;
  }
  if (Array.isArray(val)) {
    for (let idx = 0; idx < val.length; idx++) {
      walkValues(val[idx], `${prefix}[${idx}]`, out, evType);
    }
    return;
  }
  if (typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      const seg = k === '' || /[.\[\]]/.test(k) ? safePrint(k) : k;
      const next = prefix ? `${prefix}.${seg}` : seg;
      if (CTRL_RE.test(k)) {
        CTRL_RE.lastIndex = 0;
        out.push(`KEY_CTRL(${safePrint(next)})`);
      }
      const before = out.length;
      walkValues(v, next, out, evType);
      if (!KNOWN_KEYS.has(k) && out.length === before) {
        out.push(`UNKNOWN_KEY(${safePrint(next)})=${safePrint(v)}`);
      }
    }
  }
};

if ((mode !== '--summary' && mode !== '--pii') || files.length === 0) {
  console.error('使い方: node ./inspect-log.mjs (--summary | --pii) <file1.jsonl> [file2.jsonl ...]');
  process.exitCode = 1;
} else {
  const utf8Fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let hasFailure = false;
  let filesRead = 0;
  let filesHealthy = 0;
  let totalProcessedLines = 0;

  for (const file of files) {
    if (!fs.existsSync(file)) {
      console.error(`エラー: ファイルが見つかりません: ${safePrint(file)}`);
      hasFailure = true;
      continue;
    }

    let rawBuf;
    try {
      rawBuf = fs.readFileSync(file);
    } catch (e) {
      console.error(`エラー: ファイルを読み込めません: ${safePrint(file)} (${escapeCtrl(e.message)})`);
      hasFailure = true;
      continue;
    }

    let invalidUtf8 = false;
    let decoded;
    try {
      decoded = utf8Fatal.decode(rawBuf);
    } catch {
      invalidUtf8 = true;
      try {
        decoded = rawBuf.toString('utf8');
      } catch (e) {
        console.error(`エラー: ファイルを文字列化できません（サイズ超過等）: ${safePrint(file)} (${escapeCtrl(e.message)})`);
        hasFailure = true;
        continue;
      }
    }

    filesRead++;
    console.log(`=== BEGIN ${safePrint(file)} ===`);

    const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
    const raw = decoded.replace(/^\uFEFF/, '');
    const lines = raw.split(/\r?\n/);
    const counts = Object.create(null);
    const startTabHosts = new Set();
    const navHosts = new Set();
    const actionHosts = new Set();
    const parseErrors = [];
    const duplicateKeyLines = [];
    const nonCanonicalNumberLines = [];
    const invalidHosts = { count: 0, lines: new Set() };
    let actionEventCount = 0;

    for (let i = 0; i < lines.length; i++) {
      // ASCII スペースとタブのみトリム（NBSP・全角空白・行2以降の BOM・U+2028/2029 等は PARSE_ERROR として検出）
      const line = lines[i].replace(/^[ \t]+|[ \t]+$/g, '');
      if (!line) continue;
      totalProcessedLines++;
      const lineNo = i + 1;

      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        ev = null;
      }

      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
        parseErrors.push(lineNo);
        if (mode === '--pii') {
          console.log(`[${safePrint(file)} L${lineNo} PARSE_ERROR] raw=${safePrint(line)}`);
        }
        continue;
      }

      const { dupKeys, nonCanonicalNum, tooDeep } = scanJsonAnomalies(line);
      if (tooDeep) {
        parseErrors.push(lineNo);
        if (mode === '--pii') {
          console.log(`[${safePrint(file)} L${lineNo} PARSE_ERROR] raw=${safePrint(line)}`);
        }
        continue;
      }
      if (dupKeys) {
        duplicateKeyLines.push(lineNo);
        if (mode === '--pii') {
          console.log(`[${safePrint(file)} L${lineNo} DUPLICATE_KEYS] raw=${safePrint(line)}`);
        }
      }
      if (nonCanonicalNum) {
        nonCanonicalNumberLines.push(lineNo);
        if (mode === '--pii' && !dupKeys) {
          console.log(`[${safePrint(file)} L${lineNo} NON_CANONICAL_NUMBER] raw=${safePrint(line)}`);
        }
      }

      const rawType = typeof ev.type === 'string' ? ev.type : '';
      // --summary のキーには既知イベント種別のみ許可し、未知 type の任意文字列漏えいと __proto__ 衝突を防止
      const summaryType = KNOWN_EVENT_TYPES.has(rawType) ? rawType : 'unknown';
      counts[summaryType] = (counts[summaryType] || 0) + 1;

      // ホスト収集は URL フィールド（ev.url と ev.tabs[].url）のみに限定（入力値やコピー値からは拾わない）
      if (summaryType === 'session_start' && Array.isArray(ev.tabs)) {
        for (const t of ev.tabs) collectHostFromUrl(t?.url, startTabHosts, invalidHosts, lineNo);
        if (ev.url !== undefined) collectHostFromUrl(ev.url, navHosts, invalidHosts, lineNo);
      } else if (ACTION_EVENT_TYPES.has(summaryType)) {
        actionEventCount++;
        collectHostFromUrl(ev.url, actionHosts, invalidHosts, lineNo);
      } else {
        collectHostFromUrl(ev.url, navHosts, invalidHosts, lineNo);
      }

      if (mode === '--pii') {
        const items = [];
        let walkFailed = false;
        try {
          walkValues(ev, '', items, rawType);
        } catch {
          // MAX_JSON_DEPTH=100 により通常到達しない防御ガード
          walkFailed = true;
          parseErrors.push(lineNo);
          console.log(`[${safePrint(file)} L${lineNo} PARSE_ERROR] raw=${safePrint(line)}`);
        }
        if (!walkFailed && items.length > 0) {
          const seqStr = typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq)
            ? String(ev.seq)
            : safePrint(ev.seq ?? '?');
          console.log(`[${safePrint(file)} L${lineNo} seq=${seqStr} ${safePrint(rawType || 'unknown')}] ${items.join(' | ')}`);
        }
      }
    }

    const invalidHostLines = [...invalidHosts.lines];
    const warnings = [];
    if (invalidUtf8) warnings.push('invalid_utf8');
    if (parseErrors.length > 0) warnings.push(`parse_error_lines=${parseErrors.join(',')}`);
    if (duplicateKeyLines.length > 0) warnings.push(`duplicate_keys_lines=${duplicateKeyLines.join(',')}`);
    if (nonCanonicalNumberLines.length > 0) warnings.push(`noncanonical_number_lines=${nonCanonicalNumberLines.join(',')}`);
    if (invalidHosts.count > 0) warnings.push(`invalid_hosts=${invalidHosts.count} (lines=${invalidHostLines.join(',')})`);
    if ((counts.unknown || 0) > 0) warnings.push(`unknown_event_types=${counts.unknown}`);
    if ((counts.session_start || 0) !== 1) warnings.push(`session_start=${counts.session_start || 0} (expected 1)`);
    if ((counts.session_end || 0) !== 1) warnings.push(`session_end=${counts.session_end || 0} (expected 1)`);
    if ((counts.hook_failed || 0) > 0) warnings.push(`hook_failed=${counts.hook_failed}`);
    if (actionEventCount === 0) warnings.push('no_action_events');

    const ok = warnings.length === 0;
    if (ok) filesHealthy++;
    else hasFailure = true;

    const summaryObj = {
      file,
      bytes: rawBuf.length,
      sha256,
      health: { ok, warnings },
      total_events: Object.values(counts).reduce((a, b) => a + b, 0),
      action_events: actionEventCount,
      counts,
      start_tab_hosts: [...startTabHosts],
      nav_hosts: [...navHosts],
      action_hosts: [...actionHosts],
      parse_error_lines: parseErrors,
      duplicate_keys_lines: duplicateKeyLines,
      noncanonical_number_lines: nonCanonicalNumberLines,
      invalid_host_lines: invalidHostLines,
    };

    console.log('=== SUMMARY ===');
    console.log(escapeCtrlKeepLf(JSON.stringify(summaryObj, null, 2)));
  }

  console.log(`=== END (files_read=${filesRead}/${files.length}, healthy=${filesHealthy}/${filesRead}, lines=${totalProcessedLines}) ===`);
  if (hasFailure) process.exitCode = 1;
}
