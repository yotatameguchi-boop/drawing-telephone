#!/usr/bin/env bash
# Cloudflare へのデプロイを1コマンドで行う（初回のリソース作成も含む）。
# Workers 無料プランで動く構成（Workers・Durable Objects・D1 のみ）なので、カード登録は不要です。
#
#   bash scripts/deploy.sh            # staging
#   bash scripts/deploy.sh production # production
#
# 何度実行しても安全です（作成済みのリソースはそのまま使います）。
set -euo pipefail

ENV_NAME="${1:-staging}"
case "$ENV_NAME" in
  staging | production) ;;
  *)
    echo "使い方: bash scripts/deploy.sh [staging|production]" >&2
    exit 1
    ;;
esac

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORKER_DIR="$ROOT/apps/worker"
WEB_DIR="$ROOT/apps/web"
CONFIG="$WORKER_DIR/wrangler.jsonc"
SECRETS_FILE="$WORKER_DIR/.secrets.$ENV_NAME.json"

DB_NAME="drawing-telephone-$ENV_NAME"
if [ "$ENV_NAME" = staging ]; then
  PLACEHOLDER_ID="00000000-0000-0000-0000-000000000001"
else
  PLACEHOLDER_ID="00000000-0000-0000-0000-000000000002"
fi

step() { printf '\n\033[1;35m▶ %s\033[0m\n' "$1"; }
fail() {
  printf '\n\033[1;31m✖ %s\033[0m\n' "$1" >&2
  exit 1
}

# --- 前提 -------------------------------------------------------------------
step "前提を確認"
command -v node >/dev/null || fail "Node.js がありません。https://nodejs.org から v22 以上を入れてください"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || fail "Node.js v22 以上が必要です（いまは $(node -v)）"
if command -v pnpm >/dev/null; then
  PNPM=(pnpm)
else
  # corepack / グローバルインストールの権限がなくても動くように npx 経由で使う
  PNPM=(npx --yes pnpm@10.28.0)
fi
echo "node $(node -v) / pnpm: ${PNPM[*]}"

cd "$ROOT"
step "依存関係をインストール"
"${PNPM[@]}" install --frozen-lockfile

WRANGLER=("$WORKER_DIR/node_modules/.bin/wrangler")
cd "$WORKER_DIR"

step "Cloudflare にログイン"
if [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then
  # GitHub Actions などでは API トークンで認証する（ブラウザでのログインはしない）
  "${WRANGLER[@]}" whoami --json >/dev/null || fail "CLOUDFLARE_API_TOKEN が無効です"
  echo "API トークンで認証しました"
else
  "${WRANGLER[@]}" whoami --json >/dev/null 2>&1 || "${WRANGLER[@]}" login
  "${WRANGLER[@]}" whoami | grep -E "email|Account" || true
fi

# --- D1 ---------------------------------------------------------------------
step "D1: $DB_NAME"
d1_id() {
  "${WRANGLER[@]}" d1 list --json 2>/dev/null |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=JSON.parse(s.slice(s.indexOf("["))).find(d=>d.name===process.argv[1]);if(m)console.log(m.uuid)})' "$DB_NAME"
}
DB_ID="$(d1_id)"
if [ -z "$DB_ID" ]; then
  "${WRANGLER[@]}" d1 create "$DB_NAME" </dev/null
  DB_ID="$(d1_id)"
fi
[ -n "$DB_ID" ] || fail "D1 の ID を取得できませんでした"
echo "database_id = $DB_ID"
node -e '
  const fs = require("fs");
  const [file, placeholder, id] = process.argv.slice(1);
  const text = fs.readFileSync(file, "utf8");
  if (text.includes(placeholder)) {
    fs.writeFileSync(file, text.replace(placeholder, id));
    console.log("wrangler.jsonc の database_id を更新しました");
  } else if (!text.includes(id)) {
    console.error("注意: wrangler.jsonc の database_id が " + id + " と一致しません");
    process.exit(1);
  }
' "$CONFIG" "$PLACEHOLDER_ID" "$DB_ID"

# --- secret -----------------------------------------------------------------
# 優先順位: 環境変数 SESSION_SECRET → このマシンに保存済みの値 → Worker に登録済み → 新規生成
step "SESSION_SECRET"
DEPLOY_SECRETS=()
has_remote_secret() {
  "${WRANGLER[@]}" secret list --env "$ENV_NAME" --format json 2>/dev/null |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.exit(JSON.parse(s.slice(s.indexOf("["))).some(x=>x.name==="SESSION_SECRET")?0:1)}catch{process.exit(1)}})'
}
write_secret_file() {
  node -e 'console.log(JSON.stringify({SESSION_SECRET: process.argv[1] || require("crypto").randomBytes(32).toString("base64url")}))' "${1:-}" >"$SECRETS_FILE"
  chmod 600 "$SECRETS_FILE"
}
if [ -n "${SESSION_SECRET:-}" ]; then
  SECRETS_FILE="$(mktemp)"
  write_secret_file "$SESSION_SECRET"
  DEPLOY_SECRETS=(--secrets-file "$SECRETS_FILE")
  echo "環境変数の SESSION_SECRET を使います"
elif [ -f "$SECRETS_FILE" ]; then
  DEPLOY_SECRETS=(--secrets-file "$SECRETS_FILE")
  echo "保存済みの secret を使います（${SECRETS_FILE}）"
elif has_remote_secret; then
  echo "Worker に登録済みの secret をそのまま使います"
else
  if [ -n "${CI:-}" ]; then SECRETS_FILE="$(mktemp)"; fi
  write_secret_file
  DEPLOY_SECRETS=(--secrets-file "$SECRETS_FILE")
  echo "新しい secret を生成して登録します"
fi

# --- migration / build / deploy ---------------------------------------------
step "D1 migration を適用"
"${WRANGLER[@]}" d1 migrations apply "$DB_NAME" --env "$ENV_NAME" --remote

step "ビルド"
cd "$WEB_DIR"
CLOUDFLARE_ENV="$ENV_NAME" "${PNPM[@]}" exec vite build

step "デプロイ"
"${WRANGLER[@]}" deploy ${DEPLOY_SECRETS[@]+"${DEPLOY_SECRETS[@]}"}

printf '\n\033[1;32m✔ デプロイ完了！ 上に表示された https://…workers.dev の URL を開いてください\033[0m\n'
