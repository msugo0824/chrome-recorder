# 3シナリオ ブラインド復元結果（Antigravity サブエージェント）

## Scenario A の推測（Analyst A）
### 1. 全体の目的
郵便番号（`1500001`）から該当する地域名（`渋谷区`）を日本郵便のサイトで調べ、その市区町村名を Yahoo!天気・災害で検索して対象エリア（東京都渋谷区）の天気予報ページを開く一連の操作です。

### 2. 時系列の操作手順
1. **セッション開始**（`t=40`）：記録対象ホスト `post.japanpost.jp`, `weather.yahoo.co.jp`
2. **タブ1｜日本郵便（郵便番号検索）**：`https://www.post.japanpost.jp/service/search/zipcode/` を開き、ラジオボタン「郵便番号から地域を調べる」（`#zipcode_search`）を選択。郵便番号欄（`#zip`）に `1500001` を入力し、「該当地域を検索」でフォーム送信。結果ページ（東京都 渋谷区 神宮前の郵便番号）へ遷移。
3. **タブ1 → クリップボード**：結果ページ上のリンク `渋谷区` をコピー（`clip: 0d6d3601`）。
4. **タブ2｜Yahoo!天気・災害**：新規タブで `https://weather.yahoo.co.jp/weather/` を開き、検索欄（`#searchText`）へ `渋谷区`（`clip: 0d6d3601`）を貼り付けて検索実行（`#yjw_button_search`）。検索結果ページで「東京都渋谷区」をクリックし、天気予報ページ（`https://weather.yahoo.co.jp/weather/13/4410/13113.html`）へ遷移。

### 3. 確認質問
- 郵便番号 `1500001` の入手元と可変性
- 郵便番号検索を経由する理由と「渋谷区」だけをコピーした抽出粒度
- 検索候補が複数ある場合の都道府県照合ルール
- 最終ゴール・後続作業の有無
- タブを分けて操作した理由

---

## Scenario B の推測（Analyst B）
### 1. 全体の目的
GitHub の `microsoft/playwright` リポジトリで Issues ページを開いたうえで文字列 `"playwright"` をコピーし、別タブで開いた MDN Web Docs（日本語版）のサイト内検索に貼り付けて検索を実行している。

### 2. 時系列の操作手順
1. **セッション開始**：監視対象ホスト `github.com`, `developer.mozilla.org`
2. **Tab 1｜GitHub**：`https://github.com/microsoft/playwright` を開き、Navigation Menu の `Issues 21 (21)` をクリックして `https://github.com/microsoft/playwright/issues` へ遷移。
3. **Tab 1｜データ取得**：Navigation Menu にあるリンク `playwright` から `"playwright"` をコピー（`clip: 23e58eb0`）。
4. **Tab 2｜MDN Web Docs**：新規タブで `https://developer.mozilla.org/ja/` を開き、検索ボックス（`input[type="search"][name="q"]`、ラベル「検索」）をクリックして `"playwright"`（`clip: 23e58eb0`）を貼り付け。Enter キー押下（直後に `サイトで playwright を検索` リンクのクリックが自動発火と推測）により、`https://developer.mozilla.org/ja/search` へ遷移。

### 3. 確認質問
- 検索後の後続手順の有無
- Issues ページへ遷移した理由
- コピー対象は動的か固定か
- クエリ除去された検索結果 URL で期待通り結果が出たか
- `allow_hosts` 外の操作有無
- Enter 押下のみで十分か

---

## Scenario C の推測（Analyst C）
### 1. 全体の目的
価格.comで「ソニー ヘッドホン」を検索し、結果一覧に表示された製品名（2件）をコピーして、Yahoo!検索で順に調べる操作。

### 2. 時系列の操作手順
1. **Tab 1｜価格.com**：`https://kakaku.com/` を開き、`#query` に `ソニー ヘッドホン` を入力して検索実行（`#main_search_button`）。検索結果一覧へ遷移。
2. **Tab 1 → Tab 2｜1件目の製品名を Yahoo!検索**：Tab 1 の結果リンクから **`WH-1000XM6`** をコピー（`clip: 0f350f4d`）。Tab 2 で `https://www.yahoo.co.jp/` を開き、検索欄（`[name="p"]`）へ貼り付けて `Enter` 検索。
3. **Tab 1 → Tab 2｜2件目の製品名を Yahoo!検索**：Tab 1 の別リンクから **`MDR-3R (S) [シルバー]`** をコピー（`clip: fecf5184`）。Tab 2 の検索結果ページ上部検索欄へ既存語を置き換える形で貼り付けて `Enter` / 検索実行し、結果ページ更新。

### 3. 確認質問
- 2件の商品を選定した基準（上から順か、特定条件か、本来何件か）
- Yahoo!検索結果上での確認目的・後続処理
- `allow_hosts` 外の別アプリ操作の有無
- 2回目検索時のクリア方法（全選択上書き等はログに出ない）
- 最初の検索キーワードや件数の可変範囲
