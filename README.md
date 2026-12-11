# リアルタイムお絵描き伝言ゲーム（MVP）

お題 → 絵 → 答え → 絵… と回していく伝言ゲームです。1つのQRコードを読むだけで参加でき、サーバーが自動でチームに振り分けて**チーム対抗戦**ができます（1チーム2〜8人、最大4チーム）。描いている絵は同じ部屋の全員にリアルタイムで配信されます。ゲームが終わると結果と画像を保存し、あとから結果画面で見返せます。

Cloudflare Workers の上で動きます。1部屋につき1つの Durable Object（SQLite）が進行を管理し、終わったゲームは Queue 経由で D1（検索用の情報）と R2（画像・アーカイブ）に保存します。

## 構成

```
apps/web            React SPA（Vite + Cloudflare Vite Plugin）
apps/worker         API Worker（Hono）、RoomDO、Queue consumer、D1 repository
  src/api.ts          HTTP API
  src/room/           RoomDO（1部屋 = 1 DO、SQLite に全状態を保存）
  src/archive/        Queue consumer、SVG 描画、R2 保存
  src/db/             D1 repository
  migrations/         D1 SQL migrations
  test/               Workers Vitest
packages/protocol   WebSocket イベントの型と、HTTP/WS 共有の Zod スキーマ
```

| 用途     | 採用したもの                                                          |
| -------- | --------------------------------------------------------------------- |
| 言語     | TypeScript（strict、`noUncheckedIndexedAccess`）                      |
| モノレポ | pnpm workspaces（lockfile でバージョン固定）                          |
| フロント | React 19 + Vite 8 + `@cloudflare/vite-plugin` 1.72                    |
| API      | Hono 5、入力検証は Zod 4                                              |
| 実行環境 | Cloudflare Workers、SQLite backed Durable Objects、D1、R2、Queues     |
| テスト   | Vitest 5 + `@cloudflare/vitest-plugin`（テストを workerd の中で実行） |
| 描画     | Canvas 2D API + Pointer Events                                        |
| 設定     | Wrangler JSONC（`apps/worker/wrangler.jsonc`）                        |

ORM、UI キット、状態管理ライブラリ、WebSocket ラッパーは使っていません。

> **Vite Plugin を 1.x にしている理由**
> `@cloudflare/vite-plugin` 2.x は Wrangler の設定ファイルを読まず、`cloudflare.config.ts` を必須にしています。公式の React テンプレート（create-cloudflare）は今も `@cloudflare/vite-plugin@^1.72.1` と `wrangler.jsonc` の組み合わせを使っているため、それに合わせました。`assets.directory` は書いておらず、client のビルド出力はプラグインが管理します。

## ローカルで動かす

必要なもの：Node.js 22 以上、pnpm 10

```bash
pnpm install
```

secret を用意します。`.dev.vars` は Git に含めません。

```bash
cp apps/worker/.dev.vars.example apps/worker/.dev.vars
```

```bash
openssl rand -base64 32
```

出力された値を `apps/worker/.dev.vars` の `SESSION_SECRET=` の後ろに貼ってください。

ローカルの D1 に migration を適用します。`vite dev` と同じ保存先（`apps/web/.wrangler/state`）に作られます。

```bash
pnpm db:migrate:local
```

開発サーバーを起動します。Worker・DO・D1・R2・Queue はすべて workerd の中でローカルに動きます。

```bash
pnpm dev
```

http://localhost:5173 を開きます。参加情報はブラウザの localStorage に保存されるため、**2人目は別のブラウザかシークレットウィンドウで**同じ部屋に参加してください。

## チェック

```bash
pnpm check
```

`format:check` → `lint` → `typecheck` → Workers Vitest → production ビルドを順に実行します。個別に実行するときは `pnpm format`、`pnpm lint`、`pnpm typecheck`、`pnpm test`、`pnpm build:production` を使います。

`wrangler.jsonc` を変更したら、binding の型を生成し直してください（`apps/worker/worker-configuration.d.ts`）。

```bash
pnpm cf-typegen
```

## しくみ

### 部屋と認証

