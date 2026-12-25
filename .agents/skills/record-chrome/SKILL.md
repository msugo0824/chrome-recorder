---
name: record-chrome
description: >-
  Chrome の複数タブ操作を recorder.mjs で軽量な JSONL ログに記録するときに使う。
  「操作を記録して」「業務ログを取りたい」「recorder.mjs を起動して」「Chrome の操作をログにしたい」などで起動する。
---

# Chrome 操作の記録（`recorder.mjs`）

人のブラウザ操作を `recorder.mjs`（v4: 生 CDP・隔離ワールド・外部依存ゼロ）で JSONL ファイルに記録するための手順です。
接続トラブル時は [docs/chrome_remote_debugging_guide.md](../../../docs/chrome_remote_debugging_guide.md) を参照してください。

## 1. 事前確認

1. Node.js 22 以降が入っているか確認する（v4 は標準の `WebSocket` / `fetch` のみを使うため `npm ci` や外部パッケージ導入は不要）。
2. 利用者に以下を案内し、準備完了を確認する:
   - Chrome（144 以降）で `chrome://inspect/#remote-debugging` を開き、**「Allow remote debugging for this browser instance」** をオンにする。
   - 会社支給 PC の場合は、事前に**情シス・セキュリティ部門の書面承認**、管理コンソール設定（Gemini Enterprise では Browser access が既定オフの場合あり）、および `chrome://policy`（`DeveloperToolsAvailability` が `2` でないこと、`RemoteDebuggingAllowed` が禁止されていないこと）を確認する。
   - `/browser` が接続中の場合は先に終了しておく（同時接続しない）。

## 2. 記録対象と出力先の決定

1. 利用者に **記録対象の業務ドメイン（ホスト名のみ）** を確認する（例: `system-a.example.com,system-b.example.com`）。
   - `recorder.mjs` v4 は fail-closed のため、`--allow=...` または `--all` の指定が必須。`--allow=` 指定時は未許可タブへ一切 CDP アタッチしないため、複雑な SPA を閲覧中でも負荷を抑えられる。
   - `--allow=` には**ホスト名のみ**をカンマ区切りで指定する（`https://`・ポート番号・パス・**カンマ後の空白は不可**）。
   - **サブドメイン一致と iframe の注意**: `--allow=example.com` は `mail.example.com` 等のサブドメインにも一致するため、業務に関係する具体的なホスト名（例: `system-a.example.com`）を指定する。また判定は最上位ページのホストで行うため、許可ページに埋め込まれた他ドメインの iframe も記録対象になる。
   - `--all` を使う場合は、私用メール・チャット・管理画面などの無関係タブを事前に閉じるよう案内する。
2. 出力ファイル名はセッションごとに一意にする（v4 は既存の非空ファイルを指定すると追記混入防止のため起動時にエラー終了する）。
   - 例: `logs/timeline-YYYYMMDD-HHMMSS.jsonl`（秒単位で分離。親ディレクトリ `logs/` は自動作成され、`.gitignore` で除外済み）。
3. プライバシー注意を必ず伝える:
   - メールアドレス自動置換の対象は**タブタイトルとダイアログ文言のみ**（入力値・コピー内容・要素テキストは置換されない）。
   - 本番の個人情報・顧客情報の混入を避けるため、可能な限りダミー案件で記録する。

## 3. 記録の実行（既定: 利用者の別ターミナルで実行）

エージェントのシェルで常駐起動すると利用者が `Ctrl+C` を押せず、Windows の強制終了では `session_end` が欠落する。**エージェントがコマンドを組み立てて提示し、利用者が自身の別ターミナルで実行・`Ctrl+C` 終了する形を既定**とする。

1. 以下のコマンドを提示して、利用者が **Antigravity の外で起動した OS のターミナル（統合ターミナル不可）** で実行してもらう:
   ```bash
   node ./recorder.mjs remote-debugging://chrome logs/timeline-YYYYMMDD-HHMMSS.jsonl --allow=<ホスト1,ホスト2>
   ```
2. Chrome 側に **「Allow remote debugging?」** ダイアログが出るので、利用者に **Allow** をクリックしてもらう。
3. ターミナルに `recording -> ... (allow: ...) (Ctrl+C で終了)` が出たら、利用者に通常どおり業務操作を行ってもらう。
   - 業務の分岐や可変項目を見分けるため、条件の異なる案件で **3 回以上**（セッションごとに別ファイルで）記録することを推奨する。

## 4. 記録の終了とローカル確認（エージェントは生ログを読まない）

`AGENTS.md` の原則に従い、エージェントは `--pii` を実行せず、利用者が `--pii` で確認するまで生ログを直接・間接に読まない（ホスト名に機微情報が含まれないことについて利用者の同意がある場合のみ `--summary` を実行可）。

1. 操作が終わったら、実行中のターミナルで **`Ctrl+C`** を押して記録を終了する（接続を切るだけで Chrome は終了しない）。
2. 既定は利用者が **Antigravity の外で起動した OS のターミナル（統合ターミナル不可）** で以下を実行し、件数・URL ホスト名・健全性だけを確認する（入力値・コピー値・タイトルは出力されない。URL フィールドの妥当なホスト名のみ表示し、異常があれば終了コード 1 を返す。`--all` で無関係タブが含まれる場合やホスト名自体に社内機密・顧客名が含まれる場合はエージェントに実行させず、利用者が実行して `health` と件数のみ伝え、ホスト一覧は伝えない）:
   ```bash
   node ./inspect-log.mjs --summary logs/timeline-YYYYMMDD-HHMMSS.jsonl
   ```
   - 出力が `=== BEGIN ... ===` から `=== END (files_read=M/N, healthy=K/M, lines=L) ===` まで完結しており、`files_read` が指定数と一致していること
   - `health.ok` が `true`（`session_start` と `session_end` が**各 1 件**、2 件以上なら追記混入の可能性、`invalid_utf8` が警告に含まれず、`hook_failed`・`parse_error_lines`・`duplicate_keys_lines`・`noncanonical_number_lines`・`invalid_hosts`・`unknown_event_types` が 0 件、`action_events` が 1 件以上）であること（`health.ok` が `false` の場合は `/log-to-skill` §1 の読み込み可否分類に従うか、ログを録り直す）
   - `action_hosts` に対象業務ドメインが含まれていること（`start_tab_hosts` のみで `action_hosts` が空なら操作が記録できていない）
3. 記録作業を終えたら、セキュリティのため Chrome の `chrome://inspect/#remote-debugging` のチェックを外してリモートデバッグを無効に戻すよう案内する（あとで `/browser` を使う際に再度オンにする）。
4. 記録ログを業務 Skill へ変換する場合は `/log-to-skill` へ進む。Skill 化と試運転が完了し不要になった生ログ（`logs/*.jsonl`）は利用者が削除する。
