import { scanVodCursorPages, scanVodMessageRange } from "@/lib/kick";

const MAX_RANGE_MS = 90_000;

export async function POST(req) {
  let body;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const {
    channelId,
    startMs,
    endMs,
    stepMs = 5000,
    mode,
    cursor = null,
    maxPages = 6,
  } = body || {};

  if (
    !/^\d{1,20}$/.test(String(channelId || "")) ||
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    endMs <= startMs
  ) {
    return Response.json(
      { error: "Valid channelId, startMs, and endMs required" },
      { status: 400 }
    );
  }

  try {
    if (mode === "cursor" || cursor !== null) {
      const result = await scanVodCursorPages(
        String(channelId),
        startMs,
        endMs,
        cursor,
        Math.min(8, Math.max(1, Number(maxPages) || 5))
      );
      return Response.json(result);
    }

    const safeStep = Math.max(1000, Math.min(30_000, Number(stepMs) || 5000));
    const cappedEnd = Math.min(endMs, startMs + MAX_RANGE_MS);
    const messages = await scanVodMessageRange(
      String(channelId),
      startMs,
      cappedEnd,
      safeStep
    );
    return Response.json({
      messages,
      scannedToMs: cappedEnd,
      windowsScanned: Math.ceil((cappedEnd - startMs) / safeStep),
    });
  } catch (e) {
    return Response.json({ error: e.message || "VOD scan failed" }, { status: 502 });
  }
}
