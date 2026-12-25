# chrome-recorder

Chrome の複数タブ操作を軽量な JSONL ログに記録し、Antigravity が段階的ヒアリングで Agents（業務 Skill / Rules）設計をアシストして `/browser` 半自動実行へつなげるためのツール一式です。

> [!WARNING]
> 記録ログ（`*.jsonl`）には、機密欄以外の入力値・コピーした文字列・要素テキスト・開いているタブのタイトル（メール件名等）が含まれます。
> - **記録ログはそのまま公開・外部共有しないでください。**
> - `/log-to-skill` でログを読み込むと内容は LLM に送信されます。読み込み前に必ず利用者自身が **Antigravity の外で起動した OS のターミナル（IDE / App の統合ターミナル不可）** で `node ./inspect-log.mjs --pii <file>` を実行し、出力の `=== BEGIN ... ===` から末尾 `=== END (files_read=M/N, ...) ===` まで遡れること（`files_read` が指定数と一致）と全項目・送信可否を確認してください（出力の会話貼り付け・ファイルリダイレクト禁止、エージェントによる `--pii` 実行は一切禁止）。不要になった生ログは削除してください。
> - 実運用では原則 `--allow=` で対象ホスト名のみを限定してください（`--allow=` はサブドメインにも一致するため具体的なホスト名を指定。メールアドレス自動置換の対象はタイトルとダイアログ文言のみ、`--allow=` は最上位ページのホストで判定されます）。

## フォルダ構成

- `AGENTS.md` — Antigravity 常時読み込みルール（全体フロー・安全原則）
- `.agents/skills/record-chrome/SKILL.md` — 記録フェーズ用 Skill（`/record-chrome`）
- `.agents/skills/log-to-skill/SKILL.md` — ログから業務を推測し、段階的ヒアリングで Agents（業務 Skill / Rules）設計をアシスト・生成する Skill（`/log-to-skill`。`references/` にヒアリング手順・Skill テンプレート・共通安全／台帳プロトコルを同梱）
- `recorder.mjs` — 操作記録スクリプト正本（v4: 生 CDP・隔離ワールド・外部依存ゼロ・SPA 軽量化版）
- `inspect-log.mjs` — ログの健全性確認（`--summary`）および LLM 送信前の全項目 PII 確認（`--pii`）用ローカルスクリプト
- `docs/revised_spec.md` — 前提・確定事項・検証結果・ログ仕様書
- `docs/chrome_remote_debugging_guide.md` — Windows / Chrome でのリモートデバッグ疎通確認手順書
- `docs/claude_code_review.md` — 旧版（v2.1）に対する技術レビュー記録（指摘事項は v3 以降へ反映済み）
- `verification/` — 公開サイトでのブラインドテスト検証ログ・正解メモ・推測結果のアーカイブ（旧版 v2 系で取得）

## Antigravity でのクイックスタート

対象環境は **Chrome DevTools MCP 経路（Antigravity CLI / IDE ローカルワークスペース / App 法人アカウント）** です（App 個人アカウントの内蔵ブラウザや SSH / Dev Container は前提が異なるため対象外）。**Node.js 22 以降**があれば外部パッケージの導入（`npm ci` 等）は不要で、リポジトリをクローンして Antigravity（`agy`）でこのフォルダを開くと `AGENTS.md` と `.agents/skills/` が自動で読み込まれます。

