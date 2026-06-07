# ghost-google-indexing

![ghost-google-indexing](logo.webp)

Lightweight sidecar that listens for [Ghost](https://ghost.org) webhook events and notifies the [Google Indexing API](https://developers.google.com/search/apis/indexing-api/v3/quickstart) to re-crawl changed URLs immediately, rather than waiting for Googlebot's natural crawl schedule.

> **Note:** The Google Indexing API is officially documented for `JobPosting` and `BroadcastEvent` structured data. In practice, it triggers crawls for regular blog pages too (confirmed — Google returns HTTP 200 and pages get re-indexed), but there's no guarantee Google will honor this indefinitely. If it stops working, the fallback is sitemap-based discovery (which Ghost already handles).

## How it works

1. You publish, update, or unpublish a post/page in Ghost Admin
2. Ghost fires a webhook to this service (via your reverse proxy)
3. The service extracts the content URL from the payload
4. It calls the Google Indexing API with `URL_UPDATED` or `URL_DELETED`
5. Google prioritizes crawling that URL

Features:
- **Webhook authentication** via shared secret (query parameter)
- **Deduplication** — Ghost sometimes fires duplicate events; the service skips repeats within a 5-minute window (keyed by URL + action)
- **Large payload support** — Ghost sends the full post object in webhooks (easily 200KB–1MB); the service accepts up to 5MB

## Full setup guide

### 1. Google Cloud — create project and enable APIs

1. Go to [Google Cloud Console](https://console.cloud.google.com)
2. Create a new project (or use an existing one)
3. Enable the **Web Search Indexing API**: [direct link](https://console.cloud.google.com/apis/library/indexing.googleapis.com)
4. Enable the **Google Site Verification API**: [direct link](https://console.cloud.google.com/apis/library/siteverification.googleapis.com) — needed for step 3 below

### 2. Google Cloud — create a Service Account

1. Go to [IAM → Service Accounts](https://console.cloud.google.com/iam-admin/serviceaccounts)
2. Click **Create Service Account**
3. Name it something descriptive (e.g., `ghost-indexing`)
4. Click **Done** (no IAM roles needed — the permission that matters is in Search Console, not GCP)
5. Click on the newly created service account
6. Go to the **Keys** tab → **Add Key** → **Create new key** → **JSON**
7. Save the downloaded `.json` file — this is your credentials file

### 3. Search Console — add the Service Account as Owner

**Important:** The Google Search Console web UI has a known bug (since ~May 2024) that rejects Service Account emails with "email not found". Both the new UI and the legacy UI are broken. The workaround is to use the **Site Verification API** to have the Service Account verify itself via DNS.

A helper script is included in `scripts/verify-site-ownership.py`.

**Install dependencies** (one-time):

```bash
pip install google-api-python-client google-auth
```

**Step 1 — Get the DNS token:**

```bash
python3 scripts/verify-site-ownership.py \
  --credentials /path/to/your-credentials.json \
  --domain yourdomain.com \
  get-token
```

This prints a `google-site-verification=...` value.

**Step 2 — Add a TXT record** in your DNS provider (Cloudflare, Route53, etc.):

| Type | Name | Value |
|------|------|-------|
| TXT  | `@`  | `google-site-verification=xxxx...` (the value from step 1) |

**Step 3 — Wait ~1-2 minutes for DNS propagation, then verify:**

```bash
python3 scripts/verify-site-ownership.py \
  --credentials /path/to/your-credentials.json \
  --domain yourdomain.com \
  verify
```

On success, the Service Account is now a **Verified Owner** in Search Console, and Indexing API calls will work.

### 4. Deploy the sidecar

Place the credentials JSON file alongside your `docker-compose.yml` and add the service:

```yaml
google-indexing:
  build: ./ghost-google-indexing
  container_name: aipster-google-indexing
  restart: unless-stopped
  network_mode: host
  environment:
    - PORT=2372
    - SITE_URL=https://yourdomain.com
    - WEBHOOK_SECRET=${GOOGLE_INDEXING_WEBHOOK_SECRET}
    - GOOGLE_APPLICATION_CREDENTIALS=/app/credentials.json
  volumes:
    - ./your-credentials.json:/app/credentials.json:ro
  healthcheck:
    test: ["CMD", "wget", "-qO-", "http://127.0.0.1:2372/healthz"]
    interval: 30s
    timeout: 5s
    retries: 3
```

Generate a random webhook secret and add it to your `.env`:

```bash
echo "GOOGLE_INDEXING_WEBHOOK_SECRET=$(openssl rand -hex 24)" >> .env
```

Build and start:

```bash
docker compose up -d --build google-indexing
```

Verify it's running:

```bash
curl http://127.0.0.1:2372/healthz
# → {"status":"ok","stats":{"notified":0,"errors":0,"deduped":0}}
```

### 5. Reverse proxy — route webhooks through your domain

**Ghost 6 blocks webhook delivery to all private/loopback IPs** (127.0.0.1, 192.168.x.x, 10.x.x.x, etc.) as SSRF protection. The only exception is when the webhook URL's hostname matches Ghost's configured site URL. So webhooks must go through your public domain and reverse proxy.

In **Nginx Proxy Manager** (or your reverse proxy of choice), add a **Custom Location** on your domain's existing proxy host:

| Field | Value |
|-------|-------|
| Location | `/webhook` |
| Forward Hostname | `127.0.0.1` |
| Forward Port | `2372` |
| Scheme | `http` |

This routes `https://yourdomain.com/webhook/...` to the sidecar while everything else continues going to Ghost.

### 6. Ghost — configure webhooks

In Ghost Admin → **Settings** → **Integrations** → click **Add custom integration** → name it "Google Indexing".

Then add these webhooks (replace `YOUR_SECRET` and `yourdomain.com`):

| Event | Target URL |
|-------|-----------|
| Post published | `https://yourdomain.com/webhook/updated?secret=YOUR_SECRET` |
| Post published & updated | `https://yourdomain.com/webhook/updated?secret=YOUR_SECRET` |
| Page published | `https://yourdomain.com/webhook/updated?secret=YOUR_SECRET` |
| Page published & updated | `https://yourdomain.com/webhook/updated?secret=YOUR_SECRET` |
| Post unpublished | `https://yourdomain.com/webhook/deleted?secret=YOUR_SECRET` |
| Page unpublished | `https://yourdomain.com/webhook/deleted?secret=YOUR_SECRET` |

### 7. Test end-to-end

Edit any published post in Ghost Admin and save. Then check the sidecar logs:

```bash
docker logs aipster-google-indexing --tail 10
# → [indexed] URL_UPDATED https://yourdomain.com/your-post-slug/ → HTTP 200
```

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `2372` | HTTP server port |
| `SITE_URL` | `https://aipster.com` | Base URL prepended to relative paths from Ghost |
| `WEBHOOK_SECRET` | *(empty)* | Shared secret for authenticating Ghost webhooks (via `?secret=` query param). If unset, endpoints are unauthenticated (not recommended). |
| `GOOGLE_APPLICATION_CREDENTIALS` | *(none)* | Path to the Google Service Account JSON key file |

## Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/healthz` | Health check — returns `{ status, stats: { notified, errors, deduped } }` |
| `POST` | `/webhook/updated?secret=xxx` | Notify Google to crawl a URL (`URL_UPDATED`) |
| `POST` | `/webhook/deleted?secret=xxx` | Notify Google a URL was removed (`URL_DELETED`) |

## Troubleshooting

### Ghost logs `URL_PRIVATE_INVALID`

Ghost is trying to deliver the webhook directly to a private IP. You need to route webhooks through your public domain via a reverse proxy. See step 5 above.

### Ghost logs `ERR_NON_2XX_3XX_RESPONSE` / `400 Bad Request`

The sidecar's body size limit may be too low. Ghost sends the full post object in webhook payloads (easily hundreds of KB). The default limit in `server.js` is 5MB, which should be sufficient.

### Sidecar logs `[warning] Could not extract URL from webhook payload`

The webhook payload didn't contain a `post.current.url` or `page.current.url` field. This can happen if Ghost sends an unexpected payload format. Check the Ghost version and webhook event type.

### Google returns a non-200 status

Check that the Service Account is a verified Owner in Search Console (step 3). If you get 403, the ownership verification likely didn't complete. Re-run the `verify` script.

## License

MIT
