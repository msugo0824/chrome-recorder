# chrome-recorder

Chrome の複数タブ操作を軽量な JSONL ログに記録し、Antigravity で手順書（Skill）化・`/browser` 自動化するためのツール一式です。

> [!WARNING]
> 記録ログ（`*.jsonl`）には、機密欄以外の入力値・コピーした文字列・開いているタブのタイトル（メール件名等）が含まれます。
> **記録ログはそのまま公開・外部共有しないでください。** 実運用では必ず `--allow=` で対象ドメインを限定してください（メールアドレス自動置換の対象はタイトルとダイアログ文言のみ、`--allow=` は最上位ページのホストで判定されます）。

## フォルダ構成

- `recorder.mjs` — 操作記録スクリプト正本（v3）
- `docs/revised_spec.md` — 前提・確定事項・検証結果・ログ仕様書
- `docs/chrome_remote_debugging_guide.md` — Windows / Chrome でのリモートデバッグ疎通確認手順書
- `docs/claude_code_review.md` — 旧版（v2.1）に対する技術レビュー記録（指摘事項は v3 へ反映済み）
- `verification/` — 公開サイトでのブラインドテスト検証ログ・正解メモ・推測結果のアーカイブ（旧版 v2 系で取得）

## セットアップと使い方

1. リポジトリをクローンしたフォルダで依存パッケージを導入する（Node.js 20+ 推奨）:

```bash
npm ci
```

2. Chrome（144 以降）で `chrome://inspect/#remote-debugging` を開き、**「Allow remote debugging for this browser instance」** をオンにする。
3. 記録を開始する（`--allow=...` または `--all` の指定が必須）:

```bash
# 業務ドメインのみ記録（推奨）
node ./recorder.mjs remote-debugging://chrome timeline-20261222.jsonl --allow=example.com,app.example.com

# 全タブを記録（私用タブを閉じた状態で使用）
node ./recorder.mjs remote-debugging://chrome timeline-20261222.jsonl --all
```

4. Chrome に出る「Allow remote debugging?」で **Allow** をクリックして操作を行い、終了時に `Ctrl+C` を押す。
5. 使用後は `chrome://inspect/#remote-debugging` のチェックを外してリモートデバッグを無効に戻す。
