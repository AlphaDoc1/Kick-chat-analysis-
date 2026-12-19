import { supabase } from "@/lib/supabase";
import { getChannel, isValidSlug, unsubscribeBroadcaster } from "@/lib/kick";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req) {
  const url = new URL(req.url);
  const sessionId = url.searchParams.get("sessionId");
  const slug = url.searchParams.get("slug");
  const checkLive = url.searchParams.get("checkLive") === "1";

  if (!sessionId || !UUID_RE.test(sessionId)) {
    return Response.json({ error: "Valid sessionId required" }, { status: 400 });
  }

  let { data: session, error: sessErr } = await supabase
    .from("sessions")
    .select("id, channel, broadcaster_id, started_at, is_active, keyword")
    .eq("id", sessionId)
    .maybeSingle();

  if (sessErr) return Response.json({ error: sessErr.message }, { status: 500 });
  if (!session) return Response.json({ error: "Session not found" }, { status: 404 });

  let streamLive = null;
  const targetSlug = (slug || session.channel || "").trim().toLowerCase();
  if (checkLive && isValidSlug(targetSlug)) {
    try {
      const ch = await getChannel(targetSlug);
      if (ch) {
        streamLive = Boolean(ch.stream?.is_live);
        if (!streamLive && session.is_active) {
          const { data: updated } = await supabase
            .from("sessions")
            .update({ is_active: false })
            .eq("id", session.id)
            .select("id, channel, broadcaster_id, started_at, is_active, keyword")
            .single();
          if (updated) session = updated;
          await unsubscribeBroadcaster(session.broadcaster_id).catch(() => {});
        }
      }
    } catch {
      // Keep polling stats even if transient Kick channel status check fails
    }
  }

  const [{ count: chattersCount, error: chErr }, { data: votes, error: vErr }] =
    await Promise.all([
      supabase
        .from("chatters")
        .select("*", { count: "exact", head: true })
        .eq("session_id", sessionId),
      supabase
        .from("votes")
        .select("username, voted_at, done_count")
        .eq("session_id", sessionId)
        .order("voted_at", { ascending: false }),
    ]);

  if (chErr) return Response.json({ error: chErr.message }, { status: 500 });
  if (vErr) return Response.json({ error: vErr.message }, { status: 500 });

  const voterList = votes || [];
  const totalHits = voterList.reduce((sum, v) => sum + (v.done_count || 1), 0);

  return Response.json({
    session: {
      id: session.id,
      channel: session.channel,
      started_at: session.started_at,
      is_active: session.is_active,
      keyword: session.keyword,
    },
    chattersCount: chattersCount || 0,
    votersCount: voterList.length,
    totalHits,
    votes: voterList,
    streamLive,
  });
}
