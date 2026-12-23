# chrome-recorder

Chrome の複数タブ操作を軽量な JSONL ログに記録し、Antigravity で手順書（Skill）化・`/browser` 自動実行するためのツール一式です。

> [!WARNING]
> 記録ログ（`*.jsonl`）には、機密欄以外の入力値・コピーした文字列・開いているタブのタイトル（メール件名等）が含まれます。
> - **記録ログはそのまま公開・外部共有しないでください。**
> - `/log-to-skill` でログを読み込むと内容は LLM に送信されます。読み込み前に内容・マスク・送信可否を確認し、不要になった生ログは削除してください。
> - 実運用では必ず `--allow=` で対象ホスト名のみを限定してください（メールアドレス自動置換の対象はタイトルとダイアログ文言のみ、`--allow=` は最上位ページのホストで判定されます）。

## フォルダ構成

- `AGENTS.md` — Antigravity 常時読み込みルール（全体フロー・安全原則）
- `.agents/skills/record-chrome/SKILL.md` — 記録フェーズ用 Skill（`/record-chrome`）
- `.agents/skills/log-to-skill/SKILL.md` — ログから業務 Skill を生成する Skill（`/log-to-skill`）
- `recorder.mjs` — 操作記録スクリプト正本（v3）
- `docs/revised_spec.md` — 前提・確定事項・検証結果・ログ仕様書
- `docs/chrome_remote_debugging_guide.md` — Windows / Chrome でのリモートデバッグ疎通確認手順書
- `docs/claude_code_review.md` — 旧版（v2.1）に対する技術レビュー記録（指摘事項は v3 へ反映済み）
- `verification/` — 公開サイトでのブラインドテスト検証ログ・正解メモ・推測結果のアーカイブ（旧版 v2 系で取得）

## Antigravity でのクイックスタート

リポジトリをクローンして `npm ci`（Node.js 20+ 推奨）を実行したあと、Antigravity（`agy`）でこのフォルダを開くと `AGENTS.md` と `.agents/skills/` が自動で読み込まれます。

1. **記録する**: `/record-chrome`（または「Chrome の操作を記録して」）を実行し、提示されたコマンドを別ターミナルで動かして業務操作を記録する（条件違いで 3 回以上推奨）。
2. **Skill 化する**: `/log-to-skill`（または「記録したログから手順書を作って」）を実行し、確認質問に答えて `.agents/skills/<workflow-name>/SKILL.md` を生成する。生成後、`/skills reload` または新しい会話で読み込む。
3. **自動実行する**: Chrome で `chrome://inspect/#remote-debugging` を再度オンにし、生成した Skill と `/browser` を組み合わせて実行する（例: 「`/<workflow-name>` の手順で `/browser` を使って案件 X を処理して」）。接続ダイアログは 60 秒以内に **Allow** を押し、実行終了後にリモートデバッグをオフへ戻す。

## CLI での直接実行

1. リポジトリをクローンしたフォルダで依存パッケージを導入する（Node.js 20+ 推奨）:

```bash
npm ci
```

2. Chrome（144 以降）で `chrome://inspect/#remote-debugging` を開き、**「Allow remote debugging for this browser instance」** をオンにする。
3. 記録を開始する（`--allow=...` または `--all` の指定が必須。`logs/` フォルダは自動作成されます）:

```bash
# 業務ドメインのみ記録（推奨・ホスト名のみ指定）
node ./recorder.mjs remote-debugging://chrome logs/timeline-20261223-1000.jsonl --allow=example.com,app.example.com

# 全タブを記録（私用タブを閉じた状態で使用・セッションごとに別ファイル名）
node ./recorder.mjs remote-debugging://chrome logs/timeline-20261223-1010.jsonl --all
```

4. Chrome に出る「Allow remote debugging?」で **Allow** をクリックして操作を行い、終了時に `Ctrl+C` を押す。
5. 使用後は `chrome://inspect/#remote-debugging` のチェックを外してリモートデバッグを無効に戻す。
