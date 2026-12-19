function detectDelimiter(headerLine) {
  const counts = {
    ",": (headerLine.match(/,/g) || []).length,
    "\t": (headerLine.match(/\t/g) || []).length,
    ";": (headerLine.match(/;/g) || []).length,
  };
  let best = ",";
  let bestCount = -1;
  for (const [delim, count] of Object.entries(counts)) {
    if (count > bestCount) {
      best = delim;
      bestCount = count;
    }
  }
  return best;
}

export function parseCsvRows(text) {
  const clean = String(text || "").replace(/^\uFEFF/, "");
  const firstBreak = clean.search(/\r?\n/);
  const firstLine = firstBreak === -1 ? clean : clean.slice(0, firstBreak);
  const delim = detectDelimiter(firstLine);

  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && clean[i + 1] === "\n") i += 1;
      row.push(field.trim());
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((cell) => cell !== "")) rows.push(row);
  return rows;
}

async function inflateRawBytes(bytes) {
  if (typeof DecompressionStream !== "undefined") {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  }
  throw new Error("Browser does not support deflate decompression for .xlsx files. Please save as .csv.");
}

function readU16(view, offset) {
  return view.getUint16(offset, true);
}

function readU32(view, offset) {
  return view.getUint32(offset, true);
}

async function unzipXlsxEntries(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);

  // Locate End of Central Directory (PK\x05\x06) scanning backwards from end
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error("Invalid .xlsx file (ZIP directory not found)");

  const totalEntries = readU16(view, eocdOffset + 10);
  const cdOffset = readU32(view, eocdOffset + 16);
  const decoder = new TextDecoder("utf-8");

  const entries = new Map();
  let ptr = cdOffset;
  for (let i = 0; i < totalEntries && ptr + 46 <= bytes.length; i++) {
    if (readU32(view, ptr) !== 0x02014b50) break;
    const method = readU16(view, ptr + 10);
    const compSize = readU32(view, ptr + 20);
    const nameLen = readU16(view, ptr + 28);
    const extraLen = readU16(view, ptr + 30);
    const commentLen = readU16(view, ptr + 32);
    const localOffset = readU32(view, ptr + 42);
    const name = decoder.decode(bytes.slice(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    const needed =
      name === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/i.test(name);
    if (!needed) continue;

    if (readU32(view, localOffset) !== 0x04034b50) continue;
    const lNameLen = readU16(view, localOffset + 26);
    const lExtraLen = readU16(view, localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const compData = bytes.slice(dataStart, dataStart + compSize);

    let raw;
    if (method === 0) {
      raw = compData;
    } else if (method === 8) {
      raw = await inflateRawBytes(compData);
    } else {
      throw new Error(`Unsupported .xlsx compression method (${method}). Please export as .csv.`);
    }
    entries.set(name, decoder.decode(raw));
  }

  return entries;
}

function colRefToIndex(ref) {
  const letters = String(ref || "").replace(/[^A-Z]/gi, "").toUpperCase();
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function parseSharedStringsXml(xml) {
  if (!xml) return [];
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    return Array.from(doc.getElementsByTagName("si")).map((si) =>
      Array.from(si.getElementsByTagName("t"))
        .map((t) => t.textContent || "")
        .join("")
    );
  }
  const list = [];
  const siMatches = xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g);
  for (const m of siMatches) {
    const tParts = Array.from(m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)).map((x) =>
      decodeXmlEntities(x[1])
    );
    list.push(tParts.join(""));
  }
  return list;
}