1. **記録する**: `/record-chrome`（または「Chrome の操作を記録して」）を実行し、提示されたコマンドを Antigravity の外の OS ターミナルで動かして業務操作を記録する（条件違いで 3 回以上推奨）。終了後は利用者が同じ外部 OS ターミナルで `node ./inspect-log.mjs --summary <file>` を実行して記録漏れを確認する（ホスト名に機微情報がない場合のみ同意のもとエージェント実行可）。
2. **ヒアリングして設計・Skill 化する**: 利用者が Antigravity の外の OS ターミナル（統合ターミナル不可）で `node ./inspect-log.mjs --pii <file>` を実行して送信可否と `sha256`・`total_events` を確認したうえで `/log-to-skill` を実行する。エージェントがログから推測したたたき台をもとに段階的にヒアリングし、業務 Skill（`<workflow-name>/SKILL.md` と `references/ledger-protocol.md`。推奨配置先: `~/.gemini/config/skills/<workflow-name>/` または社内専用非公開リポジトリ）を生成する。
3. **試運転して半自動実行する**: `chrome-recorder` クローンを閉じ、配置先①（`~/.gemini/config/`）＋ `AGENTS.md`・`GEMINI.md`・`.agents/`（レガシー含む）不在の業務専用非 Git ローカル作業フォルダ（第一候補）、または書込み保護を観測できる配置先②の社内専用非公開リポジトリ（IDE/App は Strict Mode の有無を問わず、台帳を使う場合は①＋非 Git フォルダのみ可・②は台帳なし単件かつ `/log-to-skill` §5-3 合格時のみ可）で Antigravity を開き直す（`chrome-recorder` 内では業務 Skill を実行しない）。まず保護設定（一時緩和の復元確認・`~/.gemini/` 不在時の空作成・空の台帳フォルダ・OS ACL・権限設定・更新系ドメイン［本番用・試運転用とも］の `Ask`・JS 実行ポリシー設定）を整える。次に Antigravity CLI は `/skills reload`（IDE / App は新しい会話）で読み込み、`/browser` 非実行時に `/log-to-skill` §5-3 書込み保護プローブ（`~/.gemini/` 配下・ワークスペース直下、②は `.agents/`［レガシー存在時含む］配下も含む）に合格する（以後に権限・ACL を変更した場合は再プローブ）。そのうえで台帳初回作成、Chrome の `chrome://inspect/#remote-debugging` 有効化、試運転の順に進め、合格を確認してから本番利用する（例: `/<workflow-name> 試運転: ダミー案件 X を処理して`）。接続ダイアログは 60 秒以内に **Allow** を押し、実行終了後にリモートデバッグをオフへ戻す。

## CLI での直接実行

会社 PC での導入条件（情シス書面承認・管理コンソール／ポリシー確認）や `/browser` との同時接続禁止については [.agents/skills/record-chrome/SKILL.md](.agents/skills/record-chrome/SKILL.md) を参照してください。

1. **Node.js 22 以降**が入っていることを確認する（v4 は標準の `WebSocket` / `fetch` で生 CDP 接続するため、`npm ci` などの依存パッケージ導入は不要です）:

```bash
node -v
```

2. Chrome（144 以降）で `chrome://inspect/#remote-debugging` を開き、**「Allow remote debugging for this browser instance」** をオンにする。
3. 記録を開始する（`--allow=...` または `--all` の指定が必須。`--allow=` 指定時は未許可タブへ一切 CDP アタッチしないため、複雑な SPA を閲覧中でも負荷を抑えられます。既存の非空ファイルは追記混入防止のため起動時にエラー終了し、`logs/` フォルダは自動作成されます。新規ログファイルは macOS / Linux では `0o600` で作成され、Windows では親フォルダの ACL を継承します）:

```bash
# 業務ドメインのみ記録（推奨・具体的なホスト名のみ、サブドメインも一致、カンマ後の空白不可）
node ./recorder.mjs remote-debugging://chrome logs/timeline-20261223-100000.jsonl --allow=system-a.example.com,system-b.example.com

# 全タブを記録（私用タブを閉じた状態で使用・セッションごとに別ファイル名）
node ./recorder.mjs remote-debugging://chrome logs/timeline-20261223-101000.jsonl --all
```

   ※ 既定以外の Chrome プロファイルを使う場合は `--user-data-dir=<パス>` を追加できます。なお、サイト独自の「コピー」ボタン（`navigator.clipboard.writeText()`）やページ側で `stopPropagation()` された加工コピー／別タブドラッグ等、イベント監視方式でコピー元の機密性を追跡できない経路があるため、LLM 送信前の `inspect-log.mjs --pii` 目視確認は必須です。

4. Chrome に出る「Allow remote debugging?」で **Allow** をクリックして操作を行い、終了時に `Ctrl+C` を押す。
5. Antigravity の外で起動した OS のターミナル（統合ターミナル不可）で記録の健全性と送信可否を確認する:

```bash
node ./inspect-log.mjs --summary logs/timeline-20261223-100000.jsonl
node ./inspect-log.mjs --pii logs/timeline-20261223-100000.jsonl
```

   出力が長く端末のスクロールバックを超える場合や非 ASCII 文字（日本語等）が文字化けする場合は、[.agents/skills/log-to-skill/SKILL.md](.agents/skills/log-to-skill/SKILL.md) §1 の UTF-8 ページャ手順に従ってください（Windows の `more` は日本語行をサイレント欠落させるため使用禁止、文字化け・欠落時は確認不成立）。

6. 使用後は `chrome://inspect/#remote-debugging` のチェックを外してリモートデバッグを無効に戻す。
