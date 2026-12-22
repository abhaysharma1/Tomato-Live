param(
  [string]$ApiPort = "3110",
  [string]$RedisDatabase = "14"
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$suffix = [guid]::NewGuid().ToString("N").Substring(0, 8)
$apiDatabase = "tomato_test_suite_$suffix"
$fixtureDatabase = "tomato_test_fixtures_$suffix"
$auditRole = "tomato_audit_$suffix"
$auditPassword = [guid]::NewGuid().ToString("N")
$jwtSecret = [guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N")
$webhookSecret = "local-webhook-" + [guid]::NewGuid().ToString("N")
$postgresAdminUrl = "postgres://tomato:tomato_dev_only@127.0.0.1:5432/$apiDatabase"

function Invoke-Checked {
  param([string]$Command, [string[]]$Arguments)
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "Command failed: $Command"
  }
}

Invoke-Checked "docker" @("compose", "exec", "-T", "postgres", "pg_isready", "-U", "tomato", "-d", "tomato_live")
Invoke-Checked "docker" @("compose", "exec", "-T", "redis-location", "redis-cli", "ping")
Invoke-Checked "docker" @("compose", "exec", "-T", "redis-queue", "redis-cli", "ping")

Invoke-Checked "docker" @("compose", "exec", "-T", "postgres", "createdb", "-U", "tomato", $apiDatabase)
Invoke-Checked "docker" @("compose", "exec", "-T", "postgres", "createdb", "-U", "tomato", $fixtureDatabase)

$roleSql = "CREATE ROLE $auditRole LOGIN PASSWORD '$auditPassword'; GRANT CONNECT ON DATABASE $apiDatabase TO $auditRole;"
Invoke-Checked "docker" @("compose", "exec", "-T", "postgres", "psql", "-U", "tomato", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", $roleSql)

$env:NODE_ENV = "development"
$env:HOST = "127.0.0.1"
$env:PORT = $ApiPort
$env:DATABASE_URL = $postgresAdminUrl
$env:REDIS_LOCATION_URL = "redis://127.0.0.1:6379/$RedisDatabase"
$env:REDIS_QUEUE_URL = "redis://127.0.0.1:6380/$RedisDatabase"
$env:ENABLE_EVAL_ENDPOINTS = "true"
$env:JWT_SECRET = $jwtSecret
$env:PAYMENT_WEBHOOK_SECRET = $webhookSecret
Invoke-Checked "corepack" @("pnpm", "db:migrate")

$grantSql = "GRANT USAGE ON SCHEMA public TO $auditRole; GRANT SELECT ON ALL TABLES IN SCHEMA public TO $auditRole;"
Invoke-Checked "docker" @("compose", "exec", "-T", "postgres", "psql", "-U", "tomato", "-d", $apiDatabase, "-v", "ON_ERROR_STOP=1", "-c", $grantSql)

$envFile = Join-Path $PSScriptRoot ".env"
$contents = @(
  "NODE_ENV=development",
  "HOST=127.0.0.1",
  "PORT=$ApiPort",
  "DATABASE_URL=$postgresAdminUrl",
  "REDIS_LOCATION_URL=redis://127.0.0.1:6379/$RedisDatabase",
  "REDIS_QUEUE_URL=redis://127.0.0.1:6380/$RedisDatabase",
  "ENABLE_EVAL_ENDPOINTS=true",
  "JWT_SECRET=$jwtSecret",
  "PAYMENT_WEBHOOK_SECRET=$webhookSecret",
  "TEST_API_BASE_URL=http://127.0.0.1:$ApiPort",
  "TEST_DATABASE_URL=postgres://$auditRole`:$auditPassword@127.0.0.1:5432/$apiDatabase",
  "TEST_FIXTURE_DATABASE_URL=postgres://tomato:tomato_dev_only@127.0.0.1:5432/$fixtureDatabase",
  "TEST_REDIS_URL=redis://127.0.0.1:6379/$RedisDatabase",
  "TEST_QUEUE_REDIS_URL=redis://127.0.0.1:6380/$RedisDatabase",
  "TEST_TARGET_ACK=disposable-local",
  "TEST_WEBHOOK_SECRET=$webhookSecret",
  "TEST_PROFILE=smoke",
  "TEST_SEED=42",
  "TEST_DRAIN_SECONDS=60",
  "TEST_REQUEST_TIMEOUT_MS=5000",
  "TEST_REPORTS_DIR=tests/reports",
  "TEST_LOAD_AUTHORIZED=false",
  "TEST_K6_PATH=C:\Program Files\k6\k6.exe"
)
Set-Content -Path $envFile -Value $contents -Encoding utf8

Write-Output "Created fresh disposable databases: $apiDatabase and $fixtureDatabase"
Write-Output "Created read-only audit role: $auditRole"
Write-Output "Private test environment written to tests/.env (gitignored)."
Write-Output "Set DOTENV_CONFIG_PATH=tests/.env before starting API/worker or running tests."
Write-Output "No database or Redis data was deleted."