- 部屋を作ると、DO の ID を `newUniqueId()` で発行し、公開用の6文字の部屋コードとの対応を D1 の `rooms` テーブルに保存します。DO の ID はクライアントに渡しません。期限切れのコードは再利用されます。
- 参加すると、プレイヤートークン（256bit）を発行します。サーバーには SHA-256 のハッシュだけを保存します。
- WebSocket に接続するときは、トークンを `POST /api/rooms/:code/ticket` で **60秒・1回限りのチケット**（`SESSION_SECRET` による HMAC 署名、DO の ID とプレイヤー ID に紐づく）に交換し、`?ticket=` に付けて接続します。トークン自体を URL に載せないためです。
- 1人につき接続は1本です。別のタブで開くと古い接続は閉じられます。

### チーム分け（QR 1つで自動）

- ロビーには部屋の URL（`/r/:code`）の QR コードを表示します。全員が同じ QR を読みます。
- 参加した時点で、サーバーが**人数がいちばん少ないチーム**に入れます（同数ならチーム番号の小さい方）。チームが偏ることはありません。
- ホストはロビーでチーム数（なし／2／3／4）を変えられます。変えると、参加順に `i % チーム数` で全員を配り直します。
- 全チームが2人以上そろうとスタートできます。

### 進行（サーバー主導）

- ラウンドは「書く → 描く → 当てる → 描く…」の順で、いちばん人数の多いチームの人数分（最低3ラウンド）続きます。冊子（chain）は**チームの中だけ**で回ります。誰がどの冊子を担当するかはサーバーが決めます。
- チームが2つ以上のときは、最後のラウンドのあとに**判定タイム**（`VOTE_SECONDS`）があります。各自が、ほかのチームの冊子を1つずつ見て「伝わった！／伝わらなかった」を判定します（自分のチームは判定できません。締め切りまでは変更できます）。チームの得点は、そのチームの冊子が受けた「伝わった」の割合（0〜100点）です。全員が判定し終えるか、締め切りが来ると終了です。
- 締め切りは DO の alarm で管理します。時間切れの人の分は空欄で埋めて次へ進みます。描画は時間切れまでに描いた分がそのまま提出されます。
- サーバーは次の項目を検証します。違反した場合は `error` を返して処理しません。

| 検証     | 内容                                                                                   |
| -------- | -------------------------------------------------------------------------------------- |
| 参加権限 | チケット（署名・期限・使い捨て・部屋の一致）                                           |
| 手番     | ラウンド番号、そのラウンドの種類（書く／描く）、提出済みかどうか、締め切り             |
| スキーマ | Zod（`packages/protocol`）。座標は 800×600 の範囲内の整数                              |
| サイズ   | 1メッセージ 32KiB、1バッチ 32セグメント、1セグメント 256点、1枚の絵は合計 12,000点まで |
| 頻度     | 接続ごとのトークンバケット（瞬間 40、毎秒 20）                                         |
| HTTP     | ボディ 4KiB まで                                                                       |

### 描画の配信と再接続

- クライアントは Pointer Events（coalesced events を含む）で点を集め、80ms ごとにまとめて `stroke` メッセージで送ります。
- イベントの流れ（stream）はチームごとに1本あり、`seq` は stream ごとに単調増加します。描画イベントは描いた人のチームの stream にだけ流し、参加・提出・ラウンド切り替えなどは全チームの stream に流します。ほかのチームの絵は、判定タイムまで届きません。
- サーバーは SQLite に保存してから、`seq` を付けて配信します。自分のバッチは、サーバーから戻ってきた時点で確定させます。
- 再接続すると、クライアントは最後に適用した `seq` と stream を `hello` で送ります（stream が今のチームと違えば snapshot を返します）。サーバーは次のどちらかを返します。
  - その後のイベントが手元に残っていて、ラウンドの切り替えをまたいでいなければ、差分（`delta`）を返します。
  - 差分が残っていない、500件を超える、ラウンドやゲームの開始・終了をまたいでいる場合は、最新の状態を SQLite から組み立てた `snapshot` を返します。
- クライアントは `seq` の抜けを見つけると、その場で再同期を要求します。
- WebSocket は Hibernation API で受けています。DO が退避・再起動しても、状態はすべて SQLite から復元されます。`ping`/`pong` は DO を起こさずにランタイムが応答します。

### ゲーム終了後の保存

```
RoomDO ──(completionId, 参加者)──▶ Queue ──▶ consumer
                                              ├─ D1: games を pending にし、参加者を登録
                                              ├─ RoomDO から全データを RPC で取得
                                              ├─ R2: 描画を SVG で保存、archive.json を保存
                                              ├─ D1: entries を登録し complete に（1つの batch）
                                              └─ RoomDO に結果を通知 → 部屋の全員に配信
```

