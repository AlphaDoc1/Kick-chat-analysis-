export function parseKeywords(raw) {
  if (Array.isArray(raw)) {
    const keywords = [...new Set(raw.map((k) => String(k).trim().toLowerCase()).filter(Boolean))];
    return { keywords: keywords.length ? keywords : ["done"], matchMode: "word" };
  }
  const str = String(raw || "").trim();
  const isExact = str.startsWith("exact:");
  const clean = isExact ? str.slice(6) : str;
  const keywords = [
    ...new Set(
      clean
        .split(",")
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
  return {
    keywords: keywords.length ? keywords : ["done"],
    matchMode: isExact ? "exact" : "word",
  };
}

export function encodeKeywords(keywords, matchMode = "word") {
  const list = [...new Set((keywords || []).map((k) => String(k).trim().toLowerCase()).filter(Boolean))];
  const safe = list.length ? list : ["done"];
  return (matchMode === "exact" ? "exact:" : "") + safe.join(",");
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function findMatchedKeywords(text, keywords, matchMode = "word") {
  const content = String(text || "").trim().toLowerCase();
  if (!content || !keywords?.length) return [];

  if (matchMode === "exact") {
    return keywords.filter((kw) => content === kw);
  }

  return keywords.filter((kw) => {
    const pattern = new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escapeRegExp(kw)}(?:$|[^\\p{L}\\p{N}_])`, "iu");
    return pattern.test(content);
  });
}

