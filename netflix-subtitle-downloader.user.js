// ==UserScript==
// @name         Netflix Subtitle Downloader
// @namespace    http://tampermonkey.net/
// @version      2.5.0
// @description  Download Netflix subtitles - Simple & Free. Fixed for the latest Netflix (encrypted subtitle manifests). For batch download (all languages/seasons) and better UX, get the full extension!
// @author       Subtiltee
// @match        https://www.netflix.com/*
// @icon         https://www.netflix.com/favicon.ico
// @grant        none
// @license      Proprietary
// @inject-into  page
// @run-at       document-start
// ==/UserScript==

;(function () {
  'use strict'

  const CONFIG = {
    debug: true,
    websiteUrl: 'https://subtiltee.com/subtitle-downloader',
    storeUrls: {
      chrome:
        'https://chromewebstore.google.com/detail/subtitle-downloader-for-y/flnhbocnpgofdjnmhogoanlilfmeneph',
      firefox: 'https://addons.mozilla.org/en-US/firefox/addon/subtitles-streaming-dl',
      edge: 'https://microsoftedge.microsoft.com/addons/detail/subtitle-downloader-for-y/pgcpmjnfaedbodloldemfgdoccfgaecp',
    },
    colors: { primary: '#e50914', secondary: '#f40612', background: '#0f0f0f', text: '#ffffff' },
  }

  const UTM_SOURCE = 'github';
  const UTM_MEDIUM = 'userscript';
  
  const subCache = {}
  const SUB_TYPES = {
    subtitles: '',
    closedcaptions: '[sdh]',
    CLOSEDCAPTIONS: '[sdh]'
  };

  const ALL_FORMATS = ['webvtt-lssdh-ios8', 'imsc1.1', 'dfxp-ls-sdh', 'simplesdh']
  const FORMAT_EXT = {
    'webvtt-lssdh-ios8': 'vtt',
    'dfxp-ls-sdh': 'dfxp',
    simplesdh: 'xml',
    'imsc1.1': 'xml',
  }

  function log(...args) {
    console.log('[Netflix Subtitle DL]', ...args)
  }

  function sanitizeFilename(str) {
    return str
      .replace(/[^a-z0-9]/gi, '_')
      .replace(/_{2,}/g, '_')
      .trim()
  }

  // Hijack JSON.parse to intercept subtitle manifests.
  // NOTE: on current Netflix builds the manifest is delivered over encrypted MSL
  // (decoded in WASM), so this hook rarely fires anymore and `subCache` usually stays
  // empty. It's kept as a best-effort FAST PATH for older builds; the real resolution
  // now happens via getUrlFromPlayerInternals() during download.
  const originalParse = JSON.parse
  JSON.parse = function (text) {
    const data = originalParse(text)
    try {
      if (data?.result?.timedtexttracks && data.result.movieId) {
        log('Intercepted timedtexttracks for movieId:', data.result.movieId)
        processSubtitles(data.result)
      }
    } catch (e) {
      log('Error in JSON.parse hook:', e)
    }
    return data
  }

  /**
   * Process subtitle info from Netflix API (Synchronized with shared injector logic)
   */
  function processSubtitles(result) {
    const tracks = result.timedtexttracks,
      movieId = result.movieId,
      subs = {}
    
    if (!subCache[movieId]) subCache[movieId] = {};
    const movieSubs = subCache[movieId];

    for (const track of tracks) {
      if (track.isNoneTrack || !track.ttDownloadables) continue
      
      let type = SUB_TYPES[track.rawTrackType];
      if (typeof type === 'undefined') type = `[${track.rawTrackType}]`;

      const variant = typeof track.trackVariant === 'undefined' ? '' : `-${track.trackVariant}`
      const forcedSuffix = track.isForcedNarrative ? '-forced' : '';
      const langBase = track.language + type;
      const langFull = langBase + variant + forcedSuffix;
      
      const formats = {}
      for (const format of ALL_FORMATS) {
        const dl = track.ttDownloadables[format]
        if (dl) {
          const urls = dl.downloadUrls
            ? Object.values(dl.downloadUrls)
            : dl.urls
              ? dl.urls.map((u) => u.url)
              : null
          if (urls) formats[format] = [urls, FORMAT_EXT[format]]
        }
      }

      if (Object.keys(formats).length > 0) {
        // Store with full variant key
        movieSubs[langFull] = formats;
        
        // CRITICAL: Also store alias WITHOUT variant (for polling compatibility)
        if (variant !== '') {
          const aliasKey = langBase + forcedSuffix;
          if (!movieSubs[aliasKey]) {
            movieSubs[aliasKey] = formats;
            log('Created variant alias:', aliasKey, '→', langFull);
          }
        }
      }
    }
    
    log('Cache updated. Tracks available:', Object.keys(movieSubs).length)
  }

  // ==========================================================================
  // PLAYER-INTERNALS URL RESOLUTION (v1.14.1 logic, ported from the extension)
  //
  // Netflix moved subtitle manifests to encrypted MSL decoded in WASM, so the legacy
  // JSON.parse hijack above no longer fires and `subCache` stays empty. The resolved
  // subtitle URLs still live in the player's internal object graph, behind a heavily
  // obfuscated path that changes between builds (and mid-session), so we DISCOVER the
  // container by scanning instead of hardcoding a path. This is what makes the script
  // work on the current Netflix again.
  // ==========================================================================

  const INTERNAL_PROFILE_TO_EXTENSION = {
    'webvtt-lssdh-ios8': 'vtt',
    'imsc1.1': 'xml',
    'dfxp-ls-sdh': 'dfxp',
    simplesdh: 'xml',
  }

  // Live reference to the discovered internal track-entry container (cached across calls),
  // and the movieId it was validated for. The trackId describes the track, NOT the title
  // ("T:2:0;1;ja;0;0;0;0;" is identical across movies), so a container cached without an
  // owner hands back the PREVIOUS episode's URL after a "Next episode" SPA navigation.
  let internalTrackContainerRef = null
  let internalTrackContainerMovieId = null
  // url -> movieId it was served for. One subtitle URL belongs to exactly one title, so a
  // URL already served for another title proves Netflix has not swapped its internals yet.
  const servedUrlOwners = new Map()

  // True when `o` is a Netflix internal subtitle track entry carrying a resolved URL,
  // i.e. shaped like { trackId, urls: [{ url }], profile }.
  function isInternalTrackEntry(o) {
    return (
      o &&
      typeof o === 'object' &&
      typeof o.trackId === 'string' &&
      Array.isArray(o.urls) &&
      o.urls.length > 0
    )
  }

  // Scan window.netflix.player.MediaSession for the array of track entries. ~3ms, run
  // only on a cache miss.
  // Root of the container walk. MediaSession.lastPlayingPlayer is only set once playback
  // has STARTED: before that (home-banner launch, background tab, blocked autoplay) the
  // MediaSession walk sees ~3 nodes and every lookup fails. The player returned by the
  // official session API is the same object and is available earlier.
  function getInternalWalkRoot() {
    const mediaSession = window?.netflix?.player?.MediaSession
    if (mediaSession?.lastPlayingPlayer) return mediaSession
    return getNetflixPlayer() || mediaSession || null
  }

  function getCurrentMovieId() {
    try {
      const id = getNetflixPlayer()?.getMovieId()
      return id === undefined || id === null ? null : String(id)
    } catch {
      return null
    }
  }

  function discoverInternalTrackContainer() {
    const root = getInternalWalkRoot()
    if (!root) return null

    const visited = new WeakSet()
    let nodeCount = 0
    let found = null

    const walk = (node, depth) => {
      if (found || !node || typeof node !== 'object' || depth > 16) return
      if (visited.has(node)) return
      visited.add(node)
      if (++nodeCount > 500000) return

      if (Array.isArray(node) && node.some(isInternalTrackEntry)) {
        found = node
        return
      }

      let keys
      try {
        keys = Object.getOwnPropertyNames(node)
      } catch {
        return
      }
      for (const key of keys) {
        if (key === '__proto__') continue
        let value
        try {
          value = node[key]
        } catch {
          continue
        }
        if (value && typeof value === 'object') walk(value, depth + 1)
      }
    }

    walk(root, 0)
    return found
  }

  // Look up a track's subtitle URL inside `container` by exact trackId match.
  // Prefers an entry in `preferredProfile` when Netflix loaded one; the returned extension
  // always matches the profile actually served (never the one merely requested).
  function readUrlFromContainer(container, trackId, preferredProfile = null) {
    if (!Array.isArray(container)) return null
    let fallback = null
    for (const entry of container) {
      if (entry?.trackId === trackId && isInternalTrackEntry(entry)) {
        const url = entry.urls[0]?.url
        if (!url) continue
        const result = {
          url,
          profile: entry.profile,
          extension: INTERNAL_PROFILE_TO_EXTENSION[entry.profile] ?? 'xml',
        }
        if (!preferredProfile || entry.profile === preferredProfile) return result
        if (!fallback) fallback = result
      }
    }
    return fallback
  }

  // Read the subtitle URL for an already-activated track from the player internals.
  // Returns null (not an error) when the URL isn't populated yet or may be stale — the
  // caller keeps polling, so we wait for the condition rather than for a fixed delay.
  // Identity gates ported from the extension's shared injector (v1.18-v1.23):
  //   A. the player is on another title than the one requested -> wait
  //   B. the cached container was validated for another title -> drop and re-discover
  //   C. the URL was already served for another title -> stale, wait. This one needs no
  //      Netflix anchor: on an episode change the player keeps reporting the PREVIOUS
  //      movieId for ~126ms while the container still holds its URLs.
  function getUrlFromPlayerInternals(trackId, requestedMovieId, preferredProfile) {
    try {
      const liveMovieId = getCurrentMovieId()

      // Gate A
      if (requestedMovieId && liveMovieId && String(requestedMovieId) !== liveMovieId) return null

      // Gate B
      if (internalTrackContainerRef && internalTrackContainerMovieId !== liveMovieId) {
        internalTrackContainerRef = null
        internalTrackContainerMovieId = null
      }

      // Gate C (ownership, not recency: re-downloading the same title is still accepted)
      const accept = (result) => {
        if (!result) return null
        const owner = servedUrlOwners.get(result.url)
        if (owner && liveMovieId && owner !== liveMovieId) {
          log(`Rejected stale URL (belongs to ${owner}, now on ${liveMovieId})`)
          return null
        }
        if (liveMovieId) servedUrlOwners.set(result.url, liveMovieId)
        return result
      }

      if (internalTrackContainerRef) {
        const cached = accept(readUrlFromContainer(internalTrackContainerRef, trackId, preferredProfile))
        if (cached) return cached
        // Valid container, URL not loaded yet for this track: let the poll loop retry
        if (internalTrackContainerRef.some(isInternalTrackEntry)) return null
      }

      const container = discoverInternalTrackContainer()
      if (!container) {
        internalTrackContainerRef = null
        return null
      }
      // Cache it for the poll loop but UNLABELLED, so Gate B re-validates it next call:
      // a re-discovery during the swap can land on the previous episode's array.
      internalTrackContainerRef = container
      internalTrackContainerMovieId = null

      const result = accept(readUrlFromContainer(container, trackId, preferredProfile))
      // Label only under a real identity: a `null` label would make Gate B read
      // `null !== null` -> false and keep serving the previous episode's container.
      if (result && liveMovieId) internalTrackContainerMovieId = liveMovieId
      return result
    } catch (e) {
      log('Error reading player internals:', e.message)
      return null
    }
  }

  function getNetflixPlayer() {
    const vp = window.netflix?.appContext?.state?.playerApp?.getAPI()?.videoPlayer
    if (!vp) return null
    const sessions = vp.getAllPlayerSessionIds?.() || []
    const watchSessions = sessions.filter((id) => id.includes('watch'))
    const sessionId = watchSessions[watchSessions.length - 1] || sessions[sessions.length - 1]
    return sessionId ? vp.getVideoPlayerBySessionId(sessionId) : null
  }

  function getVideoInfo() {
    const player = getNetflixPlayer(),
      movieId = player?.getMovieId()
    if (!movieId) return null
    try {
      const videoApi = window.netflix?.appContext?.state?.playerApp
        ?.getAPI?.()
        ?.getVideoMetadataByVideoId?.(movieId)
        ?.getCurrentVideo?.()
      if (videoApi) {
        return {
          title: videoApi.getTitle?.(),
          isSerie: videoApi.isEpisodic?.() === true,
          season: videoApi.getSeason?.()?._season?.seq,
          episode: videoApi.getEpisodeNumber?.(),
        }
      }
    } catch (e) {}
    return null
  }

  function getAvailableSubtitles() {
    const player = getNetflixPlayer()
    if (!player) return []
    return (player.getTimedTextTrackList?.() || [])
      // Netflix's "Off" entry is the forced-narrative track of the audio language (usually
      // with no file at all). Filter on the flag, not the name: in a Japanese/Korean UI it
      // is renamed to the language and would otherwise look like a real track.
      .filter((t) => !t.isNoneTrack && t.isForcedNarrative !== true)
      .map((t) => ({
        language: t.bcp47 || t.language || 'unknown',
        label: t.displayName || t.language || 'Unknown',
        track: t,
      }))
  }

  function resetDownloadBtn(btn) {
    if (btn) {
      btn.disabled = false
      btn.innerHTML = '<span>⬇️</span><span>Download Subtitle</span>'
    }
  }

  // Fetch a subtitle URL, save it as a file, and reset the button.
  async function saveSubtitleFile(url, ext, track, info, videoId, btn) {
    try {
      const response = await fetch(url)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const content = await response.text()

      let filename = info?.title ? sanitizeFilename(info.title) : `Netflix_${videoId}`
      if (info?.isSerie && info.season) filename += `_S${info.season}E${info.episode}`
      filename += `.${track.language}.${ext}`

      const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
      const objUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = objUrl
      a.download = filename
      a.click()
      URL.revokeObjectURL(objUrl)
      log('Download success')
    } catch (e) {
      alert('Download failed: ' + e.message)
    } finally {
      resetDownloadBtn(btn)
    }
  }

  /**
   * Download flow (v2.4.0 — player-internals resolution).
   *
   * Netflix's encrypted-MSL migration killed the JSON.parse hijack, so we resolve the
   * URL from the player's internal state instead. Flow, matching the extension:
   *   1. Try the legacy subCache (fast path, still works on old builds).
   *   2. Otherwise: activate the track, then poll the player internals by trackId until
   *      the resolved URL appears (or the budget runs out).
   */
  async function downloadSubtitle(track, format = 'auto', btn = null) {
    const player = getNetflixPlayer()
    const videoId = player?.getMovieId()
    const info = getVideoInfo()

    if (!player || !videoId) {
      resetDownloadBtn(btn)
      return alert('Player not ready.')
    }

    // --- Fast path: legacy subCache (populated by the JSON.parse hijack, if it fired) ---
    const lang = track.language
    const typeSuffix =
      track.track.rawTrackType === 'closedcaptions' || track.track.rawTrackType === 'CLOSEDCAPTIONS'
        ? '[sdh]'
        : ''
    const forcedSuffix = track.track.isForcedNarrative ? '-forced' : ''
    const possibleKeys = [
      lang + typeSuffix + forcedSuffix,
      lang + typeSuffix,
      lang + forcedSuffix,
      lang,
    ]
    const movieCache = subCache[videoId] || {}
    for (const key of possibleKeys) {
      const match = Object.keys(movieCache).find((k) => k.toLowerCase() === key.toLowerCase())
      if (match) {
        const cached = movieCache[match]
        const formatToUse = format === 'auto' ? Object.keys(cached)[0] : format
        const cachedFormat = cached[formatToUse] || Object.values(cached)[0]
        if (cachedFormat) {
          const [urls, ext] = cachedFormat
          log(`Cache hit: "${match}" for track "${track.label}"`)
          return saveSubtitleFile(urls[0], ext, track, info, videoId, btn)
        }
      }
    }

    // --- Main path: activate the track and poll the player internals for its URL ---
    const trackId = track.track.trackId || track.track.new_track_id
    if (!trackId) {
      resetDownloadBtn(btn)
      return alert('Could not resolve this subtitle track. Try another language.')
    }

    if (btn) btn.textContent = '⏳ Loading track...'
    try {
      player.setTimedTextTrack(track.track)
    } catch (e) {
      log('setTimedTextTrack failed:', e.message)
    }

    // Poll internals: URL appears shortly after activation. ~60 × 250ms = 15s budget.
    const MAX_ATTEMPTS = 60
    const INTERVAL_MS = 250
    let attempt = 0
    const poll = () => {
      attempt++
      const internal = getUrlFromPlayerInternals(
        trackId,
        videoId,
        format === 'auto' ? null : format
      )
      if (internal?.url) {
        // The extension must follow the content actually served: renaming an XML file to
        // .vtt only produced unreadable files.
        if (format !== 'auto' && internal.profile !== format) {
          log(`Format ${format} not loaded by Netflix for this track, saving ${internal.profile} instead`)
        }
        saveSubtitleFile(internal.url, internal.extension, track, info, videoId, btn)
        return
      }
      if (attempt >= MAX_ATTEMPTS) {
        resetDownloadBtn(btn)
        alert(
          'Could not fetch this subtitle. Netflix may not have loaded it yet — try playing the video for a second, then retry.'
        )
        return
      }
      setTimeout(poll, INTERVAL_MS)
    }
    poll()
  }

  function updateTitleDisplay() {
    const titleEl = document.getElementById('subtiltee-video-title'),
      info = getVideoInfo()
    if (titleEl && info && info.title) {
      let displayTitle = info.title
      if (info.isSerie && info.season) displayTitle += ` (S${info.season}E${info.episode})`
      if (titleEl.textContent !== displayTitle) {
        titleEl.textContent = displayTitle
        titleEl.style.display = 'block'
      }
    }
  }

  function getStoreUrl(browser = null) {
    const ua = navigator.userAgent
    let b = browser
    if (!b) {
      if (ua.includes('Edg/')) b = 'edge'
      else if (ua.includes('Firefox/')) b = 'firefox'
      else b = 'chrome'
    }
    return `${CONFIG.storeUrls[b] || CONFIG.storeUrls.chrome}?utm_source=${UTM_SOURCE}&utm_medium=${UTM_MEDIUM}&utm_campaign=netflix`
  }

  function getWebsiteUrl() {
    return `${CONFIG.websiteUrl}?ref=${UTM_SOURCE}&utm_source=${UTM_SOURCE}&utm_medium=${UTM_MEDIUM}&utm_campaign=netflix`
  }

  function createUI() {
    if (document.getElementById('subtiltee-widget')) return
    const container = document.createElement('div')
    container.id = 'subtiltee-widget'
    container.style.cssText =
      "position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);width:720px;background:#0f0f0f;border:1px solid #222;border-radius:24px;padding:32px;box-shadow:0 40px 100px rgba(0,0,0,0.9);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#fff;z-index:2147483647;display:flex;gap:32px;transition:transform 0.2s cubic-bezier(0.2,0.8,0.2,1);"
    container.innerHTML = `
            <button id="subtiltee-close" style="position:absolute;right:16px;top:16px;background:rgba(255,255,255,0.05);border:none;color:#888;font-size:18px;cursor:pointer;width:32px;height:32px;border-radius:50%;display:flex;align-items:center;justify-content:center;transition:all 0.2s;z-index:10;">✕</button>
            <div style="flex: 1.2; display: flex; flex-direction: column; border-right: 1px solid #222; padding-right: 32px;">
                <div id="subtiltee-header" style="cursor:move;user-select:none;margin-bottom:24px;">
                    <div style="display:flex;align-items:center;gap:12px;margin-bottom:8px;"><span style="font-size:32px;">📥</span><div style="font-size:22px;font-weight:800;letter-spacing:-0.5px;color:#fff;">Subtitle Downloader</div></div>
                    <div id="status" style="display:inline-block;font-size:12px;font-weight:700;padding:6px 14px;background:rgba(255,255,255,0.05);border-radius:20px;color:#888;border:1px solid rgba(255,255,255,0.1);">Scanning...</div>
                </div>
                <div style="margin-bottom:24px; flex-grow: 1;">
                    <div id="subtiltee-video-title" style="font-size:14px;font-weight:700;color:${CONFIG.colors.primary};margin-bottom:16px;display:none;padding:12px;background:rgba(229,9,20,0.1);border-radius:10px;border:1px solid rgba(229,9,20,0.2);text-align:center;"></div>
                    <div style="margin-bottom:10px;font-size:11px;font-weight:700;color:#666;text-transform:uppercase;text-align:center;">Select Language</div>
                    <select id="subtitle-select" style="width:100%;padding:14px;border:1px solid #333;border-radius:14px;background:#161616;color:#fff;font-size:15px;outline:none;appearance:none;text-align-last:center;"><option disabled selected>Scanning...</option></select>
                </div>
                <div style="margin-bottom:24px;">
                    <div style="margin-bottom:8px;font-size:11px;font-weight:700;color:#666;text-transform:uppercase;text-align:center;">Format</div>
                    <select id="format-select" style="width:100%;padding:10px;border:1px solid #333;border-radius:14px;background:#161616;color:white;font-size:13px;outline:none;text-align-last:center;"><option value="auto">Auto (Best Quality)</option><option value="imsc1.1">IMSC1.1 (XML)</option><option value="dfxp-ls-sdh">DFXP (XML)</option><option value="simplesdh">Simple (XML)</option><option value="webvtt-lssdh-ios8">WebVTT (VTT)</option></select>
                </div>
                <button id="download-btn" style="width:100%;padding:18px;background:${CONFIG.colors.primary};border:none;border-radius:16px;color:white;font-size:16px;font-weight:800;cursor:pointer;box-shadow:0 10px 25px rgba(229,9,20,0.3);transition:all 0.2s;display:flex;align-items:center;justify-content:center;gap:10px;"><span>⬇️</span><span>Download Subtitle</span></button>
                <div style="margin-top:24px;padding:16px;background:rgba(255,255,255,0.03);border-radius:14px;border:1px dashed rgba(255,255,255,0.1);font-size:11px;color:#888;line-height:1.5;"><div style="font-weight:800;color:#fff;margin-bottom:6px;display:flex;align-items:center;gap:6px;"><span>💡</span><span>Why this Lite script?</span></div>This tool is meant to be simple & lightweight. If you don't want to waste your time and <b>Download ALL subtitle languages</b> or <b>Full Seasons</b> in 1-click, the extension is for you!</div>
            </div>
            <div style="flex: 1; display: flex; flex-direction: column;">
                <div id="extension-card" style="background:linear-gradient(165deg, #1a1a1a 0%, #111 100%);border:1px solid #333;border-radius:20px;padding:24px;cursor:pointer;flex-grow:1;display:flex;flex-direction:column;">
                    <div style="margin-bottom:16px;"><div style="font-size:14px;color:#4ade80;font-weight:800;margin-bottom:4px;">⭐⭐⭐⭐⭐ Join 3,000+ happy users</div><div style="font-size:20px;font-weight:800;color:#fff;margin-bottom:8px;">Official Extension <span style="font-size:12px;background:${CONFIG.colors.primary};padding:2px 8px;border-radius:6px;">ALL-IN-ONE</span></div><div style="font-size:13px;line-height:1.5;color:#aaa;">Stop managing 5+ separate scripts! This Lite version is extracted from my official extension that works on <b>Netflix, YouTube, Disney+, Prime, Max</b> & 10+ more.</div></div>
                    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:20px;"><div style="background:rgba(255,255,255,0.03);padding:10px;border-radius:12px;border:1px solid rgba(74,222,128,0.3);display:flex;align-items:center;gap:8px;grid-column: span 2;"><span style="font-size:16px;">📁</span><span style="font-size:11px;font-weight:700;color:#4ade80;">Batch Download (All Langs & Seasons)</span></div><div style="background:rgba(255,255,255,0.03);padding:10px;border-radius:12px;display:flex;align-items:center;gap:8px;"><span style="font-size:16px;">📄</span><span style="font-size:11px;font-weight:700;color:#ccc;">SRT, VTT, ASS...</span></div><div style="background:rgba(255,255,255,0.03);padding:10px;border-radius:12px;display:flex;align-items:center;gap:8px;"><span style="font-size:16px;">🌐</span><span style="font-size:11px;font-weight:700;color:#ccc;">Dual & Translate</span></div></div>
                    <div class="subtiltee-extension-btn" style="margin-top:auto;width:100%;padding:14px;background:#fff;border-radius:12px;color:#000;font-size:14px;font-weight:800;text-align:center;transition:all 0.2s;">Get All-in-One Extension (Free) →</div>
                </div>
                <div style="margin-top:20px;"><div style="text-align:center;margin-bottom:10px;font-size:10px;font-weight:700;color:#555;text-transform:uppercase;">Direct Store Install</div><div style="display:flex;gap:8px;"><button class="store-btn" data-browser="chrome" style="flex:1;padding:10px;background:#161616;border:1px solid #333;border-radius:10px;color:#fff;font-size:10px;font-weight:700;">🌐 Chrome</button><button class="store-btn" data-browser="firefox" style="flex:1;padding:10px;background:#161616;border:1px solid #333;border-radius:10px;color:#fff;font-size:10px;font-weight:700;">🦊 Firefox</button><button class="store-btn" data-browser="edge" style="flex:1;padding:10px;background:#161616;border:1px solid #333;border-radius:10px;color:#fff;font-size:10px;font-weight:700;">🟦 Edge</button></div></div>
            </div>`
    document.body.appendChild(container)
    const extensionCard = container.querySelector('#extension-card'),
      extensionBtn = container.querySelector('.subtiltee-extension-btn'),
      downloadBtn = container.querySelector('#download-btn'),
      subSelect = container.querySelector('#subtitle-select'),
      formatSelect = container.querySelector('#format-select')

    extensionCard.onmouseover = () => {
      extensionCard.style.borderColor = CONFIG.colors.primary
      extensionCard.style.background = 'linear-gradient(165deg, #222 0%, #161616 100%)'
      if (extensionBtn) extensionBtn.style.transform = 'scale(1.02)'
    }
    extensionCard.onmouseout = () => {
      extensionCard.style.borderColor = '#333'
      extensionCard.style.background = 'linear-gradient(165deg, #1a1a1a 0%, #111 100%)'
      if (extensionBtn) extensionBtn.style.transform = 'scale(1)'
    }

    downloadBtn.onclick = () => {
      const subs = getAvailableSubtitles()
      if (subSelect.selectedIndex >= 0) {
        downloadBtn.disabled = true
        downloadBtn.textContent = '⏳ Downloading...'
        downloadSubtitle(subs[subSelect.selectedIndex], formatSelect.value, downloadBtn)
      } else {
        alert('Please select a subtitle first.')
      }
    }

    extensionCard.onclick = () => window.open(getWebsiteUrl(), '_blank')
    container.querySelector('#subtiltee-close').onclick = () => (container.style.display = 'none')
    container
      .querySelectorAll('.store-btn')
      .forEach(
        (btn) => (btn.onclick = () => window.open(getStoreUrl(btn.dataset.browser), '_blank'))
      )

    // Dragging
    const header = container.querySelector('#subtiltee-header')
    let isDragging = false,
      offsetX,
      offsetY
    header.onmousedown = (e) => {
      isDragging = true
      offsetX = e.clientX - container.getBoundingClientRect().left
      offsetY = e.clientY - container.getBoundingClientRect().top
      container.style.transition = 'none'
    }
    document.onmousemove = (e) => {
      if (!isDragging) return
      container.style.left = `${e.clientX - offsetX}px`
      container.style.top = `${e.clientY - offsetY}px`
      container.style.transform = 'none'
      container.style.right = 'auto'
    }
    document.onmouseup = () => {
      if (isDragging) {
        isDragging = false
        container.style.transition = 'transform 0.2s'
      }
    }

    setInterval(() => {
      const status = container.querySelector('#status'),
        select = container.querySelector('#subtitle-select'),
        subs = getAvailableSubtitles()
      if (subs.length === 0) {
        status.textContent = getNetflixPlayer() ? 'Scanning...' : 'Waiting for player...'
        status.style.color = '#888'
        select.innerHTML = '<option disabled selected>No subtitles yet</option>'
      } else if (status.textContent !== `✓ ${subs.length} subtitles detected`) {
        status.textContent = `✓ ${subs.length} subtitles detected`
        status.style.color = '#4ade80'
        select.innerHTML = subs.map((s, i) => `<option value="${i}">${s.label}</option>`).join('')
      }
      updateTitleDisplay()
    }, 1000)
  }

  function init() {
    if (document.body && location.pathname.includes('/watch/')) createUI()
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init)
  else setTimeout(init, 500)
  let lastUrl = location.href
  new MutationObserver(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href
      if (location.pathname.includes('/watch/')) {
        if (document.getElementById('subtiltee-widget'))
          document.getElementById('subtiltee-widget').style.display = 'flex'
        else setTimeout(createUI, 500)
      } else if (document.getElementById('subtiltee-widget'))
        document.getElementById('subtiltee-widget').remove()
    }
  }).observe(document.documentElement, { childList: true, subtree: true })
})()