- `completionId`（ゲーム開始時に採番する UUID）で冪等にしています。R2 のキーは決め打ちで、D1 への書き込みは upsert です。完了済みのメッセージが再配送されても何もしません。
- 保存状態は D1 の `games.status` に `pending` / `complete` / `failed` で記録します。失敗すると `failed` と `last_error` を書き、Queue に指数バックオフ（5秒〜最大300秒）で再試行させます。10回失敗すると DLQ に移ります。
- Queue への送信に失敗した場合は、DO が alarm で30秒ごとに送り直します。保存が終わるまで DO のデータは消しません。
- 画像（SVG）は、サーバーが検証済みのストロークから生成します。結果画面へは15分有効の署名付き URL で配信します。

### 結果の閲覧権限

`GET /api/games/:id` には `Authorization: Bearer <プレイヤートークン>` が必要です。そのゲームの参加者（D1 の `game_players.token_hash`）でなければ 403 を返します。存在しないゲームにも同じ 403 を返すので、ID の存在を探ることはできません。クライアントは参加したゲームのトークンを localStorage に保存しておき、トップページの「これまでの結果」から開き直せます。

## 環境

`apps/worker/wrangler.jsonc` で環境ごとにリソースを分けています。Durable Object の namespace は Worker 名ごとに別になるため、環境間で共有されません。

|        | development（ローカル）             | staging                                 | production                                 |
| ------ | ----------------------------------- | --------------------------------------- | ------------------------------------------ |
| Worker | `drawing-telephone`                 | `drawing-telephone-staging`             | `drawing-telephone-production`             |
| D1     | `drawing-telephone-dev`             | `drawing-telephone-staging`             | `drawing-telephone-production`             |
| R2     | `drawing-telephone-archive-dev`     | `drawing-telephone-archive-staging`     | `drawing-telephone-archive-production`     |
| Queue  | `drawing-telephone-completions-dev` | `drawing-telephone-completions-staging` | `drawing-telephone-completions-production` |
| DLQ    | `…-dev-dlq`                         | `…-staging-dlq`                         | `…-production-dlq`                         |

環境変数（`vars`）：

| 名前             | 既定値 | 意味                                   |
| ---------------- | ------ | -------------------------------------- |
| `ENVIRONMENT`    | 環境名 | `/api/health` とログに出す             |
| `WRITE_SECONDS`  | 45     | 書く・当てるラウンドの制限時間（秒）   |
| `DRAW_SECONDS`   | 90     | 描くラウンドの制限時間（秒）           |
| `VOTE_SECONDS`   | 60     | 判定タイムの制限時間（秒）             |
| `ROOM_TTL_HOURS` | 24     | 部屋コードと DO のデータを保持する時間 |

### 必要な secret

| 名前             | 用途                                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `SESSION_SECRET` | WebSocket チケットと、画像の署名付き URL に使う HMAC 鍵。16文字以上。`openssl rand -base64 32` で生成してください |

secret はソースコードにも `wrangler.jsonc` にも書きません。ローカルでは `apps/worker/.dev.vars`、Cloudflare では `wrangler secret put` で設定します。`wrangler.jsonc` の `secrets.required` に宣言しているので、設定し忘れると警告が出ます。secret がない、または短すぎる場合、部屋の作成・WebSocket 接続・画像の配信はエラーになります（fail closed）。

鍵を入れ替えると、発行済みのチケットと画像 URL が無効になります。どちらも短命で、クライアントが自動で取り直すため、影響は一時的です。プレイヤートークンはハッシュで照合しているので影響を受けません。

## Cloudflare へのデプロイ

コマンドは `apps/worker` で実行します。ここでは staging の例を示します。production は `staging` を `production` に読み替えてください。最初に `pnpm exec wrangler login` が必要です。

### かんたんデプロイ（おすすめ）

次の1コマンドで、ログイン → D1・R2・Queue の作成 → `wrangler.jsonc` の `database_id` の書き換え → `SESSION_SECRET` の生成 → migration の適用 → ビルド → デプロイ までを行います。何度実行しても安全です。

```bash
bash scripts/deploy.sh            # staging
bash scripts/deploy.sh production # production
```