function parseWorksheetXml(xml, sharedStrings) {
  const rows = [];
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const rowEls = doc.getElementsByTagName("row");
    for (const rowEl of rowEls) {
      const cells = [];
      for (const c of rowEl.getElementsByTagName("c")) {
        const ref = c.getAttribute("r");
        const colIdx = ref ? colRefToIndex(ref) : cells.length;
        const type = c.getAttribute("t") || "";
        let val = "";
        if (type === "inlineStr") {
          val = Array.from(c.getElementsByTagName("t"))
            .map((t) => t.textContent || "")
            .join("");
        } else {
          const vEl = c.getElementsByTagName("v")[0];
          const rawVal = vEl ? vEl.textContent || "" : "";
          if (type === "s") {
            val = sharedStrings[Number(rawVal)] ?? "";
          } else {
            val = rawVal;
          }
        }
        cells[colIdx] = val.trim();
      }
      for (let i = 0; i < cells.length; i++) {
        if (cells[i] === undefined) cells[i] = "";
      }
      if (cells.some((x) => x !== "")) rows.push(cells);
    }
    return rows;
  }

  // Fallback regex parser (used in Node tests without DOMParser)
  const rowMatches = xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g);
  for (const rm of rowMatches) {
    const cells = [];
    const cellMatches = rm[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g);
    for (const cm of cellMatches) {
      const attrs = cm[1];
      const inner = cm[2];
      const refM = attrs.match(/\br="([^"]+)"/);
      const typeM = attrs.match(/\bt="([^"]+)"/);
      const colIdx = refM ? colRefToIndex(refM[1]) : cells.length;
      const type = typeM ? typeM[1] : "";
      let val = "";
      if (type === "inlineStr") {
        val = Array.from(inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g))
          .map((x) => decodeXmlEntities(x[1]))
          .join("");
      } else {
        const vM = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        const rawVal = vM ? decodeXmlEntities(vM[1]) : "";
        val = type === "s" ? sharedStrings[Number(rawVal)] ?? "" : rawVal;
      }
      cells[colIdx] = val.trim();
    }
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] === undefined) cells[i] = "";
    }
    if (cells.some((x) => x !== "")) rows.push(cells);
  }
  return rows;
}

export async function parseSpreadsheetFile(file) {
  const name = file.name || "report";
  const lower = name.toLowerCase();

  let grid;
  if (lower.endsWith(".xlsx")) {
    const buf = await file.arrayBuffer();
    const entries = await unzipXlsxEntries(buf);
    const sheetKey =
      entries.has("xl/worksheets/sheet1.xml")
        ? "xl/worksheets/sheet1.xml"
        : Array.from(entries.keys()).find((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k));
    if (!sheetKey) throw new Error(`No worksheet found inside ${name}`);
    const sharedStrings = parseSharedStringsXml(entries.get("xl/sharedStrings.xml"));
    grid = parseWorksheetXml(entries.get(sheetKey), sharedStrings);
  } else if (lower.endsWith(".xls")) {
    throw new Error(`Legacy .xls binary format is not supported (${name}). Please save as .xlsx or .csv in Excel.`);
  } else {
    const text = await file.text();
    grid = parseCsvRows(text);
  }

  return normalizeVoterGrid(grid, name);
}

