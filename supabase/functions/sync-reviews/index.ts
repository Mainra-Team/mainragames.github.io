// supabase/functions/sync-reviews/index.ts
// Imports Play Store reviews into public.game_reviews. Publication requires a separate explicit admin action.
//
// Two modes:
//   1. Google Play Developer API — used when GOOGLE_SERVICE_ACCOUNT_JSON is set.
//      Full fidelity: paginated reviews and device/version metadata.
//   2. Public review scrape (google-play-scraper) — fallback when the service account
//      is missing, so reviews still reach the dashboard. Read-only: replies saved in
//      the dashboard stay as drafts until manually published.
// @ts-nocheck
import { createClient } from "npm:@supabase/supabase-js@2";
import gplayMod from "npm:google-play-scraper@10.1.3";

const gplay: any = (gplayMod as any).default ?? gplayMod;
const API = "https://androidpublisher.googleapis.com/androidpublisher/v3";
// Comprehensive list of locales to cover worldwide player reviews across all languages & regions
const SCRAPE_LOCALES: Array<[string, string]> = [
  ["id", "id"], // Indonesian
  ["en", "us"], // English (US)
  ["en", "gb"], // English (UK)
  ["fa", "ir"], // Persian (Farsi)
  ["ar", "sa"], // Arabic
  ["es", "es"], // Spanish
  ["pt", "br"], // Portuguese (Brazil)
  ["ru", "ru"], // Russian
  ["hi", "in"], // Hindi / India
  ["tr", "tr"], // Turkish
  ["fr", "fr"], // French
  ["de", "de"], // German
  ["ja", "jp"], // Japanese
  ["ko", "kr"], // Korean
  ["vi", "vn"], // Vietnamese
  ["th", "th"], // Thai
  ["ms", "my"], // Malay
  ["it", "it"], // Italian
  ["zh", "tw"], // Chinese (Traditional)
  ["zh", "cn"], // Chinese (Simplified)
];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, x-client-info, apikey",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function b64url(buf: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof buf === "string" ? new TextEncoder().encode(buf) : new Uint8Array(buf as ArrayBuffer);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decode the service-account private key: extract base64 DER body. */
function decodePrivateKey(pem: string): Uint8Array {
  const clean = pem.replace(/-----BEGIN[^-]+-----/g, "").replace(/-----END[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function signJwt(sa: any) {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    decodePrivateKey(sa.private_key) as unknown as ArrayBuffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: sa.token_uri || "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = `${header}.${claims}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${b64url(sig)}`;
}

async function accessToken(sa: any) {
  const jwt = await signJwt(sa);
  const res = await fetch(sa.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  if (!res.ok) throw new Error("Token exchange failed: HTTP " + res.status);
  return (await res.json()).access_token as string;
}

/** Google Play Developer API review -> DB row. */
function mapApiReview(r: any, appId: string) {
  const c = (r.comments || []).find((item: any) => item.userComment)?.userComment || {};
  const reply = (r.comments || []).find((item: any) => item.developerComment)?.developerComment || {};
  const lm = c.lastModified && (c.lastModified.seconds || c.lastModified.serverValue);

  // Safely extract string content
  let content = "";
  if (typeof c.text === "string") {
    content = c.text;
  } else if (Array.isArray(c.text)) {
    content = c.text[0] || "";
  }

  let replyText = null;
  if (typeof reply.text === "string") {
    replyText = reply.text;
  } else if (Array.isArray(reply.text)) {
    replyText = reply.text[0] || "";
  }

  const dm = c.deviceMetadata || (Array.isArray(c.deviceMetadata) ? c.deviceMetadata[0] : null) || {};
  // Device display name preference: productName (e.g. "Samsung Galaxy A05s") -> manufacturer + deviceModel -> device codename
  let deviceName = dm.productName || "";
  if (!deviceName && dm.manufacturer && (dm.deviceModel || c.device)) {
    deviceName = `${dm.manufacturer} ${dm.deviceModel || c.device}`.trim();
  }
  if (!deviceName) {
    deviceName = c.device || dm.deviceModel || null;
  }

  const row: any = {
    review_id: r.reviewId,
    game_id: appId,
    author_name: (r.authorName && (r.authorName.displayName || r.authorName)) || c.authorName || "Anonymous",
    content: content,
    star_rating: c.starRating || null,
    versionCode: c.appVersionName || (c.appVersionCode ? String(c.appVersionCode) : null),
    device: deviceName || c.device || null,
    device_name: deviceName || null,
    android_os_version: typeof c.androidOsVersion === "number" ? c.androidOsVersion : null,
    app_version_code: typeof c.appVersionCode === "number" ? c.appVersionCode : null,
    app_version_name: c.appVersionName || null,
    thumbs_up_count: typeof c.thumbsUpCount === "number" ? c.thumbsUpCount : 0,
    thumbs_down_count: typeof c.thumbsDownCount === "number" ? c.thumbsDownCount : 0,
    device_metadata: dm && Object.keys(dm).length > 0 ? dm : null,
    review_timestamp: lm ? Number(lm) * 1000 : null,
    lang: c.reviewerLanguage || c.reviewLanguage || null,
    source: "playstore",
  };
  if (replyText) {
    row.reply_text = replyText;
    const replyLm = reply.lastModified && (reply.lastModified.seconds || reply.lastModified.serverValue);
    row.replySentAt = replyLm ? new Date(Number(replyLm) * 1000).toISOString() : new Date().toISOString();
  }
  return row;
}

/** Public scrape review -> DB row. */
function mapScrapedReview(r: any, appId: string, lang: string) {
  const ts = r.date ? Date.parse(r.date) : NaN;
  const row: any = {
    review_id: r.id,
    game_id: appId,
    author_name: r.userName || "Anonymous",
    content: r.text || "",
    star_rating: typeof r.score === "number" ? r.score : null,
    versionCode: r.version || null,
    device: null,
    review_timestamp: Number.isFinite(ts) ? ts : null,
    lang,
    source: "playstore",
  };
  // A reply already published on Google must not be re-posted by the queue.
  if (r.replyText) {
    row.reply_text = r.replyText;
    row.replySentAt = r.replyDate ? new Date(r.replyDate).toISOString() : new Date().toISOString();
  }
  return row;
}

async function listApiReviews(token: string, packageName: string) {
  const out: any[] = [];
  let pageToken = "";
  const seenTokens = new Set();
  for (let page = 0; page < 12; page++) {
    const qs = new URLSearchParams({ maxResults: "50" });
    if (pageToken) qs.set("token", pageToken);
    const res = await fetch(`${API}/applications/${encodeURIComponent(packageName)}/reviews?${qs}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error("Google reviews API HTTP " + res.status);
    const data = await res.json();
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        (data.reviews !== undefined && !Array.isArray(data.reviews)) ||
        (data.tokenPagination !== undefined && (!data.tokenPagination ||
            typeof data.tokenPagination !== 'object' || Array.isArray(data.tokenPagination)))) {
        throw new Error('Invalid reviews response');
    }
    const reviews = data.reviews || [];
    if (reviews.some(review => !review || typeof review.reviewId !== 'string' || !review.reviewId.trim())) {
        throw new Error('Invalid review identity');
    }
    const next = data.tokenPagination?.nextPageToken;
    if (next !== undefined && typeof next !== 'string') throw new Error('Invalid review pagination token');
    if (next && seenTokens.has(next)) throw new Error('Review pagination repeated a token');
    out.push(...reviews.slice(0, 150 - out.length));
    if (!next || out.length >= 150) return out;
    seenTokens.add(next);
    pageToken = next;
  }
  throw new Error('Review pagination limit reached before completion');
}

async function listScrapedReviews(packageName: string) {
  const seen = new Map<string, any>();
  let succeeded = 0;
  for (const [lang, country] of SCRAPE_LOCALES) {
    try {
      const res = await gplay.reviews({
        appId: packageName,
        lang,
        country,
        sort: gplay.sort ? gplay.sort.NEWEST : 2,
        num: 120,
      });
      if (!Array.isArray(res.data)) throw new Error("Invalid scrape response");
      succeeded++;
      for (const r of res.data) {
        if (r && r.id && !seen.has(r.id)) seen.set(r.id, mapScrapedReview(r, packageName, lang));
      }
    } catch (err) {
      console.error("Public review locale failed: " + lang + "-" + country);
    }
  }
  if (!succeeded) throw new Error("All public review locales failed");
  return [...seen.values()];
}

async function requireAdmin(req: Request) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const admin = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) return { admin: null, message: "Unauthorized" };
  const { data: adm } = await admin.from("admin_users").select("user_id").eq("user_id", data.user.id).maybeSingle();
  if (!adm) return { admin: null, message: "Not an admin" };
  return { admin, message: "" };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: CORS_HEADERS,
    });
  }

  if (req.method !== "POST") return json(405, { message: "POST required" });
  let body;
  try { body = await req.json(); }
  catch (_) { return json(400, { message: "A JSON request body is required" }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json(400, { message: "A JSON object is required" });
  }
  if (body.action !== undefined && body.action !== "import" && body.action !== "reply") {
    return json(400, { message: "Unknown review action" });
  }
  if (body.appId !== undefined && (typeof body.appId !== "string" || !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(body.appId.trim()))) {
    return json(400, { message: "Invalid appId" });
  }
  if (body.action === "reply" && (typeof body.reviewId !== "string" || !body.reviewId.trim() ||
      typeof body.appId !== "string" || body.appId !== body.appId.trim() ||
      typeof body.replyText !== "string" || !body.replyText.trim() || body.replyText.trim().length > 350)) {
    return json(400, { message: "A valid reviewId, appId, and replyText (1–350 characters) are required" });
  }

  const { admin, message } = await requireAdmin(req);
  if (!admin) return json(401, { message });

  const onlyAppId = typeof body.appId === "string" && body.appId.trim() ? body.appId.trim() : "";

  // Direct single-reply post/update directly to Google Play:
  if (body.action === "reply") {
    let { reviewId, appId, replyText } = body;
    if (typeof reviewId !== "string" || typeof appId !== "string" || typeof replyText !== "string" || !reviewId || !appId || !replyText.trim()) {
      return json(400, { message: "reviewId, appId, and replyText are required" });
    }

    replyText = String(replyText).trim();
    if (replyText.length > 350) {
      return json(400, { message: "Reply exceeds 350 characters" });
    }

    const { data: target, error: targetError } = await admin.from("game_reviews")
      .select("review_id,game_id,source")
      .eq("review_id", reviewId).eq("game_id", appId).eq("source", "playstore").maybeSingle();
    if (targetError) return json(500, { message: "Cannot verify target review" });
    if (!target) return json(404, { message: "Review and app do not match a Play Store review" });
    const saRaw = (Deno.env.get("GOOGLE_SERVICE_ACCOUNT_JSON") || "").trim();
    if (!saRaw) {
      return json(400, { message: "Google service account key is not configured" });
    }
    const token = await accessToken(JSON.parse(saRaw));
    const res = await fetch(`${API}/applications/${encodeURIComponent(appId)}/reviews/${encodeURIComponent(reviewId)}:reply`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ replyText }),
    });
    if (!res.ok) {
      return json(res.status, { message: "Google Play API HTTP " + res.status });
    }
    const sentAt = new Date().toISOString();
    const { error: writeError } = await admin.from("game_reviews").update({
      reply_text: replyText, reply_timestamp: Date.now(), replySentAt: sentAt,
    }).eq("review_id", reviewId).eq("game_id", appId).eq("source", "playstore").select("review_id").single();
    if (writeError) return json(502, {
      message: "Reply published on Google Play, but dashboard write failed. Verify in Play Console; do not retry automatically.",
      published: true, replySentAt: sentAt,
    });

    return json(200, { message: "Reply posted to Google Play Store successfully!", replySentAt: sentAt });
  }

  try {
    let packages: string[] = [];
    if (onlyAppId) {
      packages = [onlyAppId];
    } else {
      packages = (Deno.env.get("PLAY_PACKAGE_NAMES") || "")
        .split(",").map((s) => s.trim()).filter(Boolean);
      if (packages.length === 0) {
        const { data: games, error: gamesError } = await admin.from("games").select("appId");
        if (gamesError) throw new Error("Cannot load Play packages");
        packages = [...new Set((games || []).map((g: any) => g.appId).filter(Boolean))] as string[];
      }
    }
    if (packages.length === 0) return json(409, { message: "No games to sync yet", mode: "none" });

    const saRaw = (Deno.env.get("GOOGLE_SERVICE_ACCOUNT_JSON") || "").trim();
    const mode = saRaw ? "developer-api" : "scrape";
    let token = "";
    if (saRaw) token = await accessToken(JSON.parse(saRaw));

    const parts: string[] = [];
    let fetched = 0;
    let failures = 0;
    for (const pkg of packages) {
      try {
      const rowsMap = new Map();

      // 1. Fetch from official Google Play API
      if (mode === "developer-api") {
        try {
          const apiRows = await listApiReviews(token, pkg);
          for (const r of apiRows) {
            const mapped = mapApiReview(r, pkg);
            if (mapped && mapped.review_id) rowsMap.set(mapped.review_id, mapped);
          }
        } catch (err: any) {
          console.error("Official review import failed");
          failures++;
          parts.push("Official review import failed for " + pkg);
        }
      }

      // 2. Fetch from scraper (covers public reviews, multiple locales, and apps with public ratings)
      try {
        const scrapedRows = await listScrapedReviews(pkg);
        for (const r of scrapedRows) {
          if (r && r.review_id && !rowsMap.has(r.review_id)) {
            rowsMap.set(r.review_id, r);
          }
        }
      } catch (err) {
        failures++;
        parts.push(`Public review scrape failed for ${pkg}`);
        console.error("Public review import failed");
      }

      let rows = Array.from(rowsMap.values());
      if (rows.length === 0) continue;

      // Group exact column shapes (API/scrape, replied/unreplied), because
      // PostgREST bulk writes require identical keys and missing fields can become NULL.
      const groups = new Map<string, any[]>();
      for (const row of rows) {
        const key = Object.keys(row).sort().join(",");
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(row);
      }

      // Insert new records without touching existing replies; then refresh
      // only non-reply metadata, preserving all local draft fields.
      for (const group of groups.values()) {
        const { error: insertError } = await admin.from("game_reviews").upsert(group, {
          onConflict: "review_id",
          ignoreDuplicates: true,
        });
        if (insertError) throw new Error("DB insert failed");
        const metadata = group.map(({ reply_text, replySentAt, reply_timestamp, ...review }) => review);
        const { error: updateError } = await admin.from("game_reviews").upsert(metadata, {
          onConflict: "review_id",
          ignoreDuplicates: false,
        });
        if (updateError) throw new Error("DB metadata refresh failed");
      }

      // Import the observed published reply only if the local reply slot is
      // completely untouched. Admin drafts (including edits of sent replies)
      // must survive concurrent sync.
      for (const row of rows.filter((row) => row.reply_text && row.replySentAt)) {
        const { error: replyError } = await admin.from("game_reviews")
          .update({ reply_text: row.reply_text, replySentAt: row.replySentAt })
          .eq("review_id", row.review_id)
          .eq("game_id", row.game_id)
          .eq("source", "playstore")
          .is("reply_text", null)
          .is("reply_timestamp", null)
          .is("replySentAt", null);
        if (replyError) throw new Error("DB published reply import failed");
      }
      fetched += rows.length;
      } catch (err: any) {
        failures++;
        parts.push("Database review import failed for " + pkg);
      }
    }

    parts.unshift(`Fetched ${fetched} reviews (${mode})`);
    parts.push("No drafts published; use the explicit single-review action");
    return json(failures ? 502 : 200, { message: parts.join(", "), mode, fetched, posted: 0, failures });
  } catch (err) {
    return json(500, { message: "Review sync failed; check configured service permissions and connectivity." });
  }
});