- 必要なもの：Node.js 22 以上。pnpm がなくても `npx` 経由で動きます。
- `SESSION_SECRET` は `apps/worker/.secrets.<env>.json` に生成し、デプロイ時に `--secrets-file` で登録します（このファイルは `.gitignore` 済み）。
- 書き換えた `wrangler.jsonc` の `database_id` はコミットしてかまいません（秘密情報ではありません）。

以下は、同じことを手で行う場合の手順です。

### 1. リソースを作る（初回のみ）

```bash
cd apps/worker
```

```bash
pnpm exec wrangler d1 create drawing-telephone-staging
```

表示された `database_id` を、`wrangler.jsonc` の `env.staging.d1_databases[0].database_id` に書きます（今は仮の値が入っています）。D1 の ID は秘密情報ではないので、コミットして構いません。

```bash
pnpm exec wrangler r2 bucket create drawing-telephone-archive-staging
```

```bash
pnpm exec wrangler queues create drawing-telephone-completions-staging
```

```bash
pnpm exec wrangler queues create drawing-telephone-completions-staging-dlq
```

### 2. secret を設定する

```bash
pnpm exec wrangler secret put SESSION_SECRET --env staging
```

### 3. D1 に migration を適用する

```bash
pnpm db:migrate:staging
```

### 4. ビルドしてデプロイする

リポジトリのルートで実行します。

```bash
pnpm deploy:staging
```

中では `CLOUDFLARE_ENV=staging vite build` を実行し、Vite Plugin が staging 用にまとめた設定（`apps/web/dist/…/wrangler.json`）を作ります。そのあと `apps/web` で `wrangler deploy` を実行します。DO の SQLite クラスは `migrations`（`v1`、`new_sqlite_classes`）によって初回のデプロイで作られます。

デプロイ後の確認：`https://<Worker の URL>/api/health` が `{"ok":true,"environment":"staging"}` を返せば成功です。

## 運用ログ

`observability.enabled` を有効にしており、ログはすべて1行の JSON（`level`、`event` と付随する項目）で出力しています。Cloudflare ダッシュボードの Workers Observability で、`event` を条件に検索できます。

| event                                              | level     | 意味                                              |
| -------------------------------------------------- | --------- | ------------------------------------------------- |
| `room.created` / `room.joined`                     | info      | 部屋の作成と参加                                  |
| `ws.connected` / `ws.closed` / `ws.error`          | info/warn | 接続の状態（`closeCode` 付き）                    |
| `game.started` / `round.timeout` / `game.finished` | info      | 進行                                              |
| `completion.enqueued`                              | info      | Queue への送信に成功                              |
| `completion.enqueue_failed`                        | error     | Queue への送信に失敗（DO が30秒後に再送）         |
| `archive.archived` / `archive.duplicate`           | info      | 保存に成功、または再配送を無視                    |
| `archive.failed`                                   | error     | 保存に失敗（`attempts` と `retryInSeconds` 付き） |
| `archive.invalid_message`                          | error     | スキーマに合わないメッセージを破棄                |
| `room.cleanup_deferred`                            | warn      | 保存が終わっていないため、部屋の削除を1時間延期   |
| `room.deleted`                                     | info      | 期限切れの部屋を削除                              |
| `ws.handler_failed` / `http.unhandled`             | error     | 想定外の例外                                      |

保存に失敗しているゲームは、D1 で確認できます。

```bash
pnpm exec wrangler d1 execute DB --env staging --remote --command "SELECT completion_id, attempts, last_error, updated_at FROM games WHERE status != 'complete' ORDER BY updated_at"
```

DLQ に移ったメッセージは、原因を直したあとに Cloudflare ダッシュボードの Queues から元の Queue へ送り直せます。consumer は冪等なので、何度送り直しても問題ありません。

## 既知の制約・今後の課題

- 描くラウンド中は、同じチームのキャンバスがライブで見えます。
- ホストもプレイヤーとして参加します。司会専用（プロジェクター表示用）のモードはありません。
- チーム分けは自動のみです。ホストが個別に入れ替える機能はありません。
- アカウントはありません。結果を見られるのは、参加したブラウザ（localStorage）だけです。
- 部屋コードと DO の対応（D1 `rooms`）の古い行は、コードが再利用されるときに上書きされます。定期的に削除する処理はありません。
- 1人で複数のタブを開いた場合は、最後に開いたタブだけが接続されます。
