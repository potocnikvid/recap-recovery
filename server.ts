import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

function base64UrlFromBytes(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const b64 = btoa(binary);
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function isBlank(v: unknown): boolean {
  return (
    v === null ||
    v === undefined ||
    (typeof v === "string" && v.trim().length === 0)
  );
}
function stripLead(s: string): string {
  return s.startsWith("/") ? s.slice(1) : s;
}
function stripTrail(s: string): string {
  return s.endsWith("/") ? s.slice(0, -1) : s;
}

async function get(url: string, init?: RequestInit): Promise<Response> {
  return await fetch(url, init);
}
async function generateBcdnPathTokenSegment(tokenKey: string): Promise<string> {
  const expUnix = Math.round(Date.now() / 1000) + 3600;
  const slug = `${tokenKey}/${expUnix}token_path=/`; // must match backend EXACTLY
  const hashBuffer = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(slug)
  );
  const token = base64UrlFromBytes(hashBuffer);

  // This is a PATH segment (matches your Flutter logs)
  return `bcdn_token=${token}&token_path=%2F&expires=${expUnix}`;
}

// Probe with a cheap Range request (works even when HEAD is flaky)
async function probe(url: string): Promise<Response> {
  return await get(url, {
    method: "GET",
    headers: { Range: "bytes=0-0" },
  });
}

async function fetchFromCdn(host: string, tokenSeg: string, path: string) {
  const baseUrl = `${host}/${tokenSeg}/${path}`;

  // 1) probe exact
  let p = await probe(baseUrl);
  if (p.ok) return { url: baseUrl, usedPath: path };

  // If forbidden, token is wrong/expired or zone expects a different auth mode
  if (p.status === 403) return { url: baseUrl, usedPath: path, status: 403 };

  // 2) if missing, try common extensions
  if (p.status === 404) {
    for (const ext of [".jpg", ".jpeg", ".png", ".webp"]) {
      const tryPath = `${path}${ext}`;
      const tryUrl = `${host}/${tokenSeg}/${tryPath}`;
      const tp = await probe(tryUrl);
      if (tp.ok) return { url: tryUrl, usedPath: tryPath };
      if (tp.status === 403)
        return { url: tryUrl, usedPath: tryPath, status: 403 };
    }
  }

  return { url: baseUrl, usedPath: path, status: p.status };
}

async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);

  if (req.method === "GET" && url.pathname === "/health") {
    return new Response("ok");
  }

  if (req.method !== "POST" || url.pathname !== "/run") {
    return new Response(
      JSON.stringify({ error: "POST /run (or GET /health)" }),
      { status: 405, headers: { "Content-Type": "application/json" } },
    );
  }
  const startedAt = Date.now();
  try {
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ error: "Use POST" }), {
        status: 405,
      });
    }

    const TOKEN_KEY = (Deno.env.get("BUNNYCDN_TOKEN_KEY") ?? "").trim();
    if (!TOKEN_KEY) throw new Error("Missing BUNNYCDN_TOKEN_KEY");

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const BUNNYCDN_API_URL = stripTrail(Deno.env.get("BUNNYCDN_API_URL")!);
    const BUNNY_STORAGE_KEY = Deno.env.get("BUNNYCDN_AUTH_KEY")!;
    const CDN_HOST = "https://recap-prod.b-cdn.net";

    console.log("Fetching post_media rows...");
    const { data, error } = await supabase
      .from("post_media")
      .select("id, media_url, created_at")
      .eq("type", "IMAGE")
      .not("media_url", "is", null)
      .lt("created_at", "2026-01-10T10:30:18Z");

    if (error) throw error;
    console.log(`Fetched ${data.length} rows`);

    let tokenSeg = await generateBcdnPathTokenSegment(TOKEN_KEY);

    let restored = 0;
    let missing = 0;
    let forbidden = 0;
    let uploadFailed = 0;
    let processed = 0;

    for (const row of data) {
      processed++;

      // refresh token segment periodically
      if (processed % 500 === 1)
        tokenSeg = await generateBcdnPathTokenSegment(TOKEN_KEY);

      const rawPath = String(row.media_url ?? "");
      const path = stripLead(rawPath);
      if (isBlank(path)) continue;

      const { url, usedPath, status } = await fetchFromCdn(
        CDN_HOST,
        tokenSeg,
        path
      );

      if (status === 403) {
        forbidden++;
        console.warn(
          `[${processed}] CDN 403 (token/auth) row=${row.id} path=${path} url=${url}`
        );
        continue;
      }

      if (status && status !== 200 && status !== 206) {
        missing++;
        console.warn(
          `[${processed}] CDN MISS (${status}) row=${row.id} path=${path} url=${url}`
        );
        continue;
      }

      // full download (stream)
      const cdnRes = await get(url, { method: "GET" });
      if (!cdnRes.ok || !cdnRes.body) {
        missing++;
        console.warn(
          `[${processed}] CDN GET MISS (${cdnRes.status}) row=${row.id} path=${path} url=${url}`
        );
        continue;
      }

      // upload to storage at usedPath (important if we added an extension)
      const uploadRes = await fetch(`${BUNNYCDN_API_URL}/${usedPath}`, {
        method: "PUT",
        headers: {
          AccessKey: BUNNY_STORAGE_KEY,
          "Content-Type":
            cdnRes.headers.get("content-type") ?? "application/octet-stream",
        },
        body: cdnRes.body,
      });

      if (!uploadRes.ok) {
        uploadFailed++;
        const msg = await uploadRes.text().catch(() => "");
        console.error(
          `[${processed}] UPLOAD FAILED (${uploadRes.status}) usedPath=${usedPath} :: ${msg}`
        );
        continue;
      }

      restored++;
      console.log(`[${processed}] RESTORED ${usedPath}`);
    }

    const result = {
      processed,
      restored,
      missing,
      forbidden,
      uploadFailed,
      tookMs: Date.now() - startedAt,
    };
    console.log("Recovery job finished", result);

    return new Response(JSON.stringify(result), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (e) {
    console.error("Recovery job crashed", e);
    return new Response(JSON.stringify({ error: String(e) }), { status: 500 });
  }


}

const port = Number(Deno.env.get("PORT") ?? "8080");
serve(handler, { hostname: "0.0.0.0", port });
console.log(`Listening on http://0.0.0.0:${port}/`);
