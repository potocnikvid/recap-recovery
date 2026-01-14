FROM denoland/deno:alpine-1.41.1

WORKDIR /app
COPY server.ts /app/server.ts

# Pre-cache imports (no permissions flags here)
RUN deno cache /app/server.ts

ENV PORT=8080

CMD ["run", "--allow-net", "--allow-env", "/app/server.ts"]
