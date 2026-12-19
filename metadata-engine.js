/* ==========================================================================
   PURO LLANO RADIO - MOTOR DE METADATA MULTI-MEDIO (ESTILO SHAZAM)
   Centraliza el nuevo stream y busca Título, Artista y Carátula HD
   en AzuraCast, iTunes, Deezer, MusicBrainz/CoverArtArchive, TheAudioDB
   y reconocimiento acústico (AudD) vía Cloudflare Worker.
   ========================================================================== */

(function (global) {
    'use strict';

    const CONFIG = {
        streamUrl: 'https://cloudstream2038.conectarhosting.com/listen/puro_llano_radio13260/radio.mp3',
        nowPlayingUrl: 'https://cloudstream2038.conectarhosting.com/api/nowplaying/puro_llano_radio13260',
        workerBaseUrl: 'https://purollanoradio-cron.purollanoradio.workers.dev',
        defaultArt: './PUROLLANORADIO-COM-ICONO.png',
        cachePrefix: 'plr_meta_v1_',
        cacheTtlMs: 24 * 60 * 60 * 1000 // 24 horas
    };

    const memoryCache = new Map();
    let lastRecognizeAttempt = 0;
    const RECOGNIZE_COOLDOWN_MS = 45000; // Evitar llamadas excesivas a reconocimiento acústico

    /**
     * Limpia ruido común en nombres de archivos/streams MP3.
     */
    function cleanText(str) {
        if (!str || typeof str !== 'string') return '';
        return str
            .replace(/^\s*\d{1,3}\s*[-._)]\s*/i, '') // Prefijos tipo "01 - "
            .replace(/\[(official|oficial|video|audio|mp3|hd|hq|lyrics|letra).*?\]/gi, '')
            .replace(/\((official|oficial|video|audio|mp3|hd|hq|lyrics|letra).*?\)/gi, '')
            .replace(/\.(mp3|wav|flac|aac|ogg)$/i, '')
            .replace(/\s+/g, ' ')
            .trim();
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
            return { artist: 'Puro Llano Radio', title: 'En Vivo', isGeneric: true };
        }

        let artist = cleanText(song.artist || '');
        let title = cleanText(song.title || '');
        const rawText = cleanText(song.text || '');

        if ((!artist || !title) && rawText.includes(' - ')) {
            const parts = rawText.split(' - ');
            artist = cleanText(parts[0]);
            title = cleanText(parts.slice(1).join(' - '));
        }

        if (!title && rawText) {
            title = rawText;
        }

        const lowerTitle = (title || '').toLowerCase();
        const lowerArtist = (artist || '').toLowerCase();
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

    function isValidAzuraArt(artUrl) {
        if (!artUrl || typeof artUrl !== 'string') return false;
        if (artUrl.includes('generic_song') || artUrl.includes('default')) return false;
        return artUrl.startsWith('https://') || artUrl.startsWith('http://');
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
     * Consulta directa a iTunes Search API (soporta CORS nativo).
     */
    async function searchItunes(title, artist) {
        try {
            const term = artist && artist !== 'Artista desconocido'
                ? `${artist} ${title}`
                : title;
            const url = `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&media=music&limit=3`;
            const res = await fetch(url, { signal: AbortSignal.timeout(4500) });
            if (!res.ok) return null;
            const data = await res.json();
            if (!data.results || data.results.length === 0) return null;

            const track = data.results[0];
            return {
                source: 'itunes',
                title: track.trackName || title,
                artist: track.artistName || artist,
                album: track.collectionName || '',
                artwork: track.artworkUrl100 ? track.artworkUrl100.replace('100x100bb', '600x600bb') : null,
                externalUrl: track.trackViewUrl || null
            };
        } catch (_e) {
            return null;
        }
    }

    /**
     * Consulta el endpoint multi-fuente del Worker (iTunes + Deezer + MusicBrainz + TheAudioDB).
     */
    async function searchWorkerAllSources(title, artist) {
        try {
            const url = `${CONFIG.workerBaseUrl}/metadata-lookup?title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}`;
            const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
            if (!res.ok) return null;
            const data = await res.json();
            if (!data || !data.ok) return null;
            return data;
        } catch (_e) {
            return null;
        }
    }

    /**
     * Reconocimiento acústico estilo Shazam vía Worker (AudD).
     * Solo se ejecuta si el stream no trae metadata válida y respeta cooldown.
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
    async function resolveMetadata(song, fallbackArt = null) {
        const parsed = parseSongInfo(song);
        let { title, artist, album, isGeneric, isJingle } = parsed;

        // Si es jingle o genérico y NO es jingle explícito, intentar reconocimiento acústico (estilo Shazam)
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
                return {
                    title,
                    artist,
                    album,
                    artwork: isValidAzuraArt(fallbackArt) ? fallbackArt : null,
                    source: 'stream'
                };
            }
        }

        const cacheKey = `${artist}__${title}`.toLowerCase().replace(/[^a-z0-9_]/g, '');
        const cached = getCachedLookup(cacheKey);
        if (cached) {
            return {
                ...cached,
                artwork: cached.artwork || (isValidAzuraArt(fallbackArt) ? fallbackArt : null)
            };
        }

        // Consultar en paralelo Worker multi-medio e iTunes directo
        const [workerResult, itunesResult] = await Promise.all([
            searchWorkerAllSources(title, artist),
            searchItunes(title, artist)
        ]);

        let finalArtwork = null;
        let finalSource = 'stream';
        let finalTitle = title;
        let finalArtist = artist;
        let finalAlbum = album;

        // Prioridad: Worker multi-fuente (Deezer 1000px / iTunes / MusicBrainz / AudioDB) -> iTunes directo -> AzuraCast Art
        if (workerResult && workerResult.artwork) {
            finalArtwork = workerResult.artwork;
            finalSource = workerResult.source || 'multi-source';
            if (workerResult.title) finalTitle = workerResult.title;
            if (workerResult.artist && artist === 'Artista desconocido') finalArtist = workerResult.artist;
            if (workerResult.album) finalAlbum = workerResult.album;
        } else if (itunesResult && itunesResult.artwork) {
            finalArtwork = itunesResult.artwork;
            finalSource = 'itunes';
            if (itunesResult.album) finalAlbum = itunesResult.album;
        } else if (isValidAzuraArt(fallbackArt)) {
            finalArtwork = fallbackArt;
            finalSource = 'azuracast';
        }

        const resolved = {
            title: finalTitle,
            artist: finalArtist,
            album: finalAlbum,
            artwork: finalArtwork,
            source: finalSource
        };

        if (finalArtwork) {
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
        const enriched = await resolveMetadata(song, song.art);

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
