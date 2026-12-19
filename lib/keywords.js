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

export function compileKeywordMatcher(keywords, matchMode = "word") {
  const cleanKeywords = (keywords || [])
    .map((k) => String(k || "").trim().toLowerCase())
    .filter(Boolean);

  if (cleanKeywords.length === 0) {
    return () => [];
  }

  if (matchMode === "exact") {
    const set = new Set(cleanKeywords);
    return (text) => {
      const content = String(text || "").trim().toLowerCase();
      return set.has(content) ? [content] : [];
    };
  }

  const compiled = cleanKeywords.map((kw) => ({
    kw,
    re: new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escapeRegExp(kw)}(?:$|[^\\p{L}\\p{N}_])`, "iu"),
  }));

  return (text) => {
    const content = String(text || "").trim().toLowerCase();
    if (!content) return [];
    const matched = [];
    for (let i = 0; i < compiled.length; i++) {
      if (compiled[i].re.test(content)) matched.push(compiled[i].kw);
    }
    return matched;
  };
}

export function findMatchedKeywords(text, keywords, matchMode = "word") {
  return compileKeywordMatcher(keywords, matchMode)(text);
}
