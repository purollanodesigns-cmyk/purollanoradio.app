/* ==========================================================================
   PURO LLANO RADIO - MOTOR DE METADATA INTELIGENTE MULTI-MEDIO (ESTILO SHAZAM)
   Centraliza el stream y busca Título, Artista y Carátula HD con puntuación
   de similitud en:
   1. Worker Multi-Fuente (Deezer, iTunes, TheAudioDB, MusicBrainz)
   2. iTunes Search API directo (canción, variantes limpias, álbum del artista)
   3. Deezer API vía JSONP directo (sin bloqueo CORS)
   4. MusicBrainz + Cover Art Archive directo
   5. Wikipedia ES (foto del artista como respaldo final)
   6. Reconocimiento acústico estilo Shazam (AudD vía Worker)
   ========================================================================== */

(function (global) {
    'use strict';

    const CONFIG = {
        streamUrl: 'https://cloudstream2038.conectarhosting.com/listen/puro_llano_radio13260/radio.mp3',
        nowPlayingUrl: 'https://cloudstream2038.conectarhosting.com/api/nowplaying/puro_llano_radio13260',
        workerBaseUrl: 'https://purollanoradio-cron.purollanoradio.workers.dev',
        defaultArt: './PUROLLANORADIO-COM-ICONO.png',
        cachePrefix: 'plr_meta_v2_',
        cacheTtlMs: 24 * 60 * 60 * 1000 // 24 horas
    };

    const memoryCache = new Map();
    let lastRecognizeAttempt = 0;
    const RECOGNIZE_COOLDOWN_MS = 45000;

    /**
     * Limpia ruido común en nombres de archivos/streams MP3.
     */
    function cleanText(str) {
        if (!str || typeof str !== 'string') return '';
        return str
            .replace(/^\s*\d{1,3}\s*[-._)]\s*/i, '')
            .replace(/\[(official|oficial|video|audio|mp3|hd|hq|lyrics|letra|en vivo|live).*?\]/gi, '')
            .replace(/\((official|oficial|video|audio|mp3|hd|hq|lyrics|letra|en vivo|live).*?\)/gi, '')
            .replace(/\.(mp3|wav|flac|aac|ogg)$/i, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    /**
     * Normaliza texto para comparación (sin tildes, minúsculas, alfanumérico).
     */
    function normalizeForMatch(str) {
        if (!str || typeof str !== 'string') return '';
        return str
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    /**
     * Extrae el artista principal (antes de feat., ft., y, &, con, /).
     */
    function getPrimaryArtist(artist) {
        if (!artist) return '';
        return artist
            .split(/\s+(?:feat\.?|ft\.?|featuring|con|vs\.?|x)\s+|[,/&]/i)[0]
            .trim();
    }

    /**
     * Elimina paréntesis/corchetes restantes para búsquedas más flexibles.
     */
    function stripParentheticals(str) {
        if (!str) return '';
        return str
            .replace(/\([^)]*\)/g, '')
            .replace(/\[[^\]]*\]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    /**
     * Calcula qué tan bien coincide un candidato (title, artist) con la búsqueda.
     * Retorna un puntaje entre 0 y 1.
     */
    function scoreCandidate(targetTitle, targetArtist, candTitle, candArtist) {
        const tTitle = normalizeForMatch(stripParentheticals(targetTitle));
        const tArtist = normalizeForMatch(getPrimaryArtist(targetArtist));
        const cTitle = normalizeForMatch(stripParentheticals(candTitle));
        const cArtist = normalizeForMatch(candArtist);

        if (!tTitle || !cTitle) return 0;

        let titleScore = 0;
        if (tTitle === cTitle) {
            titleScore = 1;
        } else if (cTitle.includes(tTitle) || tTitle.includes(cTitle)) {
            titleScore = 0.85;
        } else {
            const tWords = tTitle.split(' ').filter(w => w.length > 1);
            const cWords = new Set(cTitle.split(' ').filter(w => w.length > 1));
            if (tWords.length > 0) {
                const hits = tWords.filter(w => cWords.has(w)).length;
                titleScore = hits / tWords.length;
            }
        }

        let artistScore = 0.5; // Neutral si no conocemos artista
        if (tArtist && tArtist !== 'artista desconocido' && tArtist !== 'puro llano radio') {
            if (!cArtist) {
                artistScore = 0;
            } else if (cArtist.includes(tArtist) || tArtist.includes(cArtist)) {
                artistScore = 1;
            } else {
                const aWords = tArtist.split(' ').filter(w => w.length > 1);
                const caWords = new Set(cArtist.split(' ').filter(w => w.length > 1));
                if (aWords.length > 0) {
                    const hits = aWords.filter(w => caWords.has(w)).length;
                    artistScore = hits / aWords.length;
                } else {
                    artistScore = 0;
                }
            }
        }

        // Exigir coincidencia mínima en título y artista para evitar carátulas erróneas
        if (titleScore < 0.45) return 0;
        if (tArtist && tArtist !== 'artista desconocido' && artistScore < 0.4) return 0;

        return titleScore * 0.6 + artistScore * 0.4;
    }

    /**
     * Normaliza mayúsculas/minúsculas tipo Título cuando el servidor envía todo en minúsculas.
     */
    function toTitleCaseIfNeeded(str) {
        if (!str) return '';
        const isAllLower = str === str.toLowerCase();
        const isAllUpper = str === str.toUpperCase() && str.length > 4;
        if (!isAllLower && !isAllUpper) return str;
        return str.replace(/\S+/g, (word) => {
            const lower = word.toLowerCase();
            if (['de', 'del', 'la', 'las', 'el', 'los', 'y', 'a', 'en', 'con', 'por', 'para', 'mi', 'tu', 'su'].includes(lower)) {
                return lower;
            }
            return lower.charAt(0).toUpperCase() + lower.slice(1);
        }).replace(/^./, c => c.toUpperCase());
    }

    /**
     * Separa artista y título desde un objeto song de AzuraCast o texto plano.
     */
    function parseSongInfo(song) {
        if (!song) {
            return { artist: 'Puro Llano Radio', title: 'En Vivo', isGeneric: true, isJingle: false };
        }

        let artist = cleanText(song.artist || '');
        let title = cleanText(song.title || '');
        const rawText = cleanText(song.text || '');

        if ((!artist || !title) && rawText.includes(' - ')) {
            const parts = rawText.split(' - ');
            artist = artist || cleanText(parts[0]);
            title = title || cleanText(parts.slice(1).join(' - '));
        }

        if (!title && rawText) {
            title = rawText;
        }

        const lowerTitle = (title || '').toLowerCase();
        const isJingle = !artist && /^(pis|jingle|promo|cuña|spot|ident)/i.test(lowerTitle);
        const isGeneric = !title || isJingle || lowerTitle === 'en vivo' || lowerTitle === 'puro llano radio';

        if (!artist) {
            artist = isJingle ? 'Puro Llano Radio' : 'Artista desconocido';
        }

        return {
            artist: toTitleCaseIfNeeded(artist),
            title: toTitleCaseIfNeeded(title || 'Música Llanera en Vivo'),
            album: cleanText(song.album || ''),
            isGeneric,
            isJingle
        };
    }

    function getCachedLookup(cacheKey) {
        if (memoryCache.has(cacheKey)) {
            const entry = memoryCache.get(cacheKey);
            if (Date.now() - entry.ts < CONFIG.cacheTtlMs) return entry.data;
            memoryCache.delete(cacheKey);
        }
        try {
            const raw = localStorage.getItem(CONFIG.cachePrefix + cacheKey);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (Date.now() - parsed.ts < CONFIG.cacheTtlMs) {
                    memoryCache.set(cacheKey, parsed);
                    return parsed.data;
                }
                localStorage.removeItem(CONFIG.cachePrefix + cacheKey);
            }
        } catch (_e) {
            // Ignorar errores de almacenamiento
        }
        return null;
    }

    function setCachedLookup(cacheKey, data) {
        const entry = { ts: Date.now(), data };
        memoryCache.set(cacheKey, entry);
        try {
            localStorage.setItem(CONFIG.cachePrefix + cacheKey, JSON.stringify(entry));
        } catch (_e) {
            // Ignorar si localStorage está lleno
        }
    }

    /**
     * Consulta iTunes Search API con múltiples variantes y puntuación de coincidencia.
     */
    async function searchItunesSmart(title, artist) {
        const cleanTitle = stripParentheticals(title);
        const primaryArtist = getPrimaryArtist(artist);
        const hasKnownArtist = primaryArtist && primaryArtist.toLowerCase() !== 'artista desconocido';

        const queries = [];
        if (hasKnownArtist) {
            queries.push({ term: `${primaryArtist} ${cleanTitle}`, entity: 'song', mode: 'track' });
            const asciiTerm = normalizeForMatch(`${primaryArtist} ${cleanTitle}`);
            if (asciiTerm !== normalizeForMatch(`${primaryArtist} ${cleanTitle}`).toLowerCase() || asciiTerm) {
                if (asciiTerm !== `${primaryArtist} ${cleanTitle}`.toLowerCase()) {
                    queries.push({ term: asciiTerm, entity: 'song', mode: 'track' });
                }
            }
            queries.push({ term: `${primaryArtist} ${cleanTitle}`, entity: 'album', mode: 'track' });
        } else {
            queries.push({ term: cleanTitle, entity: 'song', mode: 'track' });
        }

        // Intentar búsquedas de canción/álbum exacto
        for (const q of queries) {
            try {
                const url = `https://itunes.apple.com/search?term=${encodeURIComponent(q.term)}&media=music&entity=${q.entity}&limit=6`;
                const res = await fetch(url, { signal: AbortSignal.timeout(4500) });
                if (!res.ok) continue;
                const data = await res.json();
                if (!data.results || data.results.length === 0) continue;

                let best = null;
                let bestScore = 0;
                for (const item of data.results) {
                    if (!item.artworkUrl100) continue;
                    const candTitle = item.trackName || item.collectionName || '';
                    const candArtist = item.artistName || '';
                    const score = scoreCandidate(cleanTitle, primaryArtist, candTitle, candArtist);
                    if (score > bestScore) {
                        bestScore = score;
                        best = item;
                    }
                }

                if (best && bestScore >= 0.5) {
                    return {
                        source: 'itunes',
                        score: bestScore,
                        title: best.trackName || title,
                        artist: best.artistName || artist,
                        album: best.collectionName || '',
                        artwork: best.artworkUrl100.replace('100x100bb', '600x600bb')
                    };
                }
            } catch (_e) {
                // Continuar con siguiente variante
            }
        }

        return null;
    }

    /**
     * Consulta Deezer directamente desde el navegador vía JSONP (sin CORS).
     */
    function searchDeezerJsonp(title, artist) {
        return new Promise((resolve) => {
            const cleanTitle = stripParentheticals(title);
            const primaryArtist = getPrimaryArtist(artist);
            const hasKnownArtist = primaryArtist && primaryArtist.toLowerCase() !== 'artista desconocido';
            const query = hasKnownArtist ? `${primaryArtist} ${cleanTitle}` : cleanTitle;

            const callbackName = 'plrDeezerCb_' + Date.now() + '_' + Math.floor(Math.random() * 10000);
            const script = document.createElement('script');
            let settled = false;

            const cleanup = () => {
                if (script.parentNode) script.parentNode.removeChild(script);
                try { delete global[callbackName]; } catch (_e) { global[callbackName] = undefined; }
            };

            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    cleanup();
                    resolve(null);
                }
            }, 4500);

            global[callbackName] = (data) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                cleanup();

                if (!data || !Array.isArray(data.data) || data.data.length === 0) {
                    resolve(null);
                    return;
                }

                let best = null;
                let bestScore = 0;
                for (const track of data.data) {
                    const art = track.album?.cover_xl || track.album?.cover_big || track.album?.cover_medium;
                    if (!art) continue;
                    const score = scoreCandidate(cleanTitle, primaryArtist, track.title || '', track.artist?.name || '');
                    if (score > bestScore) {
                        bestScore = score;
                        best = { track, art };
                    }
                }

                if (best && bestScore >= 0.5) {
                    resolve({
                        source: 'deezer-jsonp',
                        score: bestScore,
                        title: best.track.title || title,
                        artist: best.track.artist?.name || artist,
                        album: best.track.album?.title || '',
                        artwork: best.art
                    });
                } else {
                    resolve(null);
                }
            };

            script.onerror = () => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    cleanup();
                    resolve(null);
                }
            };

            script.src = `https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=6&output=jsonp&callback=${callbackName}`;
            document.head.appendChild(script);
        });
    }

    /**
     * Respaldo de imagen del artista (iTunes álbum del artista -> Wikipedia ES).
     */
    async function searchArtistArtworkFallback(artist) {
        const primaryArtist = getPrimaryArtist(artist);
        if (!primaryArtist || primaryArtist.toLowerCase() === 'artista desconocido' || primaryArtist.toLowerCase() === 'puro llano radio') {
            return null;
        }

        const normTarget = normalizeForMatch(primaryArtist);

        // 1. Álbum o canción del artista en iTunes
        try {
            const url = `https://itunes.apple.com/search?term=${encodeURIComponent(primaryArtist)}&media=music&entity=album&limit=5`;
            const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
            if (res.ok) {
                const data = await res.json();
                const match = (data.results || []).find(item => {
                    const ca = normalizeForMatch(item.artistName || '');
                    return item.artworkUrl100 && (ca.includes(normTarget) || normTarget.includes(ca));
                });
                if (match) {
                    return {
                        source: 'itunes-artist',
                        artwork: match.artworkUrl100.replace('100x100bb', '600x600bb')
                    };
                }
            }
        } catch (_e) {}

        // 2. Foto oficial del artista en Wikipedia ES (CORS nativo)
        try {
            const wikiTitle = encodeURIComponent(primaryArtist.replace(/\s+/g, '_'));
            const res = await fetch(`https://es.wikipedia.org/api/rest_v1/page/summary/${wikiTitle}`, {
                signal: AbortSignal.timeout(3500)
            });
            if (res.ok) {
                const data = await res.json();
                const img = data.originalimage?.source || data.thumbnail?.source;
                if (img) {
                    return { source: 'wikipedia', artwork: img };
                }
            }
        } catch (_e) {}

        return null;
    }

    /**
     * Consulta el endpoint multi-fuente del Worker (Deezer + iTunes + MusicBrainz + TheAudioDB).
     */
    async function searchWorkerAllSources(title, artist) {
        try {
            const url = `${CONFIG.workerBaseUrl}/metadata-lookup?title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}`;
            const res = await fetch(url, { signal: AbortSignal.timeout(5500) });
            if (!res.ok) return null;
            const data = await res.json();
            if (!data || !data.ok || !data.artwork) return null;
            return data;
        } catch (_e) {
            return null;
        }
    }

    /**
     * Reconocimiento acústico estilo Shazam vía Worker (AudD).
     */
    async function recognizeLiveStream() {
        const now = Date.now();
        if (now - lastRecognizeAttempt < RECOGNIZE_COOLDOWN_MS) return null;
        lastRecognizeAttempt = now;

        try {
            const url = `${CONFIG.workerBaseUrl}/recognize-audio`;
            const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
            if (!res.ok) return null;
            const data = await res.json();
            if (data && data.ok && data.title) {
                return data;
            }
            return null;
        } catch (_e) {
            return null;
        }
    }

    /**
     * Enriquecimiento completo multi-medio para una canción.
     */
    async function resolveMetadata(song) {
        const parsed = parseSongInfo(song);
        let { title, artist, album, isGeneric, isJingle } = parsed;

        if (isGeneric && !isJingle) {
            const shazamMatch = await recognizeLiveStream();
            if (shazamMatch) {
                title = shazamMatch.title || title;
                artist = shazamMatch.artist || artist;
                album = shazamMatch.album || album;
                if (shazamMatch.artwork) {
                    return {
                        title,
                        artist,
                        album,
                        artwork: shazamMatch.artwork,
                        source: shazamMatch.source || 'shazam-audio'
                    };
                }
            } else {
                return { title, artist, album, artwork: null, source: 'stream' };
            }
        }

        if (isJingle) {
            return { title, artist, album, artwork: null, source: 'jingle' };
        }

        const cacheKey = `${normalizeForMatch(artist)}__${normalizeForMatch(title)}`.replace(/\s+/g, '_');
        const cached = getCachedLookup(cacheKey);
        if (cached) {
            return cached;
        }

        // Consultar en paralelo: Worker multi-fuente, iTunes inteligente y Deezer JSONP directo
        const [workerResult, itunesResult, deezerResult] = await Promise.all([
            searchWorkerAllSources(title, artist),
            searchItunesSmart(title, artist),
            searchDeezerJsonp(title, artist)
        ]);

        let bestMatch = null;
        // Elegir el resultado con mayor calidad/confianza
        if (deezerResult && deezerResult.artwork) {
            bestMatch = deezerResult;
        }
        if (workerResult && workerResult.artwork && (!bestMatch || workerResult.source === 'deezer')) {
            bestMatch = workerResult;
        }
        if (itunesResult && itunesResult.artwork && (!bestMatch || (itunesResult.score || 0) >= (bestMatch.score || 0.7))) {
            bestMatch = itunesResult;
        }

        // Si ninguna fuente encontró el tema exacto, buscar carátula del artista
        if (!bestMatch || !bestMatch.artwork) {
            const artistFallback = await searchArtistArtworkFallback(artist);
            if (artistFallback && artistFallback.artwork) {
                bestMatch = {
                    title,
                    artist,
                    album,
                    artwork: artistFallback.artwork,
                    source: artistFallback.source
                };
            }
        }

        const resolved = {
            title: (bestMatch && bestMatch.title) ? bestMatch.title : title,
            artist: (bestMatch && bestMatch.artist && artist === 'Artista desconocido') ? bestMatch.artist : artist,
            album: (bestMatch && bestMatch.album) ? bestMatch.album : album,
            artwork: (bestMatch && bestMatch.artwork) ? bestMatch.artwork : null,
            source: (bestMatch && bestMatch.source) ? bestMatch.source : 'stream'
        };

        if (resolved.artwork) {
            setCachedLookup(cacheKey, resolved);
        }

        return resolved;
    }

    /**
     * Obtiene el estado completo NowPlaying desde AzuraCast.
     */
    async function fetchNowPlaying() {
        const res = await fetch(`${CONFIG.nowPlayingUrl}?_t=${Date.now()}`, {
            cache: 'no-store',
            headers: { 'Accept': 'application/json' },
            signal: AbortSignal.timeout(6000)
        });

        if (!res.ok) {
            throw new Error(`NowPlaying API error: ${res.status}`);
        }

        const data = await res.json();
        const np = data.now_playing || {};
        const song = np.song || {};
        const enriched = await resolveMetadata(song);

        const listenersObj = data.listeners || {};
        const listenersCount = listenersObj.unique ?? listenersObj.total ?? listenersObj.current ?? 0;

        return {
            title: enriched.title,
            artist: enriched.artist,
            album: enriched.album || 'Puro Llano Radio',
            artwork: enriched.artwork || CONFIG.defaultArt,
            hasCustomArtwork: Boolean(enriched.artwork),
            source: enriched.source,
            listeners: {
                total: listenersObj.total ?? listenersCount,
                unique: listenersObj.unique ?? listenersCount,
                current: listenersObj.current ?? listenersCount
            },
            duration: np.duration || 0,
            elapsed: np.elapsed || 0,
            remaining: np.remaining || 0,
            isLive: Boolean(data.live && data.live.is_live),
            streamerName: (data.live && data.live.streamer_name) || '',
            playingNext: data.playing_next ? parseSongInfo(data.playing_next.song) : null,
            songHistory: Array.isArray(data.song_history) ? data.song_history : [],
            raw: data
        };
    }

    global.PuroLlanoMetadata = {
        CONFIG,
        fetchNowPlaying,
        resolveMetadata,
        parseSongInfo,
        cleanText
    };
})(window);
