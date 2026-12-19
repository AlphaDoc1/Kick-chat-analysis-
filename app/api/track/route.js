import { supabase } from "@/lib/supabase";
import { getChannel, isValidSlug, subscribeChat, unsubscribeBroadcaster } from "@/lib/kick";
import { encodeKeywords } from "@/lib/keywords";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeKeywords(list) {
  if (!Array.isArray(list)) return ["done"];
  const cleaned = list
    .map((k) => String(k || "").trim().slice(0, 50))
    .filter(Boolean)
    .slice(0, 20);
  return cleaned.length > 0 ? cleaned : ["done"];
}

export async function POST(req) {
  let body;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const slug = String(body?.slug || "").trim().toLowerCase();
  if (!isValidSlug(slug)) {
    return Response.json({ error: "Valid channel slug required" }, { status: 400 });
  }

  const ch = await getChannel(slug);
  if (!ch) return Response.json({ error: "Channel not found" }, { status: 404 });

  const bid = String(ch.broadcaster_user_id);
  const encodedKeyword = encodeKeywords(
    sanitizeKeywords(body?.keywords?.length ? body.keywords : [body?.keyword || "done"]),
    body?.matchMode === "exact" ? "exact" : "word"
  );

  await supabase
    .from("sessions")
    .update({ is_active: false })
    .eq("broadcaster_id", bid);

  const { data: session, error } = await supabase
    .from("sessions")
    .insert({
      channel: ch.slug,
      broadcaster_id: bid,
      keyword: encodedKeyword,
    })
    .select("id, channel, started_at, is_active, keyword")
    .single();

  if (error) return Response.json({ error: error.message }, { status: 500 });

  const sub = await subscribeChat(bid);
  return Response.json({
    session,
    subscribed: sub.ok,
    kickError: sub.ok ? null : sub.body?.message || "Subscription failed",
  });
}

export async function PATCH(req) {
  let body;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { sessionId, is_active, keywords, matchMode, unsubscribe } = body || {};
  if (!sessionId || !UUID_RE.test(String(sessionId))) {
    return Response.json({ error: "Valid sessionId required" }, { status: 400 });
  }

  const updates = {};
  if (typeof is_active === "boolean") updates.is_active = is_active;
  if (Array.isArray(keywords) && keywords.length > 0) {
    updates.keyword = encodeKeywords(
      sanitizeKeywords(keywords),
      matchMode === "exact" ? "exact" : "word"
    );
  }

  if (Object.keys(updates).length === 0) {
    return Response.json({ error: "No updates provided" }, { status: 400 });
  }

  const { data: session, error } = await supabase
    .from("sessions")
    .update(updates)
    .eq("id", sessionId)
    .select("id, channel, broadcaster_id, started_at, is_active, keyword")
    .single();

  if (error) return Response.json({ error: error.message }, { status: 500 });

  if (unsubscribe && session?.broadcaster_id) {
    await unsubscribeBroadcaster(session.broadcaster_id).catch(() => {});
  }

  return Response.json({
    session: {
      id: session.id,
      channel: session.channel,
      started_at: session.started_at,
      is_active: session.is_active,
      keyword: session.keyword,
    },
  });
}
