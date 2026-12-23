# ==========================================
# 1. Builder Stage: Compile Static Go Binary
# ==========================================
FROM golang:1.27-alpine AS builder

WORKDIR /src

RUN apk add --no-cache ca-certificates tzdata

COPY go.mod go.sum ./
RUN go mod download

COPY cmd/ ./cmd/
COPY internal/ ./internal/

RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="-s -w" -o /out/core-hr-api ./cmd/api

# ==========================================
# 2. Production Runner Stage: Minimal Non-Root Runtime
# ==========================================
FROM alpine:3.21 AS runner

RUN apk add --no-cache ca-certificates tzdata && \
    addgroup -S workhub && adduser -S -G workhub workhub && \
    mkdir -p /app/uploads && chown -R workhub:workhub /app

WORKDIR /app

ENV APP_ENV=production
ENV PORT=5050
ENV HOST=0.0.0.0
ENV APP_TIMEZONE=Asia/Yangon
ENV UPLOADS_DIR=/app/uploads
ENV AUTO_MIGRATE=true

COPY --from=builder /out/core-hr-api /app/core-hr-api

USER workhub

EXPOSE 5050

ENTRYPOINT ["/app/core-hr-api"]
