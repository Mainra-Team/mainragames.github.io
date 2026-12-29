// Legacy automatic review publication is intentionally retired.
// Existing queue contents remain untouched for inspection; callers must use
// the explicit authenticated single-review action in sync-reviews instead.
// No env flag or caller (including old pg_cron/admin requests) can drain it.
Deno.serve((req: Request) => {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, content-type, x-client-info, apikey",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  return new Response(JSON.stringify({
    success: false,
    processed: 0,
    message: "Automatic review publication disabled. Existing queue preserved; publish an individual reviewed reply from the admin dashboard.",
  }), { status: 410, headers });
});
