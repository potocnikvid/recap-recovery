# Use official Deno image
FROM denoland/deno:alpine-1.41.1

# Create app dir
WORKDIR /app

# Copy source
COPY server.ts /app/server.ts

# Pre-cache dependencies for faster cold start
RUN deno cache --allow-net --allow-env /app/server.ts

# Fly provides PORT; default to 8080 locally
ENV PORT=8080

# Run the HTTP server
# --allow-net : fetch + serve
# --allow-env : env vars for secrets
CMD ["run", "--allow-net", "--allow-env", "/app/server.ts"]
