import { getChannelVods, isValidSlug } from "@/lib/kick";

export async function GET(req) {
  const slug = new URL(req.url).searchParams.get("slug")?.trim().toLowerCase();
  if (!isValidSlug(slug)) {
    return Response.json({ error: "Valid channel slug required" }, { status: 400 });
  }

  try {
    const vods = await getChannelVods(slug);
    return Response.json({ vods });
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}
