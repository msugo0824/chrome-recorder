# Windows / Chrome での `remote-debugging://chrome` および `/browser` 疎通確認手順

検証済みの動作環境:
- Node.js 20 以降（検証: v24.12.0）
- Google Chrome 144 以降（検証: 158 系）

> [!IMPORTANT]
> 古いバージョンの `playwright-core`（1.62 系等）は `remote-debugging://chrome` スキームに未対応です。必ず下記のとおり作業フォルダに最新の `playwright-core`（1.66.1 以降）をインストールして実行してください。

---

## Step 1: 記録用フォルダと `playwright-core` の準備

PowerShell でクローンしたフォルダで依存パッケージをインストールします。

```powershell
cd <クローンしたフォルダ>
npm ci
```

導入されたバージョンを確認します（`1.66.1` 以上であること）:

```powershell
node -p "require('./node_modules/playwright-core/package.json').version"
```

---

## Step 2: 普段の Chrome でリモートデバッグを有効にする

1. 普段使っている **Google Chrome** を通常どおり起動します。
2. アドレスバーに `chrome://inspect/#remote-debugging` と入力して開きます。
3. **「Allow remote debugging for this browser instance」** にチェックを入れます。
4. （確認）PowerShell で `DevToolsActivePort` が生成されたことを確認します:

```powershell
Get-Content "$env:LOCALAPPDATA\Google\Chrome\User Data\DevToolsActivePort"
```

ポート番号（1行目）と `/devtools/browser/...`（2行目）が表示されれば準備完了です。

---

## Step 3: `recorder.mjs` の疎通テスト（普段の Chrome）

1. Chrome 上でテスト用のタブを 2 つ開きます（例: タブA と タブB）。
2. PowerShell で記録を開始します（v3 以降は `--allow=...` または `--all` の明示が必須です）:

```powershell
# 対象ドメインを絞る場合（推奨）
node .\recorder.mjs remote-debugging://chrome timeline.jsonl --allow=yahoo.co.jp,weather.yahoo.co.jp

# 全タブを対象にする場合
node .\recorder.mjs remote-debugging://chrome timeline.jsonl --all
```

3. Chrome 側に **「Allow remote debugging?」** ダイアログが出るので、**「Allow」** をクリックします。
4. ターミナルに `recording -> timeline.jsonl (allow: ... / all tabs) (Ctrl+C で終了)` と表示され、Chrome 上部に「Chrome is being controlled by automated test software」のバナーが出ます。
5. 以下の操作を一通り試します:
   - タブA で文字を選択してコピー（`Ctrl+C`）
   - タブB へ切り替え（タブクリックまたは `Ctrl+Tab`）
   - タブB の入力欄へ貼り付け（`Ctrl+V`）
   - 日本語 IME で文字を入力・変換確定して欄の外をクリック
6. ターミナルに戻り **`Ctrl+C`** で終了します（Chrome 自体は終了せず接続だけ切れます）。
7. `timeline.jsonl` を確認します:

```powershell
Get-Content .\timeline.jsonl
```

### 確認チェックリスト
- [ ] 先頭行に `session_start` と開始時の対象タブ一覧が出ている（`--allow` 指定時は許可ドメインのタブのみ）
- [ ] タブ切替時に `tab_activated` が 1 回ずつ（重複せず）記録されている
- [ ] `copy` と `paste` で同じ `clip.id` が記録されている
- [ ] 日本語入力の確定値だけが `input_commit` に 1 行で残っている
- [ ] 最終行に `session_end` が記録されている

---

## Step 4: Antigravity `/browser` の疎通テスト

> [!WARNING]
> Step 3 の `recorder.mjs` を必ず `Ctrl+C` で終了してから `/browser` を試してください（同時接続すると許可ダイアログの競合やセッション制限に引っかかる可能性があります）。

1. Antigravity のチャットで `/browser` を使い、開いているタブ一覧の確認や簡単な参照を指示します（例: 「開いているタブのタイトルを一覧にして」）。
2. Chrome 側に **「Allow remote debugging?」** ダイアログが出たら **60 秒以内** に **「Allow」** をクリックします。
3. 未許可ドメインへアクセスする際、Antigravity 側に `Allow executing actions on this URL?` が出ます。業務に使うドメインだけ **Always allow** に登録します（無関係のサイトは許可しない）。
4. 業務サイトが SSO / ログインを要する場合は、`/browser` 実行前に普段の Chrome でログインを済ませておきます（Google / Microsoft / Okta 等の認証ページは Protected Domains のため自動操作不可）。

---

## トラブルシューティング

| 症状 | 原因と対処 |
|---|---|
| `Could not connect to chrome: DevToolsActivePort file not found` | Chrome が起動していないか、`chrome://inspect/#remote-debugging` のチェックが外れています。Step 2 を再確認してください。 |
| `Unexpected status ...` や `http://remote-debugging://chrome` エラー | `playwright-core` のバージョンが古いです。Step 1 で `1.66.1` 以上が入っているか確認してください。 |
| 許可ダイアログをクリックする前にタイムアウトする | Chrome 144+ の接続許可は待ち時間が短い（`/browser` は 60 秒）ため、コマンド実行直後に Chrome ウィンドウを手前に出して「Allow」を押してください。 |
| 業務 PC で `chrome://inspect/#remote-debugging` がグレーアウト／無効 | 会社の Chrome ポリシー（`DeveloperToolsAvailability` 等）で禁止されています。`chrome://policy` を開いて設定状況を確認してください。 |
