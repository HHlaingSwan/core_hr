-- name: GetActiveIdempotencyRecord :one
SELECT
    key,
    user_id,
    method,
    path,
    status_code,
    response_body,
    expires_at
FROM idempotency_records
WHERE key = sqlc.arg(key)::text
  AND (sqlc.narg(user_id)::uuid IS NULL OR user_id = sqlc.narg(user_id)::uuid)
  AND expires_at > NOW()
LIMIT 1;

-- name: SaveIdempotencyRecord :exec
INSERT INTO idempotency_records (
    key,
    user_id,
    method,
    path,
    status_code,
    response_body,
    expires_at
) VALUES (
    $1, $2, $3, $4, $5, $6, $7
)
ON CONFLICT (key) DO NOTHING;