export function normalizeVoterGrid(grid, sourceName) {
  if (!Array.isArray(grid) || grid.length === 0) {
    return {
      sourceName,
      rawRows: 0,
      uniqueUsers: 0,
      internalDuplicates: 0,
      entries: [],
    };
  }

  const firstRowLower = grid[0].map((c) => String(c || "").trim().toLowerCase());
  const usernameAliases = ["username", "user", "name", "voter", "chatter", "viewer", "slug"];
  let userCol = firstRowLower.findIndex((h) => usernameAliases.includes(h));
  let hasHeader = userCol !== -1;

  if (!hasHeader) {
    const hitsIdx = firstRowLower.findIndex((h) => ["hits", "count", "done_count", "votes"].includes(h));
    if (hitsIdx !== -1) {
      hasHeader = true;
      userCol = 0;
    }
  }

  if (userCol === -1) userCol = 0;

  const hitsCol = hasHeader
    ? firstRowLower.findIndex((h) => ["hits", "count", "done_count", "votes"].includes(h))
    : -1;
  const votedAtCol = hasHeader
    ? firstRowLower.findIndex((h) => ["voted_at", "timestamp", "time", "date", "last_matched"].includes(h))
    : -1;
  const keywordsCol = hasHeader
    ? firstRowLower.findIndex((h) => ["keywords", "keyword"].includes(h))
    : -1;

  const dataRows = hasHeader ? grid.slice(1) : grid;
  const seen = new Map();
  let rawRows = 0;

  for (const r of dataRows) {
    const rawUser = String(r[userCol] || "").trim();
    if (!rawUser) continue;
    rawRows += 1;

    const key = rawUser.toLowerCase();
    const hits = hitsCol !== -1 ? Math.max(1, Number(r[hitsCol]) || 1) : 1;
    const votedAt = votedAtCol !== -1 ? String(r[votedAtCol] || "").trim() : "";
    const kwList =
      keywordsCol !== -1
        ? String(r[keywordsCol] || "")
            .split(/[;,]/)
            .map((k) => k.trim())
            .filter(Boolean)
        : [];

    const existing = seen.get(key);
    if (existing) {
      existing.rawHits += hits;
      if (votedAt && (!existing.votedAt || votedAt > existing.votedAt)) {
        existing.votedAt = votedAt;
      }
      for (const kw of kwList) existing.keywordsSet.add(kw);
    } else {
      seen.set(key, {
        key,
        username: rawUser,
        rawHits: hits,
        votedAt,
        keywordsSet: new Set(kwList),
      });
    }
  }

  const entries = Array.from(seen.values()).map((e) => ({
    key: e.key,
    username: e.username,
    rawHits: e.rawHits,
    votedAt: e.votedAt,
    keywords: Array.from(e.keywordsSet),
  }));

  return {
    sourceName,
    rawRows,
    uniqueUsers: entries.length,
    internalDuplicates: Math.max(0, rawRows - entries.length),
    entries,
  };
}

export function mergeParsedReports(parsedReports, votesPerUser = 99) {
  const safeMultiplier = Math.max(1, Number(votesPerUser) || 99);
  const combined = new Map();
  let totalRawRows = 0;
  let totalSummedUniqueAcrossFiles = 0;

  for (let idx = 0; idx < parsedReports.length; idx++) {
    const rep = parsedReports[idx];
    const label = rep.label || rep.sourceName || `Streamer ${idx + 1}`;
    totalRawRows += rep.rawRows;
    totalSummedUniqueAcrossFiles += rep.uniqueUsers;

    for (const entry of rep.entries) {
      const existing = combined.get(entry.key);
      if (existing) {
        existing.rawHits += entry.rawHits;
        existing.sourcesSet.add(label);
        if (entry.votedAt && (!existing.votedAt || entry.votedAt > existing.votedAt)) {
          existing.votedAt = entry.votedAt;
        }
        for (const kw of entry.keywords) existing.keywordsSet.add(kw);
      } else {
        combined.set(entry.key, {
          key: entry.key,
          username: entry.username,
          rawHits: entry.rawHits,
          votedAt: entry.votedAt,
          sourcesSet: new Set([label]),
          keywordsSet: new Set(entry.keywords),
        });
      }
    }
  }

  const rows = Array.from(combined.values())
    .map((u) => ({
      key: u.key,
      username: u.username,
      rawHits: u.rawHits,
      votes: safeMultiplier,
      sources: Array.from(u.sourcesSet),
      keywords: Array.from(u.keywordsSet),
      votedAt: u.votedAt,
    }))
    .sort((a, b) => b.rawHits - a.rawHits || a.username.localeCompare(b.username));

  const uniqueVoters = rows.length;
  const crossFileDuplicates = Math.max(0, totalSummedUniqueAcrossFiles - uniqueVoters);
  const overlapUsersCount = rows.filter((r) => r.sources.length > 1).length;

  return {
    totalRawRows,
    totalSummedUniqueAcrossFiles,
    uniqueVoters,
    internalDuplicatesRemoved: Math.max(0, totalRawRows - totalSummedUniqueAcrossFiles),
    crossFileDuplicatesRemoved: crossFileDuplicates,
    totalDuplicatesRemoved: Math.max(0, totalRawRows - uniqueVoters),
    overlapUsersCount,
    votesPerUser: safeMultiplier,
    totalVotes: uniqueVoters * safeMultiplier,
    rows,
  };
}
