"use client";

import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from "recharts";
import { compileKeywordMatcher } from "@/lib/keywords";
import { parseSpreadsheetFile, mergeParsedReports } from "@/lib/reportMerge";

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return [h, m, s].map((n) => String(n).padStart(2, "0")).join(":");
}

function formatTimeLabel(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatMinuteBucket(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatDateLabel(str) {
  if (!str) return "";
  const iso = str.includes("T") ? str : str.replace(" ", "T") + "Z";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return str;
  return d.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function Home() {
  // Top-level Workspace View
  const [appView, setAppView] = useState("tracker"); // "tracker" | "merge"
  const [votesPerUser, setVotesPerUser] = useState(99);

  // Merge Reports State (2+ streamer CSV/XLSX files)
  const [reportSlots, setReportSlots] = useState([
    { id: 1, label: "Streamer 1", parsed: null, error: "" },
    { id: 2, label: "Streamer 2", parsed: null, error: "" },
  ]);
  const [mergeFilter, setMergeFilter] = useState("");
  const [mergeSourceFilter, setMergeSourceFilter] = useState("all");

  // Channel & Mode
  const [slugInput, setSlugInput] = useState("");
  const [searching, setSearching] = useState(false);
  const [ch, setCh] = useState(null);
  const [err, setErr] = useState("");
  const [mode, setMode] = useState("live"); // "live" | "vod"

  // Keywords
  const [keywords, setKeywords] = useState(["done"]);
  const [keywordDraft, setKeywordDraft] = useState("");
  const [matchMode, setMatchMode] = useState("word"); // "word" | "exact"
  const [keywordSyncNote, setKeywordSyncNote] = useState("");

  // Live Tracking State
  const [liveStatus, setLiveStatus] = useState("idle"); // "idle" | "starting" | "running" | "paused" | "done"
  const [liveSession, setLiveSession] = useState(null);
  const [liveStats, setLiveStats] = useState(null);
  const [liveNote, setLiveNote] = useState("");
  const pollTickRef = useRef(0);

  // VOD Analysis State
  const [vods, setVods] = useState([]);
  const [vodsLoading, setVodsLoading] = useState(false);
  const [selectedVodId, setSelectedVodId] = useState("");
  const [vodStatus, setVodStatus] = useState("idle"); // "idle" | "scanning" | "paused" | "done"
  const [vodProgress, setVodProgress] = useState({ scannedMs: 0, totalMs: 0, msgCount: 0 });
  const [vodDataVersion, setVodDataVersion] = useState(0);
  const [vodError, setVodError] = useState("");
  const vodMessagesRef = useRef([]);
  const vodAggRef = useRef({
    sig: "",
    processedIdx: 0,
    chatters: new Set(),
    voterMap: new Map(),
    keywordHits: {},
    minuteBuckets: new Map(),
    totalHits: 0,
    matcher: null,
  });
  const vodControlRef = useRef({
    runId: 0,
    paused: false,
    stopped: false,
    segments: [],
    totalMs: 0,
    seenIds: new Set(),
    controllers: new Set(),
    lastRenderAt: 0,
    nextSlotAt: 0,
    cooldownUntil: 0,
    slotGapMs: 440,
    useProxyFallback: false,
  });

  // Shared Table Filter
  const [voterFilter, setVoterFilter] = useState("");

  const selectedVod = useMemo(
    () => vods.find((v) => String(v.id) === String(selectedVodId)) || vods[0] || null,
    [vods, selectedVodId]
  );

  // Load VODs when switching to "vod" mode or when channel changes in "vod" mode
  const loadVodsForChannel = useCallback(async (channelSlug) => {
    if (!channelSlug) return;
    setVodsLoading(true);
    setVodError("");
    try {
      const res = await fetch(`/api/vods?slug=${encodeURIComponent(channelSlug)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to load past streams");
      const list = data.vods || [];
      setVods(list);
      setSelectedVodId(list[0] ? String(list[0].id) : "");
    } catch (e) {
      setVodError(e.message);
      setVods([]);
    } finally {
      setVodsLoading(false);
    }
  }, []);

  async function searchChannel() {
    const clean = slugInput.trim().toLowerCase();
    if (!clean) return;
    setSearching(true);
    setErr("");
    setCh(null);
    setLiveStatus("idle");
    setLiveSession(null);
    setLiveStats(null);
    setLiveNote("");
    setVodStatus("idle");
    vodMessagesRef.current = [];
    vodAggRef.current = {
      sig: "",
      processedIdx: 0,
      chatters: new Set(),
      voterMap: new Map(),
      keywordHits: {},
      minuteBuckets: new Map(),
      totalHits: 0,
      matcher: null,
    };
    setVodDataVersion((v) => v + 1);
    setVodProgress({ scannedMs: 0, totalMs: 0, msgCount: 0 });
    for (const ctrl of vodControlRef.current.controllers) ctrl.abort();
    vodControlRef.current = {
      runId: vodControlRef.current.runId + 1,
      paused: false,
      stopped: true,
      segments: [],
      totalMs: 0,
      seenIds: new Set(),
      controllers: new Set(),
      lastRenderAt: 0,
      nextSlotAt: 0,
      cooldownUntil: 0,
      slotGapMs: 440,
      useProxyFallback: false,
    };

    try {
      const res = await fetch(`/api/channel?slug=${encodeURIComponent(clean)}`);
      const data = await res.json();
      if (!res.ok) {
        setErr(data.error || "Channel not found");
        return;
      }
      setCh(data);
      if (mode === "vod") {
        loadVodsForChannel(data.slug);
      }
    } catch (e) {
      setErr(e.message || "Search failed");
    } finally {
      setSearching(false);
    }
  }

  function handleModeChange(nextMode) {
    if (nextMode !== "vod" && vodStatus === "scanning") {
      vodControlRef.current.paused = true;
      for (const ctrl of vodControlRef.current.controllers) ctrl.abort();
      setVodDataVersion((v) => v + 1);
      setVodStatus("paused");
    }
    setMode(nextMode);
    if (nextMode === "vod" && ch?.slug && vods.length === 0) {
      loadVodsForChannel(ch.slug);
    }
  }

  // Sync keywords to active/paused live session if one exists
  const syncKeywordsToLive = useCallback(
    async (nextKeywords, nextMatchMode) => {
      if (!liveSession?.id || liveStatus === "done" || liveStatus === "idle") return;
      try {
        const res = await fetch("/api/track", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: liveSession.id,
            keywords: nextKeywords,
            matchMode: nextMatchMode,
          }),
        });
        if (res.ok) {
          setKeywordSyncNote("Updated live session keywords");
          setTimeout(() => setKeywordSyncNote(""), 2500);
        }
      } catch {
        // Non-fatal
      }
    },
    [liveSession, liveStatus]
  );

  function addKeywordsFromInput() {
    const parts = keywordDraft
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (parts.length === 0) return;
    const next = [...new Set([...keywords, ...parts])];
    setKeywords(next);
    setKeywordDraft("");
    syncKeywordsToLive(next, matchMode);
  }

  function removeKeyword(kw) {
    if (keywords.length <= 1) return;
    const next = keywords.filter((k) => k !== kw);
    setKeywords(next);
    syncKeywordsToLive(next, matchMode);
  }

  function toggleMatchMode(nextMode) {
    setMatchMode(nextMode);
    syncKeywordsToLive(keywords, nextMode);
  }

  // Live Tracking Actions
  async function startLiveTracking() {
    if (!ch) return;
    setLiveStatus("starting");
    setLiveNote("");
    pollTickRef.current = 0;

    try {
      const res = await fetch("/api/track", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug: ch.slug,
          keywords,
          matchMode,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setLiveStatus("idle");
        setLiveNote(data.error || "Failed to start tracking");
        return;
      }
      setLiveSession(data.session);
      setLiveStats({
        session: data.session,
        chattersCount: 0,
        votersCount: 0,
        totalHits: 0,
        votes: [],
        streamLive: ch?.stream?.is_live ?? null,
      });

      if (!data.subscribed) {
        setLiveStatus("done");
        setLiveNote(
          "Session created, but Kick webhook subscribe failed: " +
            (data.kickError || "check app webhook settings")
        );
        return;
      }

      setLiveStatus("running");
      setLiveNote("Tracking live chat — auto-stops when stream goes offline");
    } catch (e) {
      setLiveStatus("idle");
      setLiveNote(e.message || "Error starting tracking");
    }
  }

  async function togglePauseLive() {
    if (!liveSession?.id) return;
    const nextActive = liveStatus === "paused";
    try {
      const res = await fetch("/api/track", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: liveSession.id,
          is_active: nextActive,
        }),
      });
      const data = await res.json();
      if (res.ok && data.session) {
        setLiveSession(data.session);
        setLiveStatus(nextActive ? "running" : "paused");
        setLiveNote(
          nextActive
            ? "Resumed live tracking"
            : "Paused — new chat messages are ignored until resumed"
        );
      }
    } catch (e) {
      setLiveNote(e.message || "Failed to update status");
    }
  }

  async function finishLiveTracking() {
    if (!liveSession?.id) return;
    try {
      const res = await fetch("/api/track", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: liveSession.id,
          is_active: false,
          unsubscribe: true,
        }),
      });
      const data = await res.json();
      if (res.ok && data.session) {
        setLiveSession(data.session);
      }
    } finally {
      setLiveStatus("done");
      setLiveNote("Tracking finished — final report ready below");
    }
  }

  // Live Stats Polling + Auto-stop when channel goes offline
  useEffect(() => {
    if (liveStatus !== "running" || !liveSession?.id) return;

    let cancelled = false;
    async function poll() {
      pollTickRef.current += 1;
      const checkLive = pollTickRef.current % 5 === 1 ? "1" : "0";
      try {
        const res = await fetch(
          `/api/stats?sessionId=${encodeURIComponent(liveSession.id)}&slug=${encodeURIComponent(
            ch?.slug || liveSession.channel
          )}&checkLive=${checkLive}`
        );
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (cancelled) return;
        setLiveStats(data);
        if (data.session) setLiveSession(data.session);
        if (data.streamLive === false || data.session?.is_active === false) {
          setLiveStatus("done");
          setLiveNote("Stream went offline — live tracking stopped automatically");
        }
      } catch {
        // Ignore transient poll errors
      }
    }

    poll();
    const timer = setInterval(poll, 2500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [liveStatus, liveSession?.id, liveSession?.channel, ch?.slug]);

  // Work-stealing 4-worker slot-paced cursor loop (direct Kick CORS + server fallback)
  const runVodLoop = useCallback(async (vod, runId) => {
    const state = vodControlRef.current;

    async function acquireSlot(signal) {
      while (true) {
        if (signal.aborted || state.runId !== runId || state.stopped || state.paused) {
          throw new DOMException("Aborted", "AbortError");
        }
        const now = Date.now();
        const startAt = Math.max(now, state.nextSlotAt, state.cooldownUntil);
        state.nextSlotAt = startAt + state.slotGapMs;
        const waitMs = startAt - now;
        if (waitMs <= 0) return;
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, waitMs);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
      }
    }

    async function fetchOnePage(seg, signal) {
      const cur = seg.cursor ? String(seg.cursor) : String((seg.endMs + 1000) * 1000);

      if (!state.useProxyFallback) {
        try {
          const url = `https://kick.com/api/v2/channels/${encodeURIComponent(
            vod.channel_id
          )}/messages?cursor=${encodeURIComponent(cur)}`;
          const res = await fetch(url, {
            headers: { Accept: "application/json" },
            signal,
          });
          if (res.status === 429 || res.status >= 500) {
            return { retry: true, status: res.status };
          }
          if (!res.ok) {
            return { fallback: true };
          }
          const json = await res.json();
          const rawMsgs = Array.isArray(json?.data?.messages) ? json.data.messages : [];
          let oldestMs = seg.endMs;
          const mapped = [];
          for (const m of rawMsgs) {
            const t = Date.parse(m.created_at);
            if (Number.isNaN(t)) continue;
            if (t < oldestMs) oldestMs = t;
            if (t >= seg.startMs && t < seg.endMs) {
              mapped.push({
                id: m.id,
                u: String(m.sender?.id ?? m.user_id ?? ""),
                n: m.sender?.username || "unknown",
                c: m.content || "",
                t: m.created_at,
              });
            }
          }
          const nextCur = json?.data?.cursor ? String(json.data.cursor) : null;
          const done =
            rawMsgs.length === 0 || oldestMs < seg.startMs || !nextCur || nextCur === cur;
          return {
            ok: true,
            messages: mapped,
            nextCursor: nextCur || cur,
            oldestMs: Math.max(seg.startMs, oldestMs),
            done,
          };
        } catch (e) {
          if (e?.name === "AbortError") throw e;
          state.useProxyFallback = true;
        }
      }

      const res = await fetch("/api/vod/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal,
        body: JSON.stringify({
          channelId: vod.channel_id,
          startMs: seg.startMs,
          endMs: seg.endMs,
          mode: "cursor",
          cursor: seg.cursor,
          maxPages: 1,
        }),
      });
      if (res.status === 502) {
        return { retry: true, status: 429 };
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "VOD scan error");
      return {
        ok: true,
        messages: data.messages || [],
        nextCursor: data.nextCursor,
        oldestMs: data.oldestMs,
        done: Boolean(data.done),
      };
    }

    async function processSegment(seg) {
      let retries = 0;
      while (
        state.runId === runId &&
        !state.stopped &&
        !state.paused &&
        !seg.done
      ) {
        const controller = new AbortController();
        state.controllers.add(controller);

        try {
          await acquireSlot(controller.signal);
          let page = await fetchOnePage(seg, controller.signal);
          if (page.fallback) {
            state.useProxyFallback = true;
            page = await fetchOnePage(seg, controller.signal);
          }

          if (state.runId !== runId || state.stopped || state.paused) return;

          if (page.retry) {
            retries += 1;
            if (retries > 6) {
              throw new Error(`Kick rate limit persisted (HTTP ${page.status})`);
            }
            const delayMs = 2000 * retries;
            state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + delayMs);
            state.nextSlotAt = Math.max(state.nextSlotAt, state.cooldownUntil);
            state.slotGapMs = Math.min(720, state.slotGapMs + 45);
            setVodError(`Kick rate limit — smoothing pace (${retries}/6)...`);
            continue;
          }

          retries = 0;
          state.slotGapMs = Math.max(400, state.slotGapMs - 1);
          setVodError("");

          let added = false;
          for (const m of page.messages) {
            const key = m.id || `${m.u}-${m.t}-${m.c}`;
            if (!state.seenIds.has(key)) {
              state.seenIds.add(key);
              vodMessagesRef.current.push(m);
              added = true;
            }
          }

          if (page.nextCursor) seg.cursor = page.nextCursor;
          const segTotal = Math.max(1, seg.endMs - seg.startMs);
          if (page.done) {
            seg.done = true;
            seg.scannedMs = segTotal;
          } else if (typeof page.oldestMs === "number") {
            seg.scannedMs = Math.min(segTotal, Math.max(seg.scannedMs, seg.endMs - page.oldestMs));
          }

          const totalScannedMs = state.segments.reduce((sum, item) => sum + item.scannedMs, 0);
          setVodProgress({
            scannedMs: Math.min(state.totalMs, totalScannedMs),
            totalMs: state.totalMs,
            msgCount: state.seenIds.size,
          });

          const now = Date.now();
          if (added && (now - state.lastRenderAt >= 1200 || state.segments.every((s) => s.done))) {
            state.lastRenderAt = now;
            setVodDataVersion((v) => v + 1);
          }
        } finally {
          state.controllers.delete(controller);
        }
      }
    }

    async function runWorker(workerIdx) {
      if (workerIdx > 0) {
        await new Promise((r) => setTimeout(r, workerIdx * 110));
      }
      while (state.runId === runId && !state.stopped && !state.paused) {
        const nextSeg = state.segments.find((s) => !s.done && !s.claimed);
        if (!nextSeg) break;
        nextSeg.claimed = true;
        try {
          await processSegment(nextSeg);
        } finally {
          if (!nextSeg.done) nextSeg.claimed = false;
        }
      }
    }

    const workerCount = Math.min(4, Math.max(1, state.segments.length));
    try {
      await Promise.all(Array.from({ length: workerCount }, (_, idx) => runWorker(idx)));
      if (state.runId === runId && !state.stopped && !state.paused) {
        setVodDataVersion((v) => v + 1);
        if (state.segments.every((s) => s.done)) {
          setVodStatus("done");
        }
      }
    } catch (e) {
      if (e?.name === "AbortError") return;
      if (state.runId === runId && !state.stopped && !state.paused) {
        state.paused = true;
        for (const ctrl of state.controllers) ctrl.abort();
        setVodError(e.message || "Error scanning VOD");
        setVodDataVersion((v) => v + 1);
        setVodStatus("paused");
      }
    }
  }, []);

  function startVodAnalysis() {
    if (!selectedVod || selectedVod.duration_ms <= 0) {
      setVodError("This stream has no scannable duration yet.");
      return;
    }

    for (const ctrl of vodControlRef.current.controllers) ctrl.abort();

    const startMs = selectedVod.start_ms;
    const endMs = selectedVod.start_ms + selectedVod.duration_ms + 5000;
    const totalSpan = Math.max(1000, endMs - startMs);
    const segmentCount =
      selectedVod.duration_ms >= 30 * 60_000
        ? 16
        : selectedVod.duration_ms >= 5 * 60_000
        ? 8
        : 2;
    const sliceMs = Math.ceil(totalSpan / segmentCount);

    const segments = [];
    for (let i = 0; i < segmentCount; i++) {
      const wStart = startMs + i * sliceMs;
      const wEnd = Math.min(endMs, wStart + sliceMs);
      if (wStart < wEnd) {
        segments.push({
          startMs: wStart,
          endMs: wEnd,
          cursor: null,
          scannedMs: 0,
          done: false,
          claimed: false,
        });
      }
    }

    const nextRunId = vodControlRef.current.runId + 1;
    setVodError("");
    vodMessagesRef.current = [];
    vodAggRef.current = {
      sig: "",
      processedIdx: 0,
      chatters: new Set(),
      voterMap: new Map(),
      keywordHits: {},
      minuteBuckets: new Map(),
      totalHits: 0,
      matcher: null,
    };
    setVodDataVersion((v) => v + 1);
    vodControlRef.current = {
      runId: nextRunId,
      paused: false,
      stopped: false,
      segments,
      totalMs: selectedVod.duration_ms,
      seenIds: new Set(),
      controllers: new Set(),
      lastRenderAt: 0,
      nextSlotAt: 0,
      cooldownUntil: 0,
      slotGapMs: 440,
      useProxyFallback: false,
    };
    setVodProgress({ scannedMs: 0, totalMs: selectedVod.duration_ms, msgCount: 0 });
    setVodStatus("scanning");
    runVodLoop(selectedVod, nextRunId);
  }

  function togglePauseVod() {
    if (!selectedVod) return;
    if (vodStatus === "scanning") {
      vodControlRef.current.paused = true;
      for (const ctrl of vodControlRef.current.controllers) ctrl.abort();
      setVodDataVersion((v) => v + 1);
      setVodStatus("paused");
    } else if (vodStatus === "paused") {
      const nextRunId = vodControlRef.current.runId + 1;
      vodControlRef.current.runId = nextRunId;
      vodControlRef.current.paused = false;
      for (const seg of vodControlRef.current.segments) {
        if (!seg.done) seg.claimed = false;
      }
      setVodError("");
      setVodStatus("scanning");
      runVodLoop(selectedVod, nextRunId);
    }
  }

  function finishVodAnalysis() {
    vodControlRef.current.stopped = true;
    vodControlRef.current.paused = false;
    for (const ctrl of vodControlRef.current.controllers) ctrl.abort();
    setVodDataVersion((v) => v + 1);
    setVodStatus("done");
  }

  // Stop background loops and free buffered messages on unmount
  useEffect(() => {
    const ctrl = vodControlRef.current;
    return () => {
      ctrl.stopped = true;
      for (const c of ctrl.controllers) c.abort();
      ctrl.seenIds.clear();
      vodMessagesRef.current = [];
    };
  }, []);

  // Incremental O(new_messages) VOD Analytics (never slows down as messages grow)
  const vodAnalytics = useMemo(() => {
    const agg = vodAggRef.current;
    const sig = `${matchMode}:${keywords.join(",")}`;
    const list = vodMessagesRef.current;

    if (agg.sig !== sig || list.length < agg.processedIdx) {
      agg.sig = sig;
      agg.processedIdx = 0;
      agg.chatters = new Set();
      agg.voterMap = new Map();
      agg.keywordHits = Object.fromEntries(keywords.map((k) => [k, 0]));
      agg.minuteBuckets = new Map();
      agg.totalHits = 0;
      agg.matcher = compileKeywordMatcher(keywords, matchMode);
    }

    const matchFn = agg.matcher || compileKeywordMatcher(keywords, matchMode);
    for (let i = agg.processedIdx; i < list.length; i++) {
      const m = list[i];
      if (m.u) agg.chatters.add(m.u);
      const matched = matchFn(m.c);
      if (matched.length === 0) continue;

      agg.totalHits += 1;
      for (const kw of matched) {
        agg.keywordHits[kw] = (agg.keywordHits[kw] || 0) + 1;
      }

      const existing = agg.voterMap.get(m.u);
      if (existing) {
        existing.done_count += 1;
        if (!existing.voted_at || m.t > existing.voted_at) {
          existing.voted_at = m.t;
        }
        for (const kw of matched) existing.matchedSet.add(kw);
      } else {
        agg.voterMap.set(m.u, {
          user_id: m.u,
          username: m.n,
          done_count: 1,
          voted_at: m.t,
          matchedSet: new Set(matched),
        });
      }

      const parsedMs = Date.parse(m.t);
      if (!Number.isNaN(parsedMs)) {
        const minuteKey = Math.floor(parsedMs / 60000) * 60000;
        agg.minuteBuckets.set(minuteKey, (agg.minuteBuckets.get(minuteKey) || 0) + 1);
      }
    }
    agg.processedIdx = list.length;

    const votes = Array.from(agg.voterMap.values())
      .map((v) => ({
        user_id: v.user_id,
        username: v.username,
        done_count: v.done_count,
        voted_at: v.voted_at,
        keywords: Array.from(v.matchedSet),
      }))
      .sort((a, b) => b.done_count - a.done_count);

    const chartData = Array.from(agg.minuteBuckets.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([minuteMs, hits]) => ({
        time: formatMinuteBucket(new Date(minuteMs).toISOString()),
        hits,
      }));

    return {
      chattersCount: agg.chatters.size,
      votersCount: votes.length,
      totalHits: agg.totalHits,
      votes,
      keywordHits: { ...agg.keywordHits },
      chartData,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vodDataVersion, keywords, matchMode]);

  // Compute Live Chart Data from liveStats.votes
  const liveChartData = useMemo(() => {
    const list = liveStats?.votes || [];
    const buckets = new Map();
    for (const v of [...list].reverse()) {
      const bucket = formatMinuteBucket(v.voted_at);
      if (bucket) {
        buckets.set(bucket, (buckets.get(bucket) || 0) + (v.done_count || 1));
      }
    }
    return Array.from(buckets.entries()).map(([time, hits]) => ({ time, hits }));
  }, [liveStats]);

  // Unified Dashboard View Model
  const showLiveDashboard = mode === "live" && liveStats !== null;
  const showVodDashboard = mode === "vod" && vodStatus !== "idle";
  const showDashboard = showLiveDashboard || showVodDashboard;

  const activeStats = showVodDashboard
    ? vodAnalytics
    : {
        chattersCount: liveStats?.chattersCount || 0,
        votersCount: liveStats?.votersCount || 0,
        totalHits: liveStats?.totalHits || 0,
        votes: liveStats?.votes || [],
        keywordHits: null,
        chartData: liveChartData,
      };

  const participationRate =
    activeStats.chattersCount > 0
      ? ((activeStats.votersCount / activeStats.chattersCount) * 100).toFixed(1)
      : "0.0";

  const filteredVotes = useMemo(() => {
    const q = voterFilter.trim().toLowerCase();
    if (!q) return activeStats.votes;
    return activeStats.votes.filter((v) => v.username?.toLowerCase().includes(q));
  }, [activeStats.votes, voterFilter]);

  const vodPercent =
    vodProgress.totalMs > 0
      ? Math.min(100, Math.round((vodProgress.scannedMs / vodProgress.totalMs) * 1000) / 10)
      : 0;

  const safeVotesPerUser = Math.max(1, Number(votesPerUser) || 99);

  const loadedReports = useMemo(
    () =>
      reportSlots
        .filter((s) => s.parsed)
        .map((s) => ({ ...s.parsed, label: s.label || s.parsed.sourceName })),
    [reportSlots]
  );

  const mergedReport = useMemo(
    () => (loadedReports.length > 0 ? mergeParsedReports(loadedReports, safeVotesPerUser) : null),
    [loadedReports, safeVotesPerUser]
  );

  const filteredMergedRows = useMemo(() => {
    if (!mergedReport) return [];
    const q = mergeFilter.trim().toLowerCase();
    return mergedReport.rows.filter((r) => {
      if (mergeSourceFilter === "both" && r.sources.length < 2) return false;
      if (mergeSourceFilter === "single" && r.sources.length !== 1) return false;
      if (q && !r.username.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [mergedReport, mergeFilter, mergeSourceFilter]);

  async function handleReportFileUpload(slotId, file) {
    if (!file) return;
    try {
      const parsed = await parseSpreadsheetFile(file);
      const inferredLabel = file.name.replace(/\.(csv|xlsx|xls|tsv|txt)$/i, "");
      setReportSlots((prev) =>
        prev.map((s) =>
          s.id === slotId
            ? {
                ...s,
                label: s.label.startsWith("Streamer ") ? inferredLabel : s.label,
                parsed,
                error: "",
              }
            : s
        )
      );
    } catch (e) {
      setReportSlots((prev) =>
        prev.map((s) =>
          s.id === slotId
            ? { ...s, parsed: null, error: e.message || "Failed to read file" }
            : s
        )
      );
    }
  }

  function addReportSlot() {
    setReportSlots((prev) => {
      const nextId = prev.reduce((max, s) => Math.max(max, s.id), 0) + 1;
      return [...prev, { id: nextId, label: `Streamer ${prev.length + 1}`, parsed: null, error: "" }];
    });
  }

  function removeReportSlot(slotId) {
    setReportSlots((prev) => (prev.length <= 2 ? prev : prev.filter((s) => s.id !== slotId)));
  }

  function exportMergedCsv() {
    if (!mergedReport) return;
    const header = "username,votes,raw_hits,streamers,voted_at,keywords\n";
    const rows = filteredMergedRows
      .map(
        (r) =>
          `"${String(r.username).replace(/"/g, '""')}",${r.votes},${r.rawHits},"${r.sources
            .join(" + ")
            .replace(/"/g, '""')}","${r.votedAt || ""}","${r.keywords.join(";")}"`
      )
      .join("\n");
    const blob = new Blob([header + rows], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `merged-final-report-${mergedReport.uniqueVoters}-voters.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function exportCsv() {
    const header = "username,hits,votes_per_user,voted_at,keywords\n";
    const rows = filteredVotes
      .map(
        (v) =>
          `"${String(v.username || "").replace(/"/g, '""')}",${v.done_count},${safeVotesPerUser},"${
            v.voted_at || ""
          }","${(v.keywords || keywords).join(";")}"`
      )
      .join("\n");
    const blob = new Blob([header + rows], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${ch?.slug || "kick"}-${mode}-votes.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="min-h-screen bg-[#070a0f] text-zinc-100 selection:bg-[#53fc18] selection:text-black">
      {/* Ambient top glow */}
      <div className="pointer-events-none fixed inset-x-0 top-0 h-72 bg-[radial-gradient(ellipse_at_top,rgba(83,252,24,0.12),transparent_70%)]" />

      <main className="relative mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8 space-y-6">
        {/* Header */}
        <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-b border-white/10 pb-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#53fc18] text-black font-black text-lg shadow-[0_0_24px_rgba(83,252,24,0.35)]">
              V
            </div>
            <div>
              <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-white">
                Kick Vote Tracker
              </h1>
              <p className="text-xs sm:text-sm text-zinc-400">
                Real-time &amp; full-VOD chat keyword analytics
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs">
            {liveStatus === "running" && (
              <span className="inline-flex items-center gap-2 rounded-full border border-[#53fc18]/30 bg-[#53fc18]/10 px-3 py-1.5 font-medium text-[#53fc18]">
                <span className="h-2 w-2 rounded-full bg-[#53fc18] animate-pulse" />
                Live Tracking Active
              </span>
            )}
            {vodStatus === "scanning" && (
              <span className="inline-flex items-center gap-2 rounded-full border border-sky-400/30 bg-sky-400/10 px-3 py-1.5 font-medium text-sky-300">
                <span className="h-2 w-2 rounded-full bg-sky-400 animate-pulse" />
                Scanning VOD ({vodPercent}%)
              </span>
            )}

            <div className="inline-flex rounded-xl border border-white/10 bg-zinc-900 p-1">
              <button
                type="button"
                onClick={() => setAppView("tracker")}
                className={`rounded-lg px-3.5 py-1.5 font-semibold transition cursor-pointer ${
                  appView === "tracker"
                    ? "bg-[#53fc18] text-black shadow"
                    : "text-zinc-400 hover:text-white"
                }`}
              >
                Live &amp; VOD Tracker
              </button>
              <button
                type="button"
                onClick={() => setAppView("merge")}
                className={`rounded-lg px-3.5 py-1.5 font-semibold transition cursor-pointer ${
                  appView === "merge"
                    ? "bg-[#53fc18] text-black shadow"
                    : "text-zinc-400 hover:text-white"
                }`}
              >
                Merge Reports (CSV / Excel)
              </button>
            </div>
          </div>
        </header>

        {appView === "merge" ? (
          <section className="space-y-6">
            {/* Upload Cards */}
            <div className="rounded-2xl border border-white/10 bg-zinc-900/75 p-5 shadow-xl space-y-5">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h2 className="text-lg font-bold text-white">
                    Combine &amp; Deduplicate Streamer Reports
                  </h2>
                  <p className="text-xs sm:text-sm text-zinc-400">
                    Upload 2+ exported <code className="text-zinc-200">.csv</code> or{" "}
                    <code className="text-zinc-200">.xlsx</code> files from different streamers.
                    Duplicate names are removed automatically and each unique voter counts once ×{" "}
                    {safeVotesPerUser} votes.
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <label className="text-xs text-zinc-400" htmlFor="votes-multiplier-merge">
                    Votes / user:
                  </label>
                  <input
                    id="votes-multiplier-merge"
                    type="number"
                    min={1}
                    max={9999}
                    value={votesPerUser}
                    onChange={(e) => setVotesPerUser(e.target.value)}
                    className="w-20 rounded-xl border border-white/15 bg-zinc-950 px-3 py-1.5 text-sm font-mono text-white focus:border-[#53fc18] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={addReportSlot}
                    className="rounded-xl border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-white/10 cursor-pointer"
                  >
                    + Add File
                  </button>
                </div>
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                {reportSlots.map((slot, idx) => (
                  <div
                    key={slot.id}
                    className="rounded-xl border border-white/10 bg-zinc-950/75 p-4 space-y-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <input
                        className="flex-1 rounded-lg border border-white/10 bg-zinc-900 px-3 py-1.5 text-sm font-semibold text-white focus:border-[#53fc18] focus:outline-none"
                        value={slot.label}
                        onChange={(e) =>
                          setReportSlots((prev) =>
                            prev.map((s) =>
                              s.id === slot.id ? { ...s, label: e.target.value } : s
                            )
                          )
                        }
                        placeholder={`Streamer ${idx + 1} name`}
                      />
                      {reportSlots.length > 2 && (
                        <button
                          type="button"
                          onClick={() => removeReportSlot(slot.id)}
                          className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-xs text-red-300 hover:bg-red-500/20 cursor-pointer"
                        >
                          Remove
                        </button>
                      )}
                    </div>

                    <label className="flex flex-col items-center justify-center rounded-xl border border-dashed border-white/20 bg-zinc-900/50 px-4 py-5 text-center transition hover:border-[#53fc18]/60 cursor-pointer">
                      <span className="text-xs font-semibold text-zinc-200">
                        {slot.parsed
                          ? `Loaded: ${slot.parsed.sourceName}`
                          : "Click to choose .csv or .xlsx file"}
                      </span>
                      <span className="mt-1 text-[11px] text-zinc-500">
                        {slot.parsed
                          ? `${slot.parsed.uniqueUsers.toLocaleString()} unique users (${slot.parsed.rawRows.toLocaleString()} rows, ${slot.parsed.internalDuplicates} internal dupes removed)`
                          : "Supports Kick Vote Tracker CSV exports or Excel .xlsx sheets"}
                      </span>
                      <input
                        type="file"
                        accept=".csv,.xlsx,.tsv,.txt"
                        className="hidden"
                        onChange={(e) => handleReportFileUpload(slot.id, e.target.files?.[0])}
                      />
                    </label>

                    {slot.error && <p className="text-xs text-red-400">{slot.error}</p>}
                  </div>
                ))}
              </div>
            </div>

            {/* Merged Summary & Final Table */}
            {mergedReport && (
              <>
                <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                  <div className="rounded-2xl border border-[#53fc18]/30 bg-zinc-900/75 p-4">
                    <p className="text-xs font-medium text-zinc-400">Final Unique Voters</p>
                    <p className="mt-1 text-2xl sm:text-3xl font-bold text-[#53fc18]">
                      {mergedReport.uniqueVoters.toLocaleString()}
                    </p>
                    <p className="mt-1 text-[11px] text-zinc-500">
                      1 vote counted per person
                    </p>
                  </div>

                  <div className="rounded-2xl border border-[#53fc18]/30 bg-zinc-900/75 p-4">
                    <p className="text-xs font-medium text-zinc-400">
                      Final Total Votes (×{mergedReport.votesPerUser})
                    </p>
                    <p className="mt-1 text-2xl sm:text-3xl font-bold text-white">
                      {mergedReport.totalVotes.toLocaleString()}
                    </p>
                    <p className="mt-1 text-[11px] text-zinc-500">
                      {mergedReport.uniqueVoters.toLocaleString()} × {mergedReport.votesPerUser}
                    </p>
                  </div>

                  <div className="rounded-2xl border border-white/10 bg-zinc-900/75 p-4">
                    <p className="text-xs font-medium text-zinc-400">Duplicates Removed</p>
                    <p className="mt-1 text-2xl sm:text-3xl font-bold text-amber-300">
                      {mergedReport.totalDuplicatesRemoved.toLocaleString()}
                    </p>
                    <p className="mt-1 text-[11px] text-zinc-500">
                      {mergedReport.crossFileDuplicatesRemoved.toLocaleString()} across streamers •{" "}
                      {mergedReport.internalDuplicatesRemoved.toLocaleString()} inside files
                    </p>
                  </div>

                  <div className="rounded-2xl border border-white/10 bg-zinc-900/75 p-4">
                    <p className="text-xs font-medium text-zinc-400">Combined Raw Rows</p>
                    <p className="mt-1 text-2xl sm:text-3xl font-bold text-white">
                      {mergedReport.totalRawRows.toLocaleString()}
                    </p>
                    <p className="mt-1 text-[11px] text-zinc-500">
                      {mergedReport.overlapUsersCount.toLocaleString()} users in 2+ streamers
                    </p>
                  </div>
                </div>

                <div className="rounded-2xl border border-white/10 bg-zinc-900/75 p-5 space-y-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <h3 className="text-sm font-semibold text-white">
                        Final Combined Voters Report ({filteredMergedRows.length.toLocaleString()})
                      </h3>
                      <p className="text-xs text-zinc-500">
                        Deduplicated across all uploaded files — each username appears once
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={mergeSourceFilter}
                        onChange={(e) => setMergeSourceFilter(e.target.value)}
                        className="rounded-xl border border-white/15 bg-zinc-950 px-3 py-1.5 text-xs text-white focus:border-[#53fc18] focus:outline-none"
                      >
                        <option value="all">All unique voters</option>
                        <option value="both">Duplicates (in 2+ streamers)</option>
                        <option value="single">Only 1 streamer</option>
                      </select>

                      <input
                        className="rounded-xl border border-white/15 bg-zinc-950 px-3 py-1.5 text-xs text-white placeholder:text-zinc-500 focus:border-[#53fc18] focus:outline-none"
                        placeholder="Filter by username..."
                        value={mergeFilter}
                        onChange={(e) => setMergeFilter(e.target.value)}
                      />

                      <button
                        type="button"
                        onClick={exportMergedCsv}
                        disabled={filteredMergedRows.length === 0}
                        className="rounded-xl bg-[#53fc18] px-3.5 py-1.5 text-xs font-bold text-black hover:brightness-110 disabled:opacity-40 cursor-pointer"
                      >
                        Download Final Report (CSV)
                      </button>
                    </div>
                  </div>

                  <div className="max-h-[460px] overflow-auto rounded-xl border border-white/10">
                    <table className="w-full text-left text-xs">
                      <thead className="sticky top-0 bg-zinc-950 text-zinc-400 border-b border-white/10">
                        <tr>
                          <th className="px-4 py-3 font-medium">#</th>
                          <th className="px-4 py-3 font-medium">Username</th>
                          <th className="px-4 py-3 font-medium">Streamer(s)</th>
                          <th className="px-4 py-3 font-medium">Raw Hits</th>
                          <th className="px-4 py-3 font-medium">
                            Votes (×{mergedReport.votesPerUser})
                          </th>
                          <th className="px-4 py-3 font-medium">Keywords</th>
                          <th className="px-4 py-3 font-medium">Last Matched</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/5">
                        {filteredMergedRows.length === 0 ? (
                          <tr>
                            <td colSpan={7} className="px-4 py-8 text-center text-zinc-500">
                              No voters match this filter.
                            </td>
                          </tr>
                        ) : (
                          filteredMergedRows.slice(0, 1000).map((r, idx) => (
                            <tr key={r.key} className="hover:bg-white/[0.03]">
                              <td className="px-4 py-2.5 text-zinc-500 font-mono">{idx + 1}</td>
                              <td className="px-4 py-2.5 font-semibold text-white">
                                {r.username}
                              </td>
                              <td className="px-4 py-2.5">
                                <div className="flex flex-wrap gap-1">
                                  {r.sources.map((src) => (
                                    <span
                                      key={src}
                                      className={`rounded px-2 py-0.5 text-[10px] font-medium ${
                                        r.sources.length > 1
                                          ? "bg-amber-400/15 text-amber-200 border border-amber-400/30"
                                          : "bg-white/10 text-zinc-200"
                                      }`}
                                    >
                                      {src}
                                    </span>
                                  ))}
                                </div>
                              </td>
                              <td className="px-4 py-2.5 font-mono text-zinc-400">{r.rawHits}</td>
                              <td className="px-4 py-2.5 font-mono font-bold text-[#53fc18]">
                                {r.votes}
                              </td>
                              <td className="px-4 py-2.5 text-zinc-300">
                                {r.keywords.join(", ") || "—"}
                              </td>
                              <td className="px-4 py-2.5 text-zinc-400 font-mono">
                                {formatTimeLabel(r.votedAt) || r.votedAt || "—"}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}
          </section>
        ) : (
          <>
        {/* Step 1: Channel Search */}
        <section className="rounded-2xl border border-white/10 bg-zinc-900/75 p-5 shadow-xl backdrop-blur">
          <div className="flex flex-col gap-3 sm:flex-row">
            <div className="relative flex-1">
              <input
                className="w-full rounded-xl border border-white/15 bg-zinc-950/90 px-4 py-3 text-sm text-white placeholder:text-zinc-500 focus:border-[#53fc18] focus:outline-none focus:ring-2 focus:ring-[#53fc18]/20"
                placeholder="Enter Kick channel name (e.g. kaashplays, xqc, adinross)"
                value={slugInput}
                onChange={(e) => setSlugInput(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && searchChannel()}
              />
            </div>
            <button
              className="inline-flex items-center justify-center rounded-xl bg-[#53fc18] px-6 py-3 text-sm font-bold text-black transition hover:brightness-110 disabled:opacity-50 cursor-pointer"
              onClick={searchChannel}
              disabled={searching}
            >
              {searching ? "Searching..." : "Search Channel"}
            </button>
          </div>

          {err && (
            <p className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-300">
              {err}
            </p>
          )}

          {ch && (
            <div className="mt-5 flex flex-col gap-4 rounded-xl border border-white/10 bg-zinc-950/70 p-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="text-lg font-bold text-white">{ch.slug}</span>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                      ch.stream?.is_live
                        ? "bg-[#53fc18]/15 text-[#53fc18] border border-[#53fc18]/30"
                        : "bg-zinc-800 text-zinc-400 border border-white/10"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        ch.stream?.is_live ? "bg-[#53fc18]" : "bg-zinc-500"
                      }`}
                    />
                    {ch.stream?.is_live ? "LIVE" : "Offline"}
                  </span>
                  {ch.stream?.is_live && (
                    <span className="text-xs text-zinc-400">
                      {Number(ch.stream.viewer_count || 0).toLocaleString()} viewers
                    </span>
                  )}
                  {ch.category?.name && (
                    <span className="rounded-md bg-white/5 px-2 py-0.5 text-xs text-zinc-300">
                      {ch.category.name}
                    </span>
                  )}
                </div>
                <p className="truncate text-sm text-zinc-400">
                  {ch.stream_title || "No active stream title"}
                </p>
              </div>

              {/* Mode Selector */}
              <div className="inline-flex shrink-0 rounded-xl border border-white/10 bg-zinc-900 p-1">
                <button
                  type="button"
                  onClick={() => handleModeChange("live")}
                  className={`rounded-lg px-4 py-2 text-xs font-semibold transition cursor-pointer ${
                    mode === "live"
                      ? "bg-[#53fc18] text-black shadow"
                      : "text-zinc-400 hover:text-white"
                  }`}
                >
                  Live Stream
                </button>
                <button
                  type="button"
                  onClick={() => handleModeChange("vod")}
                  className={`rounded-lg px-4 py-2 text-xs font-semibold transition cursor-pointer ${
                    mode === "vod"
                      ? "bg-[#53fc18] text-black shadow"
                      : "text-zinc-400 hover:text-white"
                  }`}
                >
                  Old Stream (VOD)
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Step 2: Keywords + Mode Controls */}
        {ch && (
          <section className="grid gap-6 lg:grid-cols-12">
            {/* Multi-Keyword Editor */}
            <div className="lg:col-span-6 rounded-2xl border border-white/10 bg-zinc-900/75 p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">
                    Tracked Keywords
                  </h2>
                  <p className="text-xs text-zinc-500">
                    Add multiple words &amp; edit anytime on this page
                  </p>
                </div>

                {/* Match Mode Toggle */}
                <div className="inline-flex rounded-lg border border-white/10 bg-zinc-950 p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => toggleMatchMode("word")}
                    className={`rounded-md px-2.5 py-1 font-medium transition cursor-pointer ${
                      matchMode === "word"
                        ? "bg-white/15 text-white"
                        : "text-zinc-400 hover:text-white"
                    }`}
                  >
                    Whole word
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleMatchMode("exact")}
                    className={`rounded-md px-2.5 py-1 font-medium transition cursor-pointer ${
                      matchMode === "exact"
                        ? "bg-white/15 text-white"
                        : "text-zinc-400 hover:text-white"
                    }`}
                  >
                    Exact message
                  </button>
                </div>
              </div>

              <div className="flex gap-2">
                <input
                  className="flex-1 rounded-xl border border-white/15 bg-zinc-950 px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-500 focus:border-[#53fc18] focus:outline-none"
                  placeholder="Add keyword(s), e.g. done, voted, 198"
                  value={keywordDraft}
                  onChange={(e) => setKeywordDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === ",") {
                      e.preventDefault();
                      addKeywordsFromInput();
                    }
                  }}
                />
                <button
                  type="button"
                  onClick={addKeywordsFromInput}
                  className="rounded-xl border border-white/15 bg-white/10 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-white/20 cursor-pointer"
                >
                  + Add
                </button>
              </div>

              <div className="flex flex-wrap gap-2">
                {keywords.map((kw) => (
                  <span
                    key={kw}
                    className="inline-flex items-center gap-2 rounded-full border border-[#53fc18]/30 bg-[#53fc18]/10 px-3 py-1 text-xs font-semibold text-[#53fc18]"
                  >
                    {kw}
                    {keywords.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeKeyword(kw)}
                        className="rounded-full text-[#53fc18]/70 hover:text-white cursor-pointer"
                        aria-label={`Remove ${kw}`}
                      >
                        ×
                      </button>
                    )}
                  </span>
                ))}
              </div>

              {keywordSyncNote && (
                <p className="text-xs text-[#53fc18]">{keywordSyncNote}</p>
              )}
            </div>

            {/* Session / VOD Controls */}
            <div className="lg:col-span-6 rounded-2xl border border-white/10 bg-zinc-900/75 p-5 flex flex-col justify-between space-y-4">
              {mode === "live" ? (
                <>
                  <div>
                    <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">
                      Live Stream Controls
                    </h2>
                    <p className="text-xs text-zinc-500 mt-0.5">
                      Runs continuously until {ch.slug} goes offline, or until you pause/finish
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    {liveStatus === "idle" || liveStatus === "done" ? (
                      <button
                        type="button"
                        onClick={startLiveTracking}
                        className="flex-1 rounded-xl bg-[#53fc18] px-5 py-3 text-sm font-bold text-black transition hover:brightness-110 cursor-pointer"
                      >
                        {liveStatus === "done" ? "Start New Live Session" : "Start Live Tracking"}
                      </button>
                    ) : liveStatus === "starting" ? (
                      <button
                        type="button"
                        disabled
                        className="flex-1 rounded-xl bg-[#53fc18]/60 px-5 py-3 text-sm font-bold text-black"
                      >
                        Starting...
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={togglePauseLive}
                          className={`flex-1 rounded-xl px-5 py-3 text-sm font-bold transition cursor-pointer ${
                            liveStatus === "paused"
                              ? "bg-[#53fc18] text-black hover:brightness-110"
                              : "border border-amber-400/40 bg-amber-400/15 text-amber-200 hover:bg-amber-400/25"
                          }`}
                        >
                          {liveStatus === "paused" ? "Resume Tracking" : "Pause"}
                        </button>
                        <button
                          type="button"
                          onClick={finishLiveTracking}
                          className="rounded-xl border border-red-400/40 bg-red-500/15 px-5 py-3 text-sm font-bold text-red-200 transition hover:bg-red-500/25 cursor-pointer"
                        >
                          Done
                        </button>
                      </>
                    )}
                  </div>

                  <div className="min-h-[20px]">
                    {liveNote ? (
                      <p className="text-xs text-zinc-300">{liveNote}</p>
                    ) : !ch.stream?.is_live ? (
                      <p className="text-xs text-amber-300/90">
                        Note: {ch.slug} is currently offline. Live mode tracks when online and stops automatically when offline.
                      </p>
                    ) : (
                      <p className="text-xs text-zinc-500">
                        Ready to capture live messages via Kick webhook.
                      </p>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <div>
                        <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">
                          Old Stream (VOD) Replay
                        </h2>
                        <p className="text-xs text-zinc-500">
                          Select a past stream to scan all chat messages from start to finish
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => loadVodsForChannel(ch.slug)}
                        disabled={vodsLoading || vodStatus === "scanning"}
                        className="text-xs text-zinc-400 hover:text-white disabled:opacity-40 cursor-pointer"
                      >
                        {vodsLoading ? "Loading..." : "Refresh VODs"}
                      </button>
                    </div>

                    <select
                      className="w-full rounded-xl border border-white/15 bg-zinc-950 px-3.5 py-2.5 text-sm text-white focus:border-[#53fc18] focus:outline-none disabled:opacity-60"
                      value={selectedVod ? String(selectedVod.id) : ""}
                      onChange={(e) => {
                        setSelectedVodId(e.target.value);
                        setVodStatus("idle");
                        vodMessagesRef.current = [];
                        setVodDataVersion((v) => v + 1);
                        setVodProgress({ scannedMs: 0, totalMs: 0, msgCount: 0 });
                      }}
                      disabled={vodsLoading || vodStatus === "scanning" || vods.length === 0}
                    >
                      {vods.length === 0 ? (
                        <option value="">
                          {vodsLoading ? "Loading past streams..." : "No past streams found"}
                        </option>
                      ) : (
                        vods.map((v) => (
                          <option key={v.id} value={String(v.id)}>
                            {v.is_live ? "[LIVE SO FAR] " : ""}
                            {formatDateLabel(v.start_time)} • {formatDuration(v.duration_ms)} — {v.title}
                          </option>
                        ))
                      )}
                    </select>
                  </div>

                  {/* VOD Progress Bar */}
                  {vodStatus !== "idle" && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-zinc-200">
                          {vodStatus === "done"
                            ? vodPercent >= 100
                              ? "Analysis Done (100%)"
                              : `Stopped at ${vodPercent}%`
                            : vodStatus === "paused"
                            ? `Paused at ${vodPercent}%`
                            : `Analyzing stream chat... ${vodPercent}%`}
                        </span>
                        <span className="font-mono text-zinc-400">
                          {formatDuration(vodProgress.scannedMs)} /{" "}
                          {formatDuration(vodProgress.totalMs)} •{" "}
                          {vodProgress.msgCount.toLocaleString()} msgs
                        </span>
                      </div>
                      <div className="h-2.5 w-full overflow-hidden rounded-full bg-zinc-950 border border-white/10">
                        <div
                          className="h-full rounded-full bg-[#53fc18] transition-all duration-300"
                          style={{ width: `${vodPercent}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {vodError && (
                    <p className="text-xs text-red-400">{vodError}</p>
                  )}

                  <div className="flex flex-wrap items-center gap-3">
                    {vodStatus === "idle" || vodStatus === "done" ? (
                      <button
                        type="button"
                        onClick={startVodAnalysis}
                        disabled={!selectedVod || vodsLoading}
                        className="flex-1 rounded-xl bg-[#53fc18] px-5 py-3 text-sm font-bold text-black transition hover:brightness-110 disabled:opacity-40 cursor-pointer"
                      >
                        {vodStatus === "done" ? "Re-Analyze Full Stream" : "Analyze Full Stream"}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={togglePauseVod}
                          className={`flex-1 rounded-xl px-5 py-3 text-sm font-bold transition cursor-pointer ${
                            vodStatus === "paused"
                              ? "bg-[#53fc18] text-black hover:brightness-110"
                              : "border border-amber-400/40 bg-amber-400/15 text-amber-200 hover:bg-amber-400/25"
                          }`}
                        >
                          {vodStatus === "paused" ? "Resume Scan" : "Pause"}
                        </button>
                        <button
                          type="button"
                          onClick={finishVodAnalysis}
                          className="rounded-xl border border-red-400/40 bg-red-500/15 px-5 py-3 text-sm font-bold text-red-200 transition hover:bg-red-500/25 cursor-pointer"
                        >
                          Done
                        </button>
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          </section>
        )}

        {/* Step 3: Analytics Dashboard */}
        {showDashboard && (
          <section className="space-y-6">
            {/* KPI Cards */}
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
              <div className="rounded-2xl border border-white/10 bg-zinc-900/75 p-4">
                <p className="text-xs font-medium text-zinc-400">Unique Chatters</p>
                <p className="mt-1 text-2xl sm:text-3xl font-bold text-white">
                  {activeStats.chattersCount.toLocaleString()}
                </p>
              </div>
              <div className="rounded-2xl border border-[#53fc18]/25 bg-zinc-900/75 p-4">
                <p className="text-xs font-medium text-zinc-400">Matched Voters (1 each)</p>
                <p className="mt-1 text-2xl sm:text-3xl font-bold text-[#53fc18]">
                  {activeStats.votersCount.toLocaleString()}
                </p>
              </div>
              <div className="rounded-2xl border border-[#53fc18]/25 bg-zinc-900/75 p-4">
                <p className="text-xs font-medium text-zinc-400">
                  Total Votes (×{safeVotesPerUser})
                </p>
                <p className="mt-1 text-2xl sm:text-3xl font-bold text-white">
                  {(activeStats.votersCount * safeVotesPerUser).toLocaleString()}
                </p>
              </div>
              <div className="rounded-2xl border border-white/10 bg-zinc-900/75 p-4">
                <p className="text-xs font-medium text-zinc-400">Participation Rate</p>
                <p className="mt-1 text-2xl sm:text-3xl font-bold text-white">
                  {participationRate}%
                </p>
              </div>
              <div className="rounded-2xl border border-white/10 bg-zinc-900/75 p-4">
                <p className="text-xs font-medium text-zinc-400">Total Keyword Hits</p>
                <p className="mt-1 text-2xl sm:text-3xl font-bold text-white">
                  {activeStats.totalHits.toLocaleString()}
                </p>
              </div>
            </div>

            {/* Chart + Keyword Breakdown */}
            <div className="grid gap-6 lg:grid-cols-12">
              <div className="lg:col-span-8 rounded-2xl border border-white/10 bg-zinc-900/75 p-5">
                <div className="mb-4 flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-semibold text-white">Keyword Activity Over Time</h3>
                    <p className="text-xs text-zinc-500">Matched messages grouped by minute</p>
                  </div>
                </div>
                <div className="h-64 w-full">
                  {activeStats.chartData.length === 0 ? (
                    <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-white/10 text-xs text-zinc-500">
                      Waiting for keyword matches to chart...
                    </div>
                  ) : (
                    <ResponsiveContainer width="100%" height="100%">
                      <AreaChart data={activeStats.chartData}>
                        <defs>
                          <linearGradient id="kickGreen" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="5%" stopColor="#53fc18" stopOpacity={0.4} />
                            <stop offset="95%" stopColor="#53fc18" stopOpacity={0.02} />
                          </linearGradient>
                        </defs>
                        <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" />
                        <XAxis
                          dataKey="time"
                          stroke="#71717a"
                          fontSize={11}
                          tickLine={false}
                        />
                        <YAxis
                          stroke="#71717a"
                          fontSize={11}
                          tickLine={false}
                          allowDecimals={false}
                        />
                        <Tooltip
                          contentStyle={{
                            backgroundColor: "#09090b",
                            border: "1px solid rgba(255,255,255,0.12)",
                            borderRadius: "10px",
                            color: "#fff",
                            fontSize: "12px",
                          }}
                        />
                        <Area
                          type="monotone"
                          dataKey="hits"
                          stroke="#53fc18"
                          strokeWidth={2}
                          fill="url(#kickGreen)"
                        />
                      </AreaChart>
                    </ResponsiveContainer>
                  )}
                </div>
              </div>

              <div className="lg:col-span-4 rounded-2xl border border-white/10 bg-zinc-900/75 p-5 space-y-4">
                <div>
                  <h3 className="text-sm font-semibold text-white">Keyword Breakdown</h3>
                  <p className="text-xs text-zinc-500">
                    {showVodDashboard
                      ? "Live counts per keyword (updates instantly if edited)"
                      : "Active tracked keywords for this session"}
                  </p>
                </div>

                <div className="space-y-3">
                  {keywords.map((kw) => {
                    const count = activeStats.keywordHits?.[kw] ?? null;
                    const max = Math.max(
                      1,
                      ...Object.values(activeStats.keywordHits || { _: 1 })
                    );
                    const pct = count !== null ? Math.round((count / max) * 100) : 100;
                    return (
                      <div key={kw} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-semibold text-zinc-200">{kw}</span>
                          <span className="font-mono text-zinc-400">
                            {count !== null ? `${count.toLocaleString()} hits` : "Active"}
                          </span>
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-950">
                          <div
                            className="h-full rounded-full bg-[#53fc18]/80 transition-all"
                            style={{ width: `${count === 0 ? 0 : pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Voters Table */}
            <div className="rounded-2xl border border-white/10 bg-zinc-900/75 p-5 space-y-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h3 className="text-sm font-semibold text-white">
                    Matched Voters ({filteredVotes.length.toLocaleString()})
                  </h3>
                  <p className="text-xs text-zinc-500">
                    All users who typed any tracked keyword
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <input
                    className="rounded-xl border border-white/15 bg-zinc-950 px-3 py-1.5 text-xs text-white placeholder:text-zinc-500 focus:border-[#53fc18] focus:outline-none"
                    placeholder="Filter by username..."
                    value={voterFilter}
                    onChange={(e) => setVoterFilter(e.target.value)}
                  />
                  <button
                    type="button"
                    onClick={exportCsv}
                    disabled={filteredVotes.length === 0}
                    className="rounded-xl border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/10 disabled:opacity-40 cursor-pointer"
                  >
                    Export CSV
                  </button>
                </div>
              </div>

              <div className="max-h-96 overflow-auto rounded-xl border border-white/10">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-zinc-950 text-zinc-400 border-b border-white/10">
                    <tr>
                      <th className="px-4 py-3 font-medium">#</th>
                      <th className="px-4 py-3 font-medium">Username</th>
                      <th className="px-4 py-3 font-medium">Hits</th>
                      {showVodDashboard && <th className="px-4 py-3 font-medium">Keywords</th>}
                      <th className="px-4 py-3 font-medium">Last Matched</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {filteredVotes.length === 0 ? (
                      <tr>
                        <td
                          colSpan={showVodDashboard ? 5 : 4}
                          className="px-4 py-8 text-center text-zinc-500"
                        >
                          No matching votes yet.
                        </td>
                      </tr>
                    ) : (
                      filteredVotes.slice(0, 500).map((v, idx) => (
                        <tr key={v.user_id || v.username || idx} className="hover:bg-white/[0.03]">
                          <td className="px-4 py-2.5 text-zinc-500 font-mono">{idx + 1}</td>
                          <td className="px-4 py-2.5 font-semibold text-white">
                            {v.username}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-[#53fc18]">
                            {v.done_count || 1}
                          </td>
                          {showVodDashboard && (
                            <td className="px-4 py-2.5">
                              <div className="flex flex-wrap gap-1">
                                {(v.keywords || []).map((k) => (
                                  <span
                                    key={k}
                                    className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-zinc-200"
                                  >
                                    {k}
                                  </span>
                                ))}
                              </div>
                            </td>
                          )}
                          <td className="px-4 py-2.5 text-zinc-400 font-mono">
                            {formatTimeLabel(v.voted_at)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        )}
          </>
        )}
      </main>
    </div>
  );
}
