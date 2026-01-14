# recap-recovery
## Deploy + run (Fly.io)

### Requirements
- flyctl installed
- Fly.io account + logged in

### Set secrets
fly secrets set \
  SUPABASE_URL="..." \
  SUPABASE_SERVICE_ROLE_KEY="..." \
  BUNNYCDN_TOKEN_KEY="..." \
  BUNNYCDN_API_URL="https://storage.bunnycdn.com/<zone>" \
  BUNNYCDN_AUTH_KEY="..."

### Deploy
fly deploy

### Trigger job
curl -X POST https://<your-app>.fly.dev

### Tail logs
fly logs

### Change region (optional)
fly regions set fra

