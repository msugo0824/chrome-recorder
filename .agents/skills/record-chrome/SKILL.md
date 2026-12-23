---
name: record-chrome
description: >-
  Chrome の複数タブ操作を recorder.mjs で軽量な JSONL ログに記録するときに使う。
  「操作を記録して」「業務ログを取りたい」「recorder.mjs を起動して」「Chrome の操作をログにしたい」などで起動する。
---

# Chrome 操作の記録（`recorder.mjs`）

人のブラウザ操作を `recorder.mjs`（v3）で JSONL ファイルに記録するための手順です。
接続トラブル時は [docs/chrome_remote_debugging_guide.md](../../../docs/chrome_remote_debugging_guide.md) を参照してください。

## 1. 事前確認

1. Node.js 20 以降と依存パッケージ導入済みか確認する（未導入ならリポジトリ直下で `npm ci`）。
2. 利用者に以下を案内し、準備完了を確認する:
   - Chrome（144 以降）で `chrome://inspect/#remote-debugging` を開き、**「Allow remote debugging for this browser instance」** をオンにする。
   - 会社支給 PC の場合は、事前に**情シス・セキュリティ部門の書面承認**および `chrome://policy`（`DeveloperToolsAvailability` が `2` でないこと、`RemoteDebuggingAllowed` が禁止されていないこと）を確認する。
   - `/browser` が接続中の場合は先に終了しておく（同時接続しない）。

## 2. 記録対象と出力先の決定

1. 利用者に **記録対象の業務ドメイン（ホスト名のみ）** を確認する（例: `system-a.example.com,system-b.example.com`）。
   - `recorder.mjs` v3 は fail-closed のため、`--allow=...` または `--all` の指定が必須。
   - `--allow=` には**ホスト名のみ**を指定する（`https://` やポート番号、パスは不可）。なお判定は最上位ページのホストで行うため、許可ページに埋め込まれた他ドメインの iframe も記録対象になる。
   - `--all` を使う場合は、私用メール・チャット・管理画面などの無関係タブを事前に閉じるよう案内する。
2. 出力ファイル名はセッションごとに一意にする（同一ファイルへの追記による `seq` 重複を防ぐ）。
   - 例: `logs/timeline-YYYYMMDD-HHMM.jsonl`（親ディレクトリ `logs/` は自動作成され、`.gitignore` で除外済み）。
3. プライバシー注意を必ず伝える:
   - メールアドレス自動置換の対象は**タブタイトルとダイアログ文言のみ**（入力値・コピー内容・要素テキストは置換されない）。
   - 本番の個人情報・顧客情報の混入を避けるため、可能な限りダミー案件で記録する。

## 3. 記録の実行（既定: 利用者の別ターミナルで実行）

エージェントのシェルで常駐起動すると利用者が `Ctrl+C` を押せず、Windows の強制終了では `session_end` が欠落する。**エージェントがコマンドを組み立てて提示し、利用者が自身の別ターミナルで実行・`Ctrl+C` 終了する形を既定**とする。

1. 以下のコマンドを提示して、利用者の別ターミナルで実行してもらう:
   ```bash
   node ./recorder.mjs remote-debugging://chrome logs/timeline-YYYYMMDD-HHMM.jsonl --allow=<ホスト1,ホスト2>
   ```
2. Chrome 側に **「Allow remote debugging?」** ダイアログが出るので、利用者に **Allow** をクリックしてもらう。
3. ターミナルに `recording -> ... (allow: ...) (Ctrl+C で終了)` が出たら、開始直後のログの `session_start.tabs` に対象タブが含まれているか確認し、通常どおり業務操作を行ってもらう。
   - 業務の分岐や可変項目を見分けるため、条件の異なる案件で **3 回以上**（セッションごとに別ファイルで）記録することを推奨する。

## 4. 記録の終了と後片付け

1. 操作が終わったら、実行中のターミナルで **`Ctrl+C`** を押して記録を終了する（接続を切るだけで Chrome は終了しない）。
2. 出力された `*.jsonl` を確認し、以下をチェックする:
   - 行数と `session_start` / `session_end` の有無
   - `hook_failed` が出ていないか（出ている場合は記録漏れの原因を確認）
3. 記録作業を終えたら、セキュリティのため Chrome の `chrome://inspect/#remote-debugging` のチェックを外してリモートデバッグを無効に戻すよう案内する（あとで `/browser` を使う際に再度オンにする）。
4. 記録ログを業務 Skill へ変換する場合は `/log-to-skill` へ進む。Skill 化が完了し不要になった生ログ（`logs/*.jsonl`）は削除する。
