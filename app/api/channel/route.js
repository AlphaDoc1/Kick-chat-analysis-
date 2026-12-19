import { getChannel, isValidSlug } from "@/lib/kick";

export async function GET(req) {
  const slug = new URL(req.url).searchParams.get("slug")?.trim().toLowerCase();
  if (!isValidSlug(slug)) {
    return Response.json({ error: "Valid channel slug required" }, { status: 400 });
  }
  try {
    const ch = await getChannel(slug);
    if (!ch) return Response.json({ error: "Channel not found" }, { status: 404 });
    return Response.json({
      broadcaster_user_id: ch.broadcaster_user_id,
      slug: ch.slug,
      stream_title: ch.stream_title || "",
      category: ch.category?.name ? { name: ch.category.name } : null,
      stream: {
        is_live: Boolean(ch.stream?.is_live),
        viewer_count: Number(ch.stream?.viewer_count || 0),
      },
    });
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}
