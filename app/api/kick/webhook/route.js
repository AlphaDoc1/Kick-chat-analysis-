import { supabase } from "@/lib/supabase";
import { verifyKickWebhook } from "@/lib/kick";
import { parseKeywords, findMatchedKeywords } from "@/lib/keywords";

async function recordVote(sessionId, userId, username) {
  const { error: rpcErr } = await supabase.rpc("record_done", {
    p_session: sessionId,
    p_user: userId,
    p_name: username,
  });
  if (!rpcErr) return;

  // Fallback when record_done SQL function hasn't been created in Supabase
  const { data: existing, error: selErr } = await supabase
    .from("votes")
    .select("done_count")
    .eq("session_id", sessionId)
    .eq("user_id", userId)
    .maybeSingle();

  if (selErr) {
    console.error("votes select error:", selErr.message);
    return;
  }

  if (existing) {
    const { error: updErr } = await supabase
      .from("votes")
      .update({ done_count: (existing.done_count || 0) + 1, username })
      .eq("session_id", sessionId)
      .eq("user_id", userId);
    if (updErr) console.error("votes update error:", updErr.message);
  } else {
    const { error: insErr } = await supabase.from("votes").insert({
      session_id: sessionId,
      user_id: userId,
      username,
      done_count: 1,
    });
    if (insErr) console.error("votes insert error:", insErr.message);
  }
}

export async function POST(req) {
  let rawBody = "";
  try {
    rawBody = await req.text();
  } catch {
    return Response.json({ error: "Invalid request body" }, { status: 400 });
  }

  try {
    const verification = await verifyKickWebhook(req.headers, rawBody);
    if (!verification.valid) {
      return Response.json({ error: verification.reason }, { status: 401 });
    }
    if (verification.duplicate) {
      return Response.json({ ok: true, duplicate: true });
    }
  } catch (e) {
    console.error("Webhook signature verification error:", e.message);
    return Response.json({ error: "Webhook verification failed" }, { status: 401 });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "Malformed JSON" }, { status: 400 });
  }

  const sender = event?.sender;
  const bid = String(event?.broadcaster?.user_id || "");
  const content = (event?.content || "").trim().toLowerCase();
  if (!sender || !bid || !content) return Response.json({ ok: true });

  const { data: session } = await supabase
    .from("sessions")
    .select("id, keyword")
    .eq("broadcaster_id", bid)
    .eq("is_active", true)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!session) return Response.json({ ok: true });

  const userId = String(sender.user_id);
  const { error: chatterErr } = await supabase.from("chatters").upsert(
    { session_id: session.id, user_id: userId, username: sender.username },
    { onConflict: "session_id,user_id", ignoreDuplicates: true }
  );
  if (chatterErr) console.error("chatters upsert error:", chatterErr.message);

  const { keywords, matchMode } = parseKeywords(session.keyword);
  const matched = findMatchedKeywords(event.content, keywords, matchMode);
  if (matched.length > 0) {
    await recordVote(session.id, userId, sender.username);
  }

  return Response.json({ ok: true });
}
