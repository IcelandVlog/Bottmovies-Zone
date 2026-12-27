const OMDB_API_KEY = "d246cca2"; 
const TMDB_API_KEY = "ffa63099e82a2b25d082dcd0c040c8fb"; 
const TMDB_BASE_URL = "https://api.themoviedb.org/3";
const YOUTUBE_API_KEY = "AIzaSyDXk5U--zWxq8lPFQNZHF1Jvlwt0U4c9sg";

const tmdbDetailsCache = new Map();
const omdbDetailsCache = new Map();
const youtubeTrailerCache = new Map();
let lastYoutubeTrailerError = null;

// --- Persistent (localStorage) trailer cache -------------------------------
// YouTube Data API free quota is small (100 search calls/day by default) and
// every uncached call costs quota, so resolved trailer keys - including
// "not found" results - are kept in localStorage across page loads/sessions.
// This is the main fix for the "Quota exceeded ... search_list" 429 error.
// v1 -> v2: title-matching logic strict kora hoyeche (age onek khetre vul
// trailer cache hoye giyechilo - naame mil na thakleo cache hoye jeto), tai
// version bariye purono (somvoto vul) cache-gula automatically invalidate
// kora hocche - shobar browser-e notun kore fresh/thik trailer khoja hobe.
const YT_TRAILER_STORAGE_KEY = 'bmz_yt_trailer_cache_v2';
// Jei YouTube video-r thumbnail 404 (video delete/private) tar ID ekhane jomano thake - search ar TMDB result-e eta skip hoy
const DEAD_YT_KEY_STORAGE = 'bmz_dead_yt_keys';
function getDeadYoutubeKeys() {
    try { return new Set(JSON.parse(localStorage.getItem(DEAD_YT_KEY_STORAGE) || '[]')); } catch (e) { return new Set(); }
}
function markDeadYoutubeKey(id) {
    if (!id) return;
    try {
        const s = getDeadYoutubeKeys();
        s.add(id);
        localStorage.setItem(DEAD_YT_KEY_STORAGE, JSON.stringify([...s].slice(-500)));
    } catch (e) { /* storage disabled - ignore */ }
}
const YT_TRAILER_FOUND_TTL_MS = 30 * 24 * 60 * 60 * 1000;   // 30 days for a found trailer
const YT_TRAILER_MISS_TTL_MS = 24 * 60 * 60 * 1000;         // 1 day for "nothing found"

function loadYoutubeTrailerStore() {
    try {
        const raw = localStorage.getItem(YT_TRAILER_STORAGE_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
}
function saveYoutubeTrailerStore(store) {
    try { localStorage.setItem(YT_TRAILER_STORAGE_KEY, JSON.stringify(store)); } catch (e) { /* storage full/disabled - ignore */ }
}
function getPersistedTrailerKey(cacheKey) {
    const store = loadYoutubeTrailerStore();
    const entry = store[cacheKey];
    if (!entry) return undefined; // no entry at all
    const ttl = entry.videoId ? YT_TRAILER_FOUND_TTL_MS : YT_TRAILER_MISS_TTL_MS;
    if (Date.now() - entry.ts > ttl) return undefined; // expired
    return entry.videoId; // may be null (cached "not found")
}
function setPersistedTrailerKey(cacheKey, videoId) {
    const store = loadYoutubeTrailerStore();
    store[cacheKey] = { videoId: videoId || null, ts: Date.now() };
    saveYoutubeTrailerStore(store);
}

// TMDB nijer "videos" data-tei prai shob jonopriyo movie/show-r official
// trailer thake - eta ekdom free, kono YouTube quota lage na. Tai eta-i
// shobar age check kora hoy; shudhu eta na thakle YouTube Search API-e
// jawa hoy (seta quota-costly, tai last resort).
function pickTmdbTrailerKey(detailData) {
    const results = detailData && detailData.videos && Array.isArray(detailData.videos.results)
        ? detailData.videos.results
        : [];
    return pickBestTrailerFromResults(results);
}

function pickBestTrailerFromResults(results, anyFallback = false) {
    // English (ba language-tag nei) trailer age, onno language (jemon Hindi) pore
    const langRank = v => (!v.iso_639_1 || v.iso_639_1 === 'en') ? 0 : 1;
    const onYoutube = (results || []).filter(v => v && v.site === 'YouTube' && v.key)
        .sort((a, b) => langRank(a) - langRank(b));
    if (!onYoutube.length) return null;

    const byType = (type) =>
        onYoutube.find(v => v.type === type && v.official) ||
        onYoutube.find(v => v.type === type);

    // Shudhu "Trailer" othoba "Teaser" type-i neya hobe - Clip/Featurette/
    // Behind the Scenes/Bloopers ইত্যাদি onno kono video type fallback
    // hishebe o neya hobe na. Kono Trailer/Teaser na thakle null return
    // hobe (caller tokhon YouTube Search-e giye khujbe).
    let pick = byType('Trailer') || byType('Teaser');
    // anyFallback: Trailer/Teaser na thakle TMDB Videos section-er je video-ta paowa jay (Clip/Featurette ইত্যাদি)
    if (!pick && anyFallback) pick = onYoutube[0];
    return pick ? pick.key : null;
}

// Series-er khetre show-er "overall" trailer na dekhiye shobcheye latest/notun
// season-er trailer dekhano hoy - ar notun season TMDB-e add hole (number_of_seasons
// baarle) automatic-i shei notun season-er trailer dekhabe, karon cache key-tei
// season number dhora thake (nichey dekho).
const seasonTrailerCache = new Map();
// Default English video-te trailer na paoya gele TMDB-r onno language-er (jemon Hindi)
// season video list theke trailer khoja hoy. Ekta-i language-e ekta request kore, sob
// parallel-e chole, preference order-e prothom trailer-ta neya hoy.
const TMDB_TRAILER_LANGUAGES = ['hi-IN', 'bn-IN', 'ta-IN', 'te-IN', 'ml-IN', 'kn-IN', 'mr-IN', 'pa-IN', 'ur-PK', 'ja-JP', 'ko-KR', 'zh-CN', 'fr-FR', 'es-ES', 'de-DE', 'it-IT', 'pt-BR', 'ru-RU'];
async function getSeasonTrailerByLanguageFallback(tvId, seasonNumber) {
    const tryLang = async (lang) => {
        try {
            const code = lang.split('-')[0];
            const res = await fetchWithTimeout(`${TMDB_BASE_URL}/tv/${tvId}/season/${seasonNumber}/videos?api_key=${TMDB_API_KEY}&language=${lang}&include_video_language=${code},null`, {}, 6000);
            if (!res.ok) return null;
            const data = await res.json();
            return pickBestTrailerFromResults(data.results);
        } catch (e) {
            return null;
        }
    };
    // Ekshathe onek request ekta-ar por ekta TMDB rate-limit-e pore (season-1 fail hoy), tai choto batch-e
    for (let i = 0; i < TMDB_TRAILER_LANGUAGES.length; i += 4) {
        const batch = TMDB_TRAILER_LANGUAGES.slice(i, i + 4);
        const keys = await Promise.all(batch.map(tryLang));
        const found = keys.find(k => k);
        if (found) return found;
    }
    return null;
}
// TMDB videos endpoint default-e shudhu en-US language-tag-er video dey. Onek season-er
// trailer language-tag chara (null) ba onno language-e thake, tai ei filter diye
// en + null dui-i ana hoy - na hole season 2/3/4-er trailer "Coming Soon" dekhay.
const TMDB_VIDEO_LANG_PARAM = 'include_video_language=en,hi,bn,ta,te,ml,kn,mr,pa,ur,ja,ko,zh,fr,es,de,it,pt,ru,null';
async function getLatestSeasonTrailerKey(tvId, seasonNumber) {
    if (!TMDB_API_KEY || tvId == null || seasonNumber == null) return null;
    const cacheKey = `tv:${tvId}:s${seasonNumber}`;
    if (seasonTrailerCache.has(cacheKey)) return seasonTrailerCache.get(cacheKey);

    const promise = (async () => {
        try {
            let res = await fetchWithTimeout(`${TMDB_BASE_URL}/tv/${tvId}/season/${seasonNumber}/videos?api_key=${TMDB_API_KEY}&${TMDB_VIDEO_LANG_PARAM}`, {}, 6000);
            if (res.status === 429) {
                await new Promise(r => setTimeout(r, 1200));
                res = await fetchWithTimeout(`${TMDB_BASE_URL}/tv/${tvId}/season/${seasonNumber}/videos?api_key=${TMDB_API_KEY}&${TMDB_VIDEO_LANG_PARAM}`, {}, 6000);
            }
            if (res.ok) {
                const data = await res.json();
                const key = pickBestTrailerFromResults(data.results);
                if (key) return key;
            }
        } catch (e) {
            console.error('TMDB season videos error:', e);
        }
        // English-e na paoya gele onno language-e TMDB theke khoja
        return getSeasonTrailerByLanguageFallback(tvId, seasonNumber);
    })();

    seasonTrailerCache.set(cacheKey, promise);
    const result = await promise;
    // "Not found" result cache kora hobe na - trailer pore release hole porer bar khulle abar check hobe
    if (!result) seasonTrailerCache.delete(cacheKey);
    return result;
}

// Season-specific video na paoya gele (khub common - TMDB-e beshirbhag
// season-er jonno আলাদা video thake na, shudhu show/overall-level-e thake)
// eta fallback hishebe show-level (/tv/{id}/videos) trailer khoje - initial
// modal-load-er "pickTmdbTrailerKey(detailData)" step-er shathe consistent,
// jate season switch korar shomoy-o ekই fallback chain mena hoy.
const showTrailerCache = new Map();
async function getShowLevelTrailerKey(tvId, anyFallback = false) {
    if (!TMDB_API_KEY || tvId == null) return null;
    const cacheKey = `tv:${tvId}:show${anyFallback ? ':any' : ''}`;
    if (showTrailerCache.has(cacheKey)) return showTrailerCache.get(cacheKey);

    const promise = (async () => {
        try {
            const res = await fetchWithTimeout(`${TMDB_BASE_URL}/tv/${tvId}/videos?api_key=${TMDB_API_KEY}&${TMDB_VIDEO_LANG_PARAM}`, {}, 6000);
            if (!res.ok) return null;
            const data = await res.json();
            return pickBestTrailerFromResults(data.results, anyFallback);
        } catch (e) {
            console.error('TMDB show-level videos error:', e);
            return null;
        }
    })();

    showTrailerCache.set(cacheKey, promise);
    const result = await promise;
    if (!result) showTrailerCache.delete(cacheKey);
    return result;
}

// Shudhu shei season-gulo return kore jar episode ase ebong release hoyeche.
// TMDB-e notun season announce hole placeholder (episode_count = 0 / future air_date)
// add hoye jay - segulo dropdown-e dekhano hobe na. Kono season-i na mile
// (data incomplete) shob real season-i fallback hishebe return hoy.
function getReleasedSeasons(detailData) {
    if (!detailData || !Array.isArray(detailData.seasons)) return [];
    const real = detailData.seasons.filter(s => s && typeof s.season_number === 'number' && s.season_number > 0);
    const today = new Date().toISOString().slice(0, 10);
    const released = real.filter(s => (s.episode_count || 0) > 0 && (!s.air_date || s.air_date <= today));
    return released.length ? released : real;
}

function getReleasedSeasonCount(detailData) {
    const list = getReleasedSeasons(detailData);
    if (!list.length) return null;
    return list.reduce((max, s) => (s.season_number > max ? s.season_number : max), 0);
}

function getLatestRealSeasonNumber(detailData) {
    if (!detailData || !Array.isArray(detailData.seasons) || !detailData.seasons.length) return null;
    // season_number 0 shadharonoto "Specials" - shei-ta baad diye asol shobcheye
    // notun season-take dhora hoy.
    const real = getReleasedSeasons(detailData);
    const pool = real.length ? real : detailData.seasons;
    return pool.reduce((max, s) => (s.season_number > max ? s.season_number : max), pool[0].season_number);
}

// Trailer na paoya gele (kono season-er trailer TMDB/YouTube kothao na thakle)
// age plain "No trailer found..." text dekhano hoto - ekhon eta-r bodole
// clock-icon soho ekta "Coming Soon" designed empty-state dekhano hoy, jate
// khali text-er bodole visually clear thake je trailer-ta pore add hobe.
// Season-er YouTube search query: Season 1 hole "Title official trailer", onno season hole "Title Season N official trailer"
function buildSeasonTrailerSearchQuery(title, seasonNo) {
    const t = stripYearSuffix(title || '') || '';
    if (!t) return '';
    return Number(seasonNo) === 1 ? `${t} official trailer` : `${t} Season ${seasonNo} official trailer`;
}

// searchQuery thakle "Coming Soon" panel-er bodole shudhu "Watch Trailer" button dekhay (click korle YouTube search khole)
function buildTrailerSearchButtonHTML(subText, searchQuery) {
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(searchQuery)}`;
    return `
    <div class="trailer-empty-msg trailer-search-msg">
        <div class="trailer-empty-sub">${escapeAttr(subText || 'Trailer not added yet')}</div>
        <a class="trailer-search-btn" href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">
            <span class="trailer-search-icon">&#9654;</span> Watch Trailer
        </a>
    </div>`;
}

function buildTrailerComingSoonHTML(subText, searchQuery = '') {
    if (searchQuery) return buildTrailerSearchButtonHTML(subText, searchQuery);
    return `
    <div class="trailer-empty-msg">
        <div class="trailer-empty-icon">
            <svg viewBox="0 0 24 24" width="24" height="24" fill="none" xmlns="http://www.w3.org/2000/svg">
                <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7"/>
                <path d="M12 7.3V12l3.1 2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
        </div>
        <div class="trailer-empty-title">Coming Soon</div>
        <div class="trailer-empty-sub">${escapeAttr(subText || 'Trailer will be added soon')}</div>
    </div>`;
}

// Admin panel theke series-er kono ekta specific season-er jonno manually
// trailer link/thumbnail deya thakle (movie.seasonTrailers), seta returns kore.
// Na thakle null - tokhon caller auto (TMDB/YouTube) trailer khujbe.
// Ekta season-er trailer ache kina: admin manual (link/thumb) age, na hole TMDB season video.
async function resolveSeasonTrailerInfo(movie, tvId, seasonNumber, isLatest = false) {
    const manual = getManualSeasonTrailer(movie, seasonNumber);
    if (manual && (manual.key || manual.thumb)) return { key: manual.key, thumb: manual.thumb };
    const key = await getSeasonTrailerKeyWithYoutube(movie, tvId, seasonNumber, isLatest);
    return key ? { key, thumb: null } : null;
}

// Prothome TMDB season video, na paile YouTube-e oi season-er-i trailer khoja (season filter shoho)
async function getSeasonTrailerKeyWithYoutube(movie, tvId, seasonNumber, isLatest = false) {
    const key = await getLatestSeasonTrailerKey(tvId, seasonNumber);
    if (key && !getDeadYoutubeKeys().has(key)) return key;
    // Latest season-er jonno: TMDB show-level Trailer/Teaser, na thakle Videos section-er je video
    if (isLatest) {
        const showKey = await getShowLevelTrailerKey(tvId, true);
        if (showKey && !getDeadYoutubeKeys().has(showKey)) return showKey;
    }
    const title = (movie && movie.title) || '';
    if (!title) return null;
    return searchYoutubeTrailer(title, null, seasonNumber);
}

function getManualSeasonTrailer(movie, seasonNumber) {
    if (!movie || seasonNumber == null || !Array.isArray(movie.seasonTrailers) || !movie.seasonTrailers.length) return null;
    const entry = movie.seasonTrailers.find(st => st && Number(st.season) === Number(seasonNumber));
    if (!entry) return null;
    // Admin shudhu Thumbnail dile-o (YouTube link na diyeও) eta kaje lage -
    // tokhon "key" null thake (mane video-r jonno auto/TMDB trailer-i use
    // hobe), kintu "thumb"-ta admin-er deya custom-ta-i priority pabe. Dutoi
    // (link ar thumb) khali/invalid hole shudhu-i null return kore, jate
    // caller purapuri auto-e chole jete pare.
    const ytId = entry.link ? extractYoutubeVideoId(entry.link) : null;
    if (!ytId && !entry.thumb) return null;
    return { key: ytId, thumb: entry.thumb || (ytId ? `https://img.youtube.com/vi/${ytId}/maxresdefault.jpg` : null) };
}

// Admin manually koyta season-er trailer add koreche tar modhye shobcheye
// boro season number-ta ber kore dey (jemon: Money Heist-e 5 number season
// porjonto trailer add kora thakle 5 return korbe). Eta diye season
// pill/dropdown-er count TMDB-er upor 100% depend na kore admin nijer deya
// data-o respect kore - TMDB-e kono karone kom season dekhale (data mismatch,
// wrong match, ইত্যাদি) o admin-er manually add kora shob season trailer
// jeno miss na hoy.
function getMaxManualSeasonNumber(movie) {
    if (!movie || !Array.isArray(movie.seasonTrailers) || !movie.seasonTrailers.length) return 0;
    let max = 0;
    movie.seasonTrailers.forEach(st => {
        const num = Number(st && st.season);
        if (Number.isFinite(num) && num > max) max = num;
    });
    return max;
}

// TMDB call fail/slow/timeout hoile (ba TMDB-er latest season number movie.seasonTrailers-e
// deya kono season-er shathe match na khele) admin-er manually deya season trailer jeno
// tobuo miss na hoy - shei jonno ei universal fallback: age "preferredSeason" (TMDB theke
// paoa) try kora hoy, na thakle/match na khele movie.seasonTrailers-er modhye shobcheye
// boro (latest) season number-er entry-take use kora hoy.
function resolveManualSeasonTrailerFallback(movie, isTV, preferredSeason) {
    if (!isTV || !movie || !Array.isArray(movie.seasonTrailers) || !movie.seasonTrailers.length) return null;
    if (preferredSeason != null) {
        const direct = getManualSeasonTrailer(movie, preferredSeason);
        if (direct) return { key: direct.key, thumb: direct.thumb, season: preferredSeason };
        // Ei season-er nijer manual link na thakle onno season-er manual link dekhano hobe na -
        // oi season-er trailer auto (TMDB) load hobe
        return null;
    }
    let bestSeason = null;
    movie.seasonTrailers.forEach(st => {
        const num = Number(st && st.season);
        if (Number.isFinite(num) && (bestSeason == null || num > bestSeason)) bestSeason = num;
    });
    if (bestSeason == null) return null;
    const fallback = getManualSeasonTrailer(movie, bestSeason);
    return fallback ? { key: fallback.key, thumb: fallback.thumb, season: bestSeason } : null;
}

// ---- Watch button-er jonno-o series-er per-season manual link (nicher tin-ta
// function) - Trailer tab-er upore-r tin-ta function-er ekdom ekই pattern,
// shudhu YouTube video-ID ber kora lage na (Watch link jekono embed URL hote
// pare), tai shorashori raw link-i return kora hoy. ----

// Admin panel theke series-er kono ekta specific season-er jonno manually
// Watch link deya thakle (movie.watchSeasonLinks), seta return kore. Na thakle
// null - tokhon caller legacy flat "watchLink" field ba auto TMDB embed
// byabohar korbe.
function getManualSeasonWatchLink(movie, seasonNumber, episodeNumber) {
    if (!movie || seasonNumber == null || !Array.isArray(movie.watchSeasonLinks) || !movie.watchSeasonLinks.length) return null;
    if (episodeNumber != null) {
        const exact = movie.watchSeasonLinks.find(sw => sw && Number(sw.season) === Number(seasonNumber) && sw.episode != null && Number(sw.episode) === Number(episodeNumber));
        if (exact && exact.link) return exact.link;
    }
    const seasonWide = movie.watchSeasonLinks.find(sw => sw && Number(sw.season) === Number(seasonNumber) && (sw.episode == null || sw.episode === ''));
    return (seasonWide && seasonWide.link) ? seasonWide.link : null;
}

// Admin manually koyta season-er Watch link add koreche tar modhye shobcheye
// boro season number-ta ber kore dey - Season dropdown-e "kotogula option
// dekhabe" ar "default-e kon-ta select thakbe" eta thik korte lage.
function getMaxManualWatchSeasonNumber(movie) {
    if (!movie || !Array.isArray(movie.watchSeasonLinks) || !movie.watchSeasonLinks.length) return 0;
    let max = 0;
    movie.watchSeasonLinks.forEach(sw => {
        const num = Number(sw && sw.season);
        if (Number.isFinite(num) && num > max) max = num;
    });
    return max;
}

// Nirdishto ekta season-er jonno admin je-je EPISODE-er alada link diyeche,
// shegular EPISODE number-er sorted (choto theke boro) list return kore
// (link thaka episode-i shudhu) - Episode dropdown banano ar default episode
// thik korar jonno lage. Kono nirdishto episode na thakle (shudhu "gota
// season" entry thakle) - khali array return kore, tokhon caller Episode
// dropdown-i dekhabe na (season-wide link-e-i shob episode chole jay).
function getManualEpisodesForSeason(movie, seasonNumber) {
    if (!movie || !Array.isArray(movie.watchSeasonLinks) || !movie.watchSeasonLinks.length) return [];
    return movie.watchSeasonLinks
        .filter(sw => sw && Number(sw.season) === Number(seasonNumber) && sw.link && sw.episode != null && Number.isFinite(Number(sw.episode)))
        .map(sw => Number(sw.episode))
        .sort((a, b) => a - b);
}

// Admin jodi "Episode" field-e shudhu number na diye nijer kono TEXT label
// (jemon "Finale", "EP 3 (Hindi)") likhe thake - shei lekha-ta ber kore dey.
// Na dile null (tokhon caller shadharon "Episode 3" / "EP-03" format byabohar
// korbe).
function getManualEpisodeLabel(movie, seasonNumber, episodeNumber) {
    if (!movie || !Array.isArray(movie.watchSeasonLinks) || episodeNumber == null) return null;
    const entry = movie.watchSeasonLinks.find(sw => sw && Number(sw.season) === Number(seasonNumber) && sw.episode != null && Number(sw.episode) === Number(episodeNumber));
    const label = entry && entry.epLabel != null ? String(entry.epLabel).trim() : '';
    return label || null;
}

// Thik ek-i bhabe - admin jodi "Season" dropdown-er default "Season {N}"
// text-er bodole nijer kono custom nam (jemon "সিজন ৫", "Bachelor Point S5")
// diye thake - shei nam ber kore dey. Na dile null (tokhon caller shadharon
// "Season {N}" format byabohar korbe).
function getManualSeasonLabel(movie, seasonNumber) {
    if (!movie || !Array.isArray(movie.watchSeasonLinks) || seasonNumber == null) return null;
    const entry = movie.watchSeasonLinks.find(sw => sw && Number(sw.season) === Number(seasonNumber) && sw.seasonLabel && String(sw.seasonLabel).trim());
    return entry ? String(entry.seasonLabel).trim() : null;
}

// Ekta season-er jonno "default" (shobcheye choto/prothom) manually-added
// episode number ber kore dey - kono nirdishto episode na thakle (shudhu
// gota-season entry) - null return kore (mane "shob episode-e-i ekই link").
function resolveDefaultEpisodeForSeason(movie, seasonNumber) {
    const episodes = getManualEpisodesForSeason(movie, seasonNumber);
    return episodes.length ? episodes[0] : null;
}

// preferredSeason (ar oi season-er default episode, thakle)-er jonno manual
// watch link thakle seta, na thakle shobcheye boro (latest) manually-added
// season-take (nijer default episode-shoho) fallback hishebe dey.
function resolveManualSeasonWatchLinkFallback(movie, isTV, preferredSeason) {
    if (!isTV || !movie || !Array.isArray(movie.watchSeasonLinks) || !movie.watchSeasonLinks.length) return null;
    let bestSeason = null;
    if (preferredSeason != null) {
        const defaultEp = resolveDefaultEpisodeForSeason(movie, preferredSeason);
        if (getManualSeasonWatchLink(movie, preferredSeason, defaultEp)) bestSeason = preferredSeason;
    }
    if (bestSeason == null) {
        movie.watchSeasonLinks.forEach(sw => {
            const num = Number(sw && sw.season);
            if (Number.isFinite(num) && (bestSeason == null || num > bestSeason)) bestSeason = num;
        });
    }
    if (bestSeason == null) return null;
    const defaultEpisode = resolveDefaultEpisodeForSeason(movie, bestSeason);
    const fallbackLink = getManualSeasonWatchLink(movie, bestSeason, defaultEpisode);
    return fallbackLink ? { link: fallbackLink, season: bestSeason, episode: defaultEpisode } : null;
}

// Admin panel theke series-er kono ekta specific season-er Watch Link row-e
// (Season + Link-er pashe) manually ekta Thumbnail-o deya thakle, seta return
// kore. Na thakle null - tokhon caller "Custom watch thumbnail" (global,
// shob season-er jonno common) field ba auto poster/backdrop byabohar korbe.
function getManualSeasonWatchThumb(movie, seasonNumber, episodeNumber) {
    if (!movie || seasonNumber == null || !Array.isArray(movie.watchSeasonLinks) || !movie.watchSeasonLinks.length) return null;
    if (episodeNumber != null) {
        const exact = movie.watchSeasonLinks.find(sw => sw && Number(sw.season) === Number(seasonNumber) && sw.episode != null && Number(sw.episode) === Number(episodeNumber));
        if (exact && exact.thumb) return exact.thumb;
    }
    const seasonWide = movie.watchSeasonLinks.find(sw => sw && Number(sw.season) === Number(seasonNumber) && (sw.episode == null || sw.episode === ''));
    return (seasonWide && seasonWide.thumb) ? seasonWide.thumb : null;
}

// "Online Watch" thumbnail/poster-er upore dekhano "EP-(01-02)" style
// episode-range label ber kore dey - shei season-e admin-er nijer deya kono
// custom label (Watch Button admin panel-er "Poster label" field) thakle
// shei-ta-i priority pay, na hole (season-e 1-er beshi alada EPISODE-specific
// manual link thakle) min-max episode number diye auto ekta range-label
// generate kora hoy (admin panel-er computeAutoWatchSeasonBadge()-er ekই
// logic mirror kora ache). Shudhu 1-ta (ba 0-ta) episode-specific link thakle
// - kono label dekhano hoy na (khali string), karon tokhon "range" bolar
// kichu nei.
function getManualSeasonWatchBadge(movie, seasonNumber) {
    if (!movie || seasonNumber == null || !Array.isArray(movie.watchSeasonLinks) || !movie.watchSeasonLinks.length) return '';
    const seasonEntries = movie.watchSeasonLinks.filter(sw => sw && Number(sw.season) === Number(seasonNumber));
    if (!seasonEntries.length) return '';

    const customEntry = seasonEntries.find(sw => sw.badge && String(sw.badge).trim());
    if (customEntry) return String(customEntry.badge).trim();

    const epNums = seasonEntries
        .filter(sw => sw.episode != null && sw.episode !== '' && Number.isFinite(Number(sw.episode)))
        .map(sw => Number(sw.episode));
    if (epNums.length < 2) return '';
    const min = Math.min(...epNums);
    const max = Math.max(...epNums);
    const pad = n => String(n).padStart(2, '0');
    return min === max ? `EP-${pad(min)}` : `EP-(${pad(min)}-${pad(max)})`;
}

// Poster/thumbnail-er upore ASHOLE kon label-ta boshbe - seta ei function thik
// kore dey. Age shudhu getManualSeasonWatchBadge() (season-level, purো RANGE
// label - jemon "EP-(01-02)") byabohar hoto, tai Episode dropdown-e Episode 2
// select korleও poster-er badge-ta age-r-i (jemon "EP-01") theke jeto - eta-i
// shei bug-er fix.
//
// Niyom:
//  - Kono nirdishto episode select kora na thakle (movie, ba gota-season ekta
//    link) => age-r season-level label-i (thakle) dekhabe.
//  - Shei season-e 1-er beshi episode-specific link thakle (mane Episode
//    dropdown dekha jacche) => SELECTED episode-er number diye "EP-02" style
//    label toiri hoy, tai dropdown change korar shathe shathe poster-er number-o
//    change hoy.
//  - Admin jodi "Poster label" field-e episode-number-er bodole nijer kono
//    onno rokom text (jemon "Hindi Dubbed") diye thake - tahole shei custom
//    text-take-i somman kora hoy, override kora hoy na. Shudhu label-ta jodi
//    "EP-01" / "EP-(01-02)" dhoroner episode-label hoy, tokhon-i seta selected
//    episode diye replace hoy.
function getWatchThumbBadgeText(movie, seasonNumber, episodeNumber) {
    const seasonBadge = getManualSeasonWatchBadge(movie, seasonNumber);
    const epNum = Number(episodeNumber);
    if (episodeNumber == null || episodeNumber === '' || !Number.isFinite(epNum)) return seasonBadge;
    // Episode dropdown-i jodi na thake (season-e 1-tar beshi episode link nei),
    // tahole age-r behavior-i thak - khamokha notun badge dekhano hobe na.
    if (getManualEpisodesForSeason(movie, seasonNumber).length < 2) return seasonBadge;
    const isEpisodeStyleLabel = !seasonBadge || /^ep[\s\-._]*\(?\s*\d/i.test(seasonBadge.trim());
    if (!isEpisodeStyleLabel) return seasonBadge;
    // Admin oi episode-er jonno nijer TEXT label likhe thakle - poster-er
    // badge-eও hubohu shei lekha-i boshe.
    const customEpLabel = getManualEpisodeLabel(movie, seasonNumber, epNum);
    if (customEpLabel) return customEpLabel;
    return `EP-${String(epNum).padStart(2, '0')}`;
}

// Video title-e thaka "reaction/review/recap" type shobdo dekhle shei video-take
// bad deya hoy - eigulote 'trailer' shobdo thaka sotteo eta আসল trailer na,
// third-party commentary/reaction video (jeta age bad porto na, karon age
// শুধু 'trailer'/'teaser' shobdo thakleই match hoye jeto).
const YT_NEGATIVE_KEYWORDS = ['reaction', 'react', 'review', 'recap', 'explained', 'breakdown', 'analysis', 'easter egg', 'parody', 'fan made', 'fanmade', 'fan-made', 'concept trailer', 'concept teaser', 'deleted scene', 'mashup', 'compilation', 'edit)', '(edit', 'top 10', 'top 5'];

// Movie/show-er title theke "the", "a", "of" ইত্যাদি common/stopword ar khub
// choto (<=2 character) shobdo বাদ diye শুধু meaningful shobdogula ber kora
// hoy - eigula diyeই YouTube video-r title-er shathe আসল mil ache kina
// check kora hoy (age eta শুধু bonus score chilo, mandatory chilo na - fole
// "trailer" shobdo thakleই jekono onno movie/show-er video-o match hoye jeto).
const YT_TITLE_STOPWORDS = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'to', 'for', 'season']);
function getSignificantTitleWords(title) {
    return String(title || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length > 2 && !YT_TITLE_STOPWORDS.has(w));
}

// TMDB-e trailer na paoya gele (ba kono video-i na thakle) YouTube-e সরাসরি search kore
// shobcheye relevant + notun official trailer-take niye ashe. Client-side exposed key,
// tai Google Cloud Console-e "Websites" restriction diye site-r domain-e lock kora ache.
// Quota bachate age localStorage-e cache kora result check kora hoy (found ba not-found
// dutai), tারপর tobe live API call kora hoy।
// seasonNo diye dile shudhu oi season-er video-i neya hoy (onno season-er video na).
// Season label na thakle shudhu Season 1-er jonno neya hoy (Season 1 trailer-e prayshoi "Season 1" lekha thake na).
async function searchYoutubeTrailer(title, year, seasonNo = null) {
    if (!YOUTUBE_API_KEY || !title) return null;
    const cacheKey = `${title.toLowerCase()}|${year || ''}${seasonNo != null ? '|s' + seasonNo : ''}`;
    if (youtubeTrailerCache.has(cacheKey)) return youtubeTrailerCache.get(cacheKey);

    let persisted = getPersistedTrailerKey(cacheKey);
    if (persisted && getDeadYoutubeKeys().has(persisted)) persisted = undefined;
    if (persisted !== undefined) {
        youtubeTrailerCache.set(cacheKey, Promise.resolve(persisted));
        return persisted;
    }

    const promise = (async () => {
        try {
            // Season 1 trailer prayshoi "Title | Official Trailer | Netflix" format-e thake (Season lekha thake na),
            // tai Season 1-er jonno "Season 1" chharai search kora hoy
            const query = seasonNo === 1 ? `${title} official trailer`
                : seasonNo != null ? `${title} Season ${seasonNo} official trailer`
                : `${title} ${year || ''} official trailer`.trim();
            const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&maxResults=25&order=relevance&q=${encodeURIComponent(query)}&key=${YOUTUBE_API_KEY}`;
            const res = await fetchWithTimeout(url, {}, 6000);
            if (!res.ok) {
                // Failure-r asol karon (403 referrer block, quotaExceeded, keyInvalid, ইত্যাদি)
                // console-e log kora hocche, jate DevTools-e giye exact reason dekha jay -
                // noile trailer chupchap disappear hoye jay ar bujhar upay thake na keno.
                // Note: eta ar user-facing UI-te dekhano hoy na (dekhle nijer error dekhabe
                // shobaike, quota-o bachbe na) - shudhu console-e thake developer-r jonno.
                let errBody = '';
                try { errBody = JSON.stringify(await res.json()); } catch (e2) {}
                console.error(`YouTube trailer search failed (HTTP ${res.status}):`, errBody);
                lastYoutubeTrailerError = `HTTP ${res.status}: ${errBody}`;
                // Quota/rate-limit (429) hole "not found" hishebe short-TTL cache kore rakha
                // hoy, jate ei session-e baar baar retry kore quota aro na noshto hoy।
                // Error-er karone "nei" dhore rakha hoy na (localStorage ba memory-te) - parer bar abar chesta hobe
                youtubeTrailerCache.delete(cacheKey);
                return null;
            }
            const data = await res.json();
            const items = Array.isArray(data.items) ? data.items : [];
            if (items.length === 0) {
                setPersistedTrailerKey(cacheKey, null);
                return null;
            }

            // Video-r title-e "trailer" othoba "teaser" shobdo na thakle shei video-take
            // ekdom বাদ deya hocche - clip/reaction/review/fan-made ba onno kono
            // অপ্রাসঙ্গিক video kokhono fallback hishebe neya hobe na. Trailer-ke
            // teaser-er cheye beshi priority deya hoy, tারপর official/title-match diye
            // sheshbar tie-break kora hoy।
            const lowerTitle = title.toLowerCase();
            const titleWords = getSignificantTitleWords(title);
            const scored = items
                .filter(it => it.id && it.id.videoId && !getDeadYoutubeKeys().has(it.id.videoId))
                .map(it => {
                    const vTitle = (it.snippet && it.snippet.title || '').toLowerCase();
                    const isTrailer = vTitle.includes('trailer');
                    const isTeaser = vTitle.includes('teaser');
                    const hasNegative = YT_NEGATIVE_KEYWORDS.some(k => vTitle.includes(k));
                    // Title-er meaningful shobdogula theke koyta video-r title-e ache seta
                    // count kora hoy - kono ekta shobdo match na khele (titleWords thakle)
                    // eta pura অপ্রাসঙ্গিক video, বাদ deya hobe. Ekta shobdo-r (jemon "Cross")
                    // khetre shei ekta-i thik moto match korte hobe.
                    const matchedWordsCount = titleWords.filter(w => vTitle.includes(w)).length;
                    const titleMatches = titleWords.length === 0 || matchedWordsCount === titleWords.length || (titleWords.length > 2 && matchedWordsCount >= Math.ceil(titleWords.length * 0.7));
                    let score = 0;
                    if (isTrailer) score += 3;
                    else if (isTeaser) score += 2;
                    if (vTitle.includes(lowerTitle)) score += 1;
                    if (vTitle.includes('official')) score += 1;
                    score += matchedWordsCount;
                    // Season check: video-te onno season number thakle bad; ekhon-i season-er number thakle thik season-i hote hobe
                    const mentions = [...vTitle.matchAll(/season\s*(\d+)/g), ...vTitle.matchAll(/\bs(\d{1,2})\b/g)].map(m => Number(m[1]));
                    const seasonOk = seasonNo == null || (mentions.length
                        ? mentions.every(n => n === seasonNo)
                        : seasonNo === 1);
                    return { videoId: it.id.videoId, publishedAt: it.snippet && it.snippet.publishedAt, score, isTrailer, isTeaser, hasNegative, titleMatches, seasonOk };
                })
                .filter(v => (v.isTrailer || v.isTeaser) && !v.hasNegative && v.titleMatches)
                .filter(v => seasonNo == null || v.seasonOk)
                .sort((a, b) => b.score - a.score || new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0));

            const result = scored.length ? scored[0].videoId : null;
            setPersistedTrailerKey(cacheKey, result);
            return result;
        } catch (e) {
            console.error('YouTube trailer search error:', e);
            lastYoutubeTrailerError = `Network/JS error: ${e && e.message ? e.message : e}`;
            return null;
        }
    })();

    youtubeTrailerCache.set(cacheKey, promise);
    return promise;
}



function debounce(fn, wait) {
    let t;
    return function (...args) {
        clearTimeout(t);
        t = setTimeout(() => fn.apply(this, args), wait);
    };
}

// ==================== DATABASE CONFIG & INITIALIZATION ====================

// Supabase Project Config
const SUPABASE_URL = 'https://borglnmrvjafodkqhhhv.supabase.co';
const SUPABASE_KEY = 'sb_publishable_Q3WcdMEHLJO7SkO3Sd7BDQ_Ohu8xAp9';     

// Supabase Client Initialize
const supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const DOWNLOAD_HEADER_ICON = '⚡';

const DEFAULT_FAST_SERVERS = [
    { label: "Server 01: Terabox Link To Video Downloader", link: "https://sechno.com/tools/terabox-downloader" },
    { label: "Server 02: Terabox Link To Fast Downloader WEB", link: "https://teraboxdl.site" }
];

const CATEGORY_ALIAS_MAP = {
    'netlfix': 'netflix',
    'netlfix-series': 'netflix',
    'bnagla': 'bangla',
    'bangla-dubed': 'bangla-dubbed',
    'bangla-dub': 'bangla-dubbed',
    'english-sereis': 'english-series',
    'hbo-box': 'hbo-max'
};
function normalizeCategorySlug(slug) {
    const s = String(slug || '').trim().toLowerCase();
    return CATEGORY_ALIAS_MAP[s] || s;
}

var allMovies = []; 
var moviesDataLoaded = false;

// Page loading card hide (fades out, then removed)
function hideSiteLoader() {
    const el = document.getElementById('siteLoader');
    if (!el) return;
    el.classList.add('is-hidden');
    setTimeout(() => el.remove(), 450);
}
var allDeletedMovies = [];
var allLinkAlerts = [];
const TRASH_RETENTION_DAYS = 30;
let moviesList = []; 
let currentPage = 1;

// admin panel-এ যাকে যে Serial (display_order) নাম্বার দেওয়া হয়, সে ঠিক সেই
// position-এই (1-indexed) বসবে - বাকি "Auto" (display_order না-দেওয়া) item গুলো
// নিজেদের আগের আপেক্ষিক ক্রম ঠিক রেখে ফাঁকা জায়গাগুলোয় বসে যাবে।
// একাধিক item-এ একই serial দিলে, ছোট id / আগে processed হওয়া item আগে বসবে।
// Ongoing series-er notun episode (recent window-e) ache kina
function isRecentEpisodePinned(movie) {
    if (!movie || movie.tmdbType !== 'tv') return false;
    const recent = recentEpisodeMap.get(movie.id);
    return !!recent && recent >= daysAgoYMD(NEW_EPISODE_WINDOW_DAYS) && recent <= todayYMD();
}

// Notun episode asle (manual serial thakleo) content 1 no-te jabe, tar purono serial-er age-er sob manual item 1 ghar niche sorbe.
// Edit-er shift-er moto-i: 10 theke 1 -> 1..9 ek ghar kore niche, 10-er jaygay 9 ashbe.
function applyManualSerialPositions(list) {
    if (!Array.isArray(list)) return list;
    // Manual serial thakle content kono pin-e (recent update / notun episode) uthbe na:
    // serial-e jeikhane boshano, shei position-e thakbe. Pin shudhu "Auto" content-er jonno.
    return applyManualCore(list);
    /* eslint-disable no-unreachable */
    const movedList = list.filter(m => m.display_order != null && isRecentEpisodePinned(m));
    if (!movedList.length) return applyManualCore(list);
    const movedIds = new Set(movedList.map(m => String(m.id)));
    const virt = list.map(m => ({ ...m }));
    const back = new Map(virt.map((v, i) => [v, list[i]]));
    const movedVirt = virt
        .filter(v => movedIds.has(String(v.id)))
        .sort((a, b) => Number(b.display_order) - Number(a.display_order));
    movedVirt.forEach(mv => {
        const k = Number(mv.display_order);
        virt.forEach(v => {
            if (v === mv || movedIds.has(String(v.id)) || v.display_order == null) return;
            if (Number(v.display_order) < k) v.display_order = Number(v.display_order) + 1;
        });
        mv.display_order = null; // ekhon pinned (top-e) hobe
    });
    return applyManualCore(virt).map(v => back.get(v));
}

function applyManualCore(list) {
    if (!Array.isArray(list)) return list;
    // Serial (display_order) = homepage-er exact position (1-indexed). Manual item-gulo tader serial-e-i boshbe;
    // pinned (recent) item-gulo khali slot-e boshbe, tarpor auto content. Pinned-er sonkhya manual serial-ke sorabe na.
    const total = list.length;
    const pinnedAll = list.filter(m => getPinDate(m))
        .sort((a, b) => String(getPinDate(b)).localeCompare(String(getPinDate(a))));
    const topPinned = pinnedAll.filter(m => m.display_order == null);
    const autoItems = list.filter(m => m.display_order == null && !getPinDate(m));
    const manualItems = list
        .filter(m => m.display_order != null)
        .map((m, idx) => ({ m, idx }))
        .sort((a, b) => (Number(a.m.display_order) - Number(b.m.display_order)) || (a.idx - b.idx))
        .map(entry => entry.m);

    // Manual serial-wala content tar serial-e-i thakbe, pinned (recent auto) content baki khali ghar-e boshbe.
    // Manual serial agee bosbe (tar serial-e-i), tarpor pinned (recent) ar auto content baki khali slot-e.
    // Ager moto pinned age bosle manual serial-er jaiga ekhane pichhie 7 no-e jeto na.
    const slots = new Array(total).fill(null);
    manualItems.forEach(item => {
        let pos = Math.round(Number(item.display_order)) - 1;
        if (Number.isNaN(pos) || pos < 0) pos = 0;
        if (pos >= total) pos = total - 1;
        let p = pos;
        while (p < total && slots[p] !== null) p++;
        if (p >= total) { p = pos; while (p >= 0 && slots[p] !== null) p--; }
        if (p >= 0 && p < total) slots[p] = item;
    });
    let t = 0;
    topPinned.forEach(m => {
        while (t < total && slots[t] !== null) t++;
        if (t < total) slots[t] = m;
    });
    let r = 0;
    for (let i = 0; i < total; i++) {
        if (slots[i] === null) slots[i] = autoItems[r++] || null;
    }
    return slots.filter(Boolean);
}

// ==================== Ongoing (TV series) ====================
// Admin Ongoing tab theke movie.ongoing = true + (optional) ongoingSeason set kora thakle,
// TMDB-theke season-er episode air_date neya hoy. Shesh episode release hole ongoing shesh.
// DB column: ongoing (boolean), ongoingSeason (smallint) - Supabase SQL editor-e ONGOING_SQL run korte hobe.
const ONGOING_SQL = 'alter table public.movies add column if not exists "ongoing" boolean default false; alter table public.movies add column if not exists "ongoingSeason" smallint; alter table public.movies add column if not exists "linkUpdatedAt" timestamptz; alter table public.movies add column if not exists "ongoingOff" boolean default false; alter table public.movies add column if not exists "tvStatus" jsonb;';
const ongoingInfoMap = new Map();   // movie.id -> { season, total, released, lastAired, finalAired } | null
const ongoingPendingMap = new Map(); // movie.id -> in-flight promise

function todayYMD() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function getOngoingInfoField(movie, field) {
    const info = movie ? ongoingInfoMap.get(movie.id) : null;
    return info ? info[field] : null;
}

// Ekhono ongoing ki na: flag on hole-o season-er shesh episode-er tarikh ekhono aseni thakle ongoing
function isOngoingActive(movie) {
    if (!movie || movie.tmdbType !== 'tv') return false;
    // Admin-e manual OFF chaloo thakle TMDB-er auto-check-o ongoing dekhabe na
    if (movie.ongoingOff === true) return false;
    // Admin-e ON button chaloo thakle sobsomoy ongoing (TMDB auto-check-er upore)
    if (movie.ongoing === true) return true;
    // ON na thakle TMDB theke automatic: season-er episode ekhono release holei ongoing
    return isAutoOngoing(movie);
}

// Coming soon season ache (series) -> "Uploading" tag; na hole Ongoing tag (jodi ongoing hoy)
function hasComingSoonSeason(movie) {
    const blocks = Array.isArray(movie && movie.downloadBlocks) ? movie.downloadBlocks : [];
    return blocks.some(sec => sec && sec.comingSoon === true);
}
// Card-er status tag:
//  - coming soon season add holo: 1 din "Season N uploaded", tarpor "Uploading"
//  - sob coming soon untick holo: 1 din "Completed"
// Admin "Poster Label" tab theke set kora text: poster-er upor-bama kone-te chhoto pill hoye dekhay
function posterLabelWindowOk(fromMs, untilMs, nowMs) {
    return (!fromMs || nowMs >= fromMs) && (!untilMs || nowMs <= untilMs);
}

// Label thakle-i tag banay; time-window-er baire hole hidden thake (muche dile tag-i thake na)
function buildPosterLabelTagHTML(movie) {
    const label = (movie && movie.posterLabel ? String(movie.posterLabel) : '').trim();
    if (!label) return '';
    const fromMs = movie.posterLabelStart ? (Date.parse(movie.posterLabelStart) || 0) : 0;
    const untilMs = movie.posterLabelEnd ? (Date.parse(movie.posterLabelEnd) || 0) : 0;
    const show = posterLabelWindowOk(fromMs, untilMs, Date.now());
    const own = /^#[0-9a-f]{6}$/i.test(movie.posterLabelGlow || '') ? movie.posterLabelGlow.toLowerCase() : '';
    return `<span class="poster-label-tag" data-pl-from="${fromMs}" data-pl-until="${untilMs}"${own ? ` data-glow="${own}"` : ''}${show ? '' : ' hidden'}>${escapeHtml(label)}</span>`;
}

// Time shuru/shesh holeo page reload na kore label dekhano/lukano (prottek 30 second)
function refreshPosterLabelWindows() {
    const now = Date.now();
    document.querySelectorAll('.poster-label-tag').forEach(el => {
        const fromMs = Number(el.dataset.plFrom) || 0;
        const untilMs = Number(el.dataset.plUntil) || 0;
        el.hidden = !posterLabelWindowOk(fromMs, untilMs, now);
    });
}
setInterval(refreshPosterLabelWindows, 30 * 1000);

// Poster-er nicher ansher average color theke label-er color: poster-er sathe mile jay
const posterAccentCache = new Map(); // img src -> Promise<[r,g,b] | null>
function getPosterAccentColor(src) {
    if (!src) return Promise.resolve(null);
    if (posterAccentCache.has(src)) return posterAccentCache.get(src);
    const p = new Promise(resolve => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
            try {
                const W = 32, H = 48;
                const c = document.createElement('canvas');
                c.width = W; c.height = H;
                const ctx = c.getContext('2d', { willReadFrequently: true });
                ctx.drawImage(img, 0, 0, W, H);
                const y0 = Math.floor(H * 0.6);
                const d = ctx.getImageData(0, y0, W, H - y0).data;
                let r = 0, g = 0, b = 0, n = 0;
                for (let i = 0; i < d.length; i += 4) {
                    if (d[i + 3] < 128) continue;
                    r += d[i]; g += d[i + 1]; b += d[i + 2]; n++;
                }
                resolve(n ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : null);
            } catch (e) { resolve(null); }
        };
        img.onerror = () => resolve(null);
        img.src = src;
    });
    posterAccentCache.set(src, p);
    return p;
}

let posterLabelGlowHex = null; // null = Auto (poster-er rong), na hole admin-er set kora hex
const SITE_SETTING_POSTER_GLOW = 'poster_label_glow';

function hexToRgbArr(hex) {
    const n = parseInt(String(hex).slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function setPosterLabelGlowVars(tag, g) {
    const [r, gg, b] = g;
    const set = (k, v) => tag.style.setProperty(k, v);
    set('--pl-glow1', `rgba(${r},${gg},${b},0.45)`);
    set('--pl-glow2', `rgba(${r},${gg},${b},0.25)`);
    set('--pl-glow3', `rgba(${r},${gg},${b},0.15)`);
}

function paintPosterLabelAccent(tag, rgb) {
    const [r, g, b] = rgb;
    tag.dataset.plRgb = rgb.join(',');
    const mix = (c, t, k) => Math.round(c + (t - c) * k);
    const light = [mix(r, 255, 0.35), mix(g, 255, 0.35), mix(b, 255, 0.35)];
    const set = (k, v) => tag.style.setProperty(k, v);
    // Transparent (glass) label: poster-er rong-i bhitor theke dekha jay
    set('--pl-bg1', `rgba(${light.join(',')},0.28)`);
    set('--pl-bg2', `rgba(${r},${g},${b},0.42)`);
    set('--pl-text', '#ffffff');
    // Glow priority: content-er nijer rong > global rong > poster-er rong
    const custom = tag.dataset.glow || posterLabelGlowHex;
    setPosterLabelGlowVars(tag, custom ? hexToRgbArr(custom) : rgb);
}

function paintPosterLabelAccents() {
    document.querySelectorAll('.poster-label-tag:not([data-accent-done])').forEach(tag => {
        tag.dataset.accentDone = '1';
        if (tag.dataset.glow) setPosterLabelGlowVars(tag, hexToRgbArr(tag.dataset.glow));
        let el = tag.parentElement, img = null;
        for (let i = 0; i < 4 && el && !img; i++) {
            img = el.querySelector('img');
            el = el.parentElement;
        }
        if (!img) return;
        getPosterAccentColor(img.currentSrc || img.src).then(rgb => {
            if (rgb) paintPosterLabelAccent(tag, rgb);
        });
    });
}

// Admin-er set kora glow color: site_settings table theke (sob viewer-er jonno)
function syncPosterLabelGlowControls() {
    const auto = document.getElementById('plGlowAutoInput');
    const color = document.getElementById('plGlowColorInput');
    if (auto) auto.checked = !posterLabelGlowHex;
    if (color && posterLabelGlowHex) color.value = posterLabelGlowHex;
}

function applyPosterLabelGlowSetting(hex) {
    posterLabelGlowHex = /^#[0-9a-f]{6}$/i.test(hex || '') ? hex.toLowerCase() : null;
    document.querySelectorAll('.poster-label-tag').forEach(tag => {
        if (tag.dataset.plRgb) paintPosterLabelAccent(tag, tag.dataset.plRgb.split(',').map(Number));
        else if (tag.dataset.glow || posterLabelGlowHex) setPosterLabelGlowVars(tag, hexToRgbArr(tag.dataset.glow || posterLabelGlowHex));
    });
    syncPosterLabelGlowControls();
}

async function loadPosterLabelGlowSetting() {
    try {
        const { data, error } = await supabaseClient
            .from('site_settings').select('value').eq('key', SITE_SETTING_POSTER_GLOW).maybeSingle();
        if (error) throw error;
        applyPosterLabelGlowSetting(data && data.value ? data.value.color : null);
    } catch (e) {
        // table na thakle default (Auto) thakbe, page bhango hobe na
        applyPosterLabelGlowSetting(null);
    }
}

async function savePosterLabelGlowSetting() {
    const btn = document.getElementById('plGlowSaveBtn');
    const status = document.getElementById('plGlowStatus');
    const auto = document.getElementById('plGlowAutoInput');
    const color = document.getElementById('plGlowColorInput');
    const hex = (auto && auto.checked) ? null : (color ? color.value : null);
    if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }
    try {
        const { error } = await supabaseClient.from('site_settings').upsert(
            { key: SITE_SETTING_POSTER_GLOW, value: { color: hex }, updated_at: new Date().toISOString() },
            { onConflict: 'key' }
        );
        if (error) throw error;
        applyPosterLabelGlowSetting(hex);
        if (status) status.textContent = 'Saved';
        showToast('✅ Label glow color saved');
    } catch (e) {
        if (status) status.textContent = 'Failed';
        showToast('❌ Save hoy nai. site_settings SQL run kora ache ki check korun.', 'error');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Save glow'; }
    }
}

function wirePosterLabelGlowControls() {
    const auto = document.getElementById('plGlowAutoInput');
    const btn = document.getElementById('plGlowSaveBtn');
    if (auto) auto.addEventListener('change', () => {
        const color = document.getElementById('plGlowColorInput');
        if (color) color.disabled = auto.checked;
    });
    if (btn) btn.addEventListener('click', savePosterLabelGlowSetting);
    const color = document.getElementById('plGlowColorInput');
    if (color && auto) color.disabled = auto.checked;
    syncPosterLabelGlowControls();
}

// Notun card render hole (page change, search, reload) label-er color-o bose
let posterAccentRaf = 0;
const posterAccentObserver = new MutationObserver(() => {
    if (posterAccentRaf) return;
    posterAccentRaf = requestAnimationFrame(() => { posterAccentRaf = 0; paintPosterLabelAccents(); });
});
function startPosterAccentObserver() {
    if (document.body) posterAccentObserver.observe(document.body, { childList: true, subtree: true });
}
if (document.body) startPosterAccentObserver();
else document.addEventListener('DOMContentLoaded', startPosterAccentObserver);

// Poster label (thakle) + status tag (ONGOING / Uploading ...) - sob card/details-e ekshathe bosbe
function buildStatusTagHTML(movie) {
    return buildPosterLabelTagHTML(movie) + (buildStatusTagCoreHTML(movie) || '');
}

function buildStatusTagCoreHTML(movie) {
    const DAY = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const blocks = Array.isArray(movie && movie.downloadBlocks) ? movie.downloadBlocks : [];
    const idxOf = sec => (Number(sec.season) || (blocks.indexOf(sec) + 1));
    const coming = blocks.filter(sec => sec && sec.comingSoon === true);

    // Shesh complete hoyeche emon season (24 ghonta er moddhe)
    let lastDone = null, lastDoneMs = 0;
    blocks.forEach(sec => {
        const ms = Date.parse((sec && sec.completedAt) || '') || 0;
        if (ms > lastDoneMs) { lastDoneMs = ms; lastDone = sec; }
    });
    const recentDone = !!lastDone && now - lastDoneMs < DAY;

    if (coming.length) {
        // (1) Link add/upload complete holo ar onno season-e coming soon tick: "Season M uploaded" (24 ghonta)
        if (recentDone) return `<span class="uploaded-card-tag">Season ${idxOf(lastDone)} uploaded</span>`;
        // (2) Coming soon season-er jonno: "Season N uploading" (season box-er moto)
        // Shob coming soon season-er number: "Season 2, 3 uploading"
        const nums = coming.map(idxOf).sort((x, y) => x - y);
        return `<span class="uploading-card-tag">Season ${nums.join(', ')} uploading</span>`;
    }

    // (3) Kono coming soon nai, ar shesh upload complete holo 24 ghonta age: "Completed"
    if (recentDone) return '<span class="completed-card-tag">Completed</span>';

    if (isOngoingActive(movie)) return '<span class="ongoing-card-tag">Ongoing</span>';
    return '';
}

// TMDB tv status (per series) - movie.id -> { day, lastAir, lastSeason, nextAir, nextSeason }
const tvStatusMap = new Map();

// Series-er shesh episode-er season-er porer episode (next_episode_to_air) ekhono ache = season chole
function isAutoOngoing(movie) {
    if (!movie || movie.tmdbType !== 'tv') return false;
    const st = tvStatusMap.get(movie.id);
    if (!st) return false;
    // (1) Latest season-er shesh episode ekhono ashe nai (ba aajke release hobe) -> ongoing
    if (st.seasonReleased > 0 && st.seasonFinal && st.seasonFinal >= todayYMD()) return true;
    // (2) TMDB-te porer episode dated (same season) -> ongoing
    // (2) Porer episode-er tarikh ekhono baki ache (aaj ba pore) -> ongoing
    if (st.nextAir && st.nextAir >= todayYMD() && (!st.lastSeason || !st.nextSeason || Number(st.lastSeason) === Number(st.nextSeason))) return true;
    return false;
}

// TMDB tv id + season number theke episode air-date info (season na dile latest season)
async function fetchSeasonAirInfo(tmdbId, seasonNumber) {
    if (!TMDB_API_KEY || !tmdbId) return null;
    let season = Number(seasonNumber) || null;
    if (!season) {
        const detailRes = await fetchWithTimeout(`${TMDB_BASE_URL}/tv/${tmdbId}?api_key=${TMDB_API_KEY}`, {}, 6000);
        if (!detailRes.ok) return null;
        const detail = await detailRes.json();
        season = Number(detail.number_of_seasons) || null;
        if (!season) return null;
    }
    const res = await fetchWithTimeout(`${TMDB_BASE_URL}/tv/${tmdbId}/season/${season}?api_key=${TMDB_API_KEY}`, {}, 6000);
    if (!res.ok) return null;
    const data = await res.json();
    const dates = (data.episodes || []).map(e => e.air_date).filter(Boolean).sort();
    if (!dates.length) return null;
    const today = todayYMD();
    const released = dates.filter(d => d <= today);
    return {
        season,
        total: dates.length,
        released: released.length,
        lastAired: released.length ? released[released.length - 1] : null,
        finalAired: dates[dates.length - 1]
    };
}

// Naya series add korar por: TMDB-te latest season-er kono episode ekhono release hocche
// (kichu aired, shesh episode ekhono ashe nai) tahole automatically ongoing on korе deya hoy.
async function autoSetOngoingForNewSeries(movieId, tmdbId, tmdbType) {
    if (!movieId || tmdbType !== 'tv' || !tmdbId || !ongoingColumnExists()) return false;
    try {
        const info = await fetchSeasonAirInfo(tmdbId, null);
        if (!info || info.released === 0 || info.finalAired < todayYMD()) return false;
        const { error } = await supabaseClient.from('movies')
            .update({ ongoing: true, ongoingSeason: info.season })
            .eq('id', movieId);
        if (error) throw error;
        return true;
    } catch (e) {
        console.error('Auto ongoing detect error:', e);
        return false;
    }
}

async function loadOngoingEpisodeInfo(movie) {
    if (!movie || !movie.id) return null;
    if (ongoingPendingMap.has(movie.id)) return ongoingPendingMap.get(movie.id);
    const promise = (async () => {
        try {
            if (movie.tmdbType !== 'tv') return null;
            const resolved = await resolveTmdbMatch(movie);
            if (!resolved || resolved.mediaType !== 'tv') return null;
            return await fetchSeasonAirInfo(resolved.matchId, movie.ongoingSeason);
        } catch (e) {
            console.error('Ongoing episode info error:', e);
            return null;
        }
    })();
    ongoingPendingMap.set(movie.id, promise);
    const info = await promise;
    ongoingPendingMap.delete(movie.id);
    ongoingInfoMap.set(movie.id, info);
    return info;
}

// Sob ongoing content-er episode data load kore, tarpor order + homepage + admin list refresh kore
async function refreshOngoingData() {
    if (!Array.isArray(allMovies)) return;
    const applyOrder = () => {
        sortAllMoviesByDisplayOrder();
        reorderFilteredMoviesToMatchAllMovies();
        if (Array.isArray(currentFilteredMovies) && currentFilteredMovies.length) {
            renderMoviesByPage(currentFilteredMovies, currentPage);
        }
        if (currentAdminTab === 'ongoing') {
            const q = (document.getElementById('adminOngoingSearchInput') || {}).value || '';
            renderAdminOngoingList(q.trim());
        }
    };
    const ongoingMovies = allMovies.filter(m => m && m.ongoing === true && m.tmdbType === 'tv' && !m.deleted_at);
    if (ongoingMovies.length) await Promise.all(ongoingMovies.map(m => loadOngoingEpisodeInfo(m)));
    applyOrder();
    // Baki series-er notun episode check (background) - hole abar order thik kore dey
    loadRecentEpisodeInfo().then(applyOrder);
}

// ---- Notun episode release (je kono series) -> 1 no position ----
const NEW_EPISODE_WINDOW_DAYS = 7;   // ei kotodin por pinned soriye dewa hobe
const RECENT_EP_CACHE_KEY = 'bm_tv_status_v4';
const recentEpisodeMap = new Map();  // movie.id -> 'YYYY-MM-DD' (latest episode air date)
let recentEpisodeRunning = false;

function daysAgoYMD(days) {
    const d = new Date();
    d.setDate(d.getDate() - days);
    const pad = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

// Ongoing series hole shesh episode-er tarikh; na hole notun episode gotoy window-er moddhe
// release hole sheta. Na hole null (pin hobe na).
// Pin-er sort key (ISO-like string, tulona-r jonno). Ongoing shudhu-i pin kore na - pin hoy shudhu
// EVENT-e: notun content add (ongoing gulo-r 2 no), link update / Update button (1 no), ar series-er
// notun episode release. Event-er pore sheta sheshe kono notun event na holeo kichu window porjonto thake.
function getPinDate(movie) {
    // Pin ekhon bondho: kono content-i auto-pin hobe na. Update/edit/notun episode serial 1 bosay (DB-te).
    return null;
    /* eslint-disable no-unreachable */
    if (!movie) return null;
    const windowStart = daysAgoYMD(NEW_EPISODE_WINDOW_DAYS);
    const today = todayYMD();
    const candidates = [];
    // 1) Series-er notun episode (TMDB)
    if (movie.tmdbType === 'tv') {
        const recent = recentEpisodeMap.get(movie.id);
        if (recent && recent >= windowStart && recent <= today) candidates.push(recent + 'T00:00:00.000Z');
    }
    // 2) Link change / notun content add / manual Update (linkUpdatedAt)
    if (movie.linkUpdatedAt) {
        const d = new Date(movie.linkUpdatedAt);
        if (!isNaN(d.getTime())) {
            const pad = n => String(n).padStart(2, '0');
            const ymd = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
            if (ymd >= windowStart && ymd <= today) candidates.push(d.toISOString());
        }
    }
    if (!candidates.length) return null;
    return candidates.sort().pop(); // sob-er notun event
}

function readRecentEpisodeCache() {
    try {
        const raw = localStorage.getItem(RECENT_EP_CACHE_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
}

function writeRecentEpisodeCache(obj) {
    try { localStorage.setItem(RECENT_EP_CACHE_KEY, JSON.stringify(obj)); } catch (e) { /* storage na thakle skip */ }
}

function applyTvStatus(movieId, status) {
    tvStatusMap.set(movieId, status);
    recentEpisodeMap.set(movieId, status.lastAir || null);
}

// Sob series-er latest episode air-date TMDB theke ane (din-e ekbar cache). Ekta ekta kore, alpo alpo.
// TMDB-te proti din check kore DB-r "tvStatus" column-e save kora hoy (scripts/sync-tv-status.js).
// Device-e ar TMDB-te jaoya lage na - DB theke-i sathe sathe ongoing tathya bosano hoy.
async function loadRecentEpisodeInfo() {
    if (!Array.isArray(allMovies)) return;
    allMovies.forEach(m => {
        if (!m || m.tmdbType !== 'tv' || !m.tvStatus) return;
        let st = m.tvStatus;
        if (typeof st === 'string') { try { st = JSON.parse(st); } catch (e) { return; } }
        if (st && typeof st === 'object') applyTvStatus(m.id, st);
    });
}

// ==================== Refresh-er por scroll position dhore rakha ====================
// Content async load hoy bole refresh-er shomoy browser page-ta chhoto thake, tai browser
// nijer scroll restore korte pare na (top-e chole ashe). Tai nijeri position save kori
// ar content load hole phire niye jai.
const SCROLL_POS_KEY = 'bm_scroll_pos';
let scrollSaveTimer = null;
let scrollRestoreDone = false;
let scrollRestoreCancelled = false;

if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

function saveScrollPosition() {
    try {
        sessionStorage.setItem(SCROLL_POS_KEY, JSON.stringify({
            key: location.pathname + location.search,
            y: Math.round(window.scrollY || 0)
        }));
    } catch (e) { /* storage bondho thakle skip */ }
}

window.addEventListener('scroll', () => {
    clearTimeout(scrollSaveTimer);
    scrollSaveTimer = setTimeout(saveScrollPosition, 150);
}, { passive: true });
window.addEventListener('pagehide', saveScrollPosition);

['wheel', 'touchstart', 'keydown'].forEach(evt => {
    window.addEventListener(evt, () => { scrollRestoreCancelled = true; }, { passive: true });
});

function restoreScrollPositionOnce() {
    if (scrollRestoreDone) return;
    scrollRestoreDone = true;
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(SCROLL_POS_KEY) || 'null'); } catch (e) { saved = null; }
    if (!saved || saved.key !== (location.pathname + location.search) || !saved.y) return;
    const target = saved.y;
    const start = Date.now();
    const attempt = () => {
        if (scrollRestoreCancelled) return;
        window.scrollTo(0, target);
        const reached = Math.abs(window.scrollY - target) <= 2;
        const maxHeightReached = (document.documentElement.scrollHeight - window.innerHeight) >= target;
        if (reached || Date.now() - start > 6000) return;
        if (!maxHeightReached) setTimeout(attempt, 120);
        else setTimeout(attempt, 60);
    };
    attempt();
}

function ongoingBadgeHTML(movie) {
    // Coming soon season thakle details header-e hourglass + UPLOADING (amber); na hole ONGOING
    if (hasComingSoonSeason(movie)) {
        return '<span class="uploading-badge"><span class="uploading-icon">⏳</span>Uploading</span>';
    }
    return isOngoingActive(movie)
        ? '<span class="ongoing-badge"><span class="ongoing-dot"></span>Ongoing</span>'
        : '';
}

// Poster card-e "Ongoing" tag: DB-te status na thakle background-e TMDB theke check kore tag boshay
const cardOngoingAttempted = new Set();
let cardOngoingTimer = null;
function scheduleCardOngoingCheck() {
    clearTimeout(cardOngoingTimer);
    cardOngoingTimer = setTimeout(runCardOngoingCheck, 700);
}
async function runCardOngoingCheck() {
    const cards = Array.from(document.querySelectorAll('.movie-card[data-movie-id]')).slice(0, 40);
    for (const card of cards) {
        const id = card.dataset.movieId;
        const movie = (Array.isArray(allMovies) ? allMovies : []).find(m => String(m.id) === id);
        if (!movie || movie.tmdbType !== 'tv' || !movie.tmdbId || movie.ongoingOff === true || movie.ongoing === true) continue;
        if (!tvStatusMap.get(movie.id) && !cardOngoingAttempted.has(id)) {
            cardOngoingAttempted.add(id);
            try {
                const info = await fetchSeasonAirInfo(movie.tmdbId, null);
                if (info && info.released > 0) {
                    applyTvStatus(movie.id, { seasonReleased: info.released, seasonFinal: info.finalAired, lastSeason: info.season, nextSeason: info.season, lastAir: info.lastAired || null });
                }
            } catch (e) { /* skip */ }
        }
        const wrap = card.querySelector('.poster-wrapper');
        if (wrap && isAutoOngoing(movie) && !wrap.querySelector('.uploading-card-tag, .ongoing-card-tag, .uploaded-card-tag, .completed-card-tag')) {
            // Label card-e age-i bosano hoye geche, tai shudhu status tag-ta add hoy (label duibar na pore)
            wrap.insertAdjacentHTML('beforeend', buildStatusTagCoreHTML(movie) || '');
        }
    }
}

// Details page khulle TMDB theke live check: DB-te tvStatus na thakle, latest season-er shesh episode
// future hole ongoing dhore nei ar badge update kore (sync script-er jonno opekkha lage na)
async function liveOngoingCheck(movie, tmdbId) {
    if (!movie || movie.tmdbType !== 'tv') return;
    const id = movie.tmdbId || tmdbId;
    if (!id || movie.ongoingOff === true || movie.ongoing === true || tvStatusMap.get(movie.id)) return;
    try {
        const info = await fetchSeasonAirInfo(id, null);
        if (!info || info.released === 0) return;
        applyTvStatus(movie.id, { seasonReleased: info.released, seasonFinal: info.finalAired, lastSeason: info.season, nextSeason: info.season, lastAir: info.lastAired || null });
        const slot = document.getElementById('modalOngoingSlot');
        if (slot && slot.isConnected && isAutoOngoing(movie)) slot.innerHTML = ongoingBadgeHTML(movie);
    } catch (e) { /* TMDB fail hole skip - ager moto thakbe */ }
}

function ongoingColumnExists() {
    return Array.isArray(allMovies) && allMovies.length > 0
        && Object.prototype.hasOwnProperty.call(allMovies[0], 'ongoing')
        && Object.prototype.hasOwnProperty.call(allMovies[0], 'ongoingSeason');
}

function linkUpdatedColumnExists() {
    return Array.isArray(allMovies) && allMovies.length > 0
        && Object.prototype.hasOwnProperty.call(allMovies[0], 'linkUpdatedAt');
}

// Download/link blocks theke shob URL ber kore (signature) - link change/add detect korar jonno
function collectAllLinkUrls(blocks) {
    const urls = new Set();
    const walk = (node) => {
        if (Array.isArray(node)) node.forEach(walk);
        else if (node && typeof node === 'object') {
            Object.keys(node).forEach(k => {
                if (k === 'link' && typeof node[k] === 'string' && node[k].trim()) urls.add(node[k].trim());
                else walk(node[k]);
            });
        }
    };
    walk(blocks);
    return [...urls];
}

function parseDownloadBlocksValue(val) {
    if (!val) return [];
    if (Array.isArray(val)) return val;
    try { return JSON.parse(val) || []; } catch (e) { return []; }
}

// Ager list-e je link chhilo na, emon link add/change (address change) hole TRUE
function hasNewLinks(oldBlocks, newBlocks) {
    const oldSet = new Set(collectAllLinkUrls(oldBlocks));
    return collectAllLinkUrls(newBlocks).some(u => !oldSet.has(u));
}
let moviesPerPage = 10; // recalculated responsively before every render - see getMoviesPerPage()
let currentFilteredMovies = [];
let sentRequests = new Set(); 

const EMAILJS_SERVICE_ID = "service_59gb31f";   
const EMAILJS_TEMPLATE_ID = "template_vpa657n"; 

const ADMIN_TRIGGER_EMAIL = "702640Shamil@admin.com";
const ADMIN_POSTER_BUCKET = "posters";
const AVATAR_BUCKET = "avatars";
const DEFAULT_AVATAR_PLACEHOLDER = "data:image/svg+xml;utf8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="76" height="76"><rect width="76" height="76" fill="#1a1c23"/><circle cx="38" cy="29" r="14" fill="#3a4457"/><path d="M12 66c4-16 18-24 26-24s22 8 26 24" fill="#3a4457"/></svg>'
);
const ADMIN_POSTER_PLACEHOLDER = "data:image/svg+xml;utf8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44"><rect width="44" height="44" rx="8" fill="#1a1c23"/><path d="M12 30l6-7 5 5 6-8 5 6" stroke="#475569" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/><circle cx="16" cy="15" r="3" fill="#475569"/></svg>'
);

// via.placeholder.com is dead/unreliable in 2026 (SSL/DNS issues) - use a local SVG instead
// so poster boxes never end up blank when there's no real poster to show.
function makePosterPlaceholder(label) {
    const safeLabel = escapeHtml(label || 'No Poster');
    return "data:image/svg+xml;utf8," + encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><path d="M55 140l25-32 22 22 27-36 23 27" stroke="#475569" stroke-width="4" fill="none" stroke-linecap="round" stroke-linejoin="round"/><circle cx="72" cy="105" r="10" fill="#475569"/><text x="100" y="230" font-family="sans-serif" font-size="14" fill="#64748b" text-anchor="middle">${safeLabel}</text></svg>`
    );
}
const POSTER_PLACEHOLDER_LOADING = makePosterPlaceholder('Loading...');
const POSTER_PLACEHOLDER_MISSING = makePosterPlaceholder('No Poster');

// OMDb (IMDb-r Amazon CDN) theke asha poster URL default-e onek choto/cropped
// size-e ashe (jemon "..._V1_SX300.jpg" ba "..._V1_UY268_CR61,0,182,268_AL_.jpg").
// TMDB match na paoa (obscure/kom-jana) movie-gulor khetre eituku-i final poster
// hishebe use hoy, tai shudhu shei few movie-r poster-i details page-e boro
// box-e stretch hoye blurry/pixelated dekhay - shob movie-r na. Amazon-er CDN-e
// URL-er size/crop token-take ekta boro fix value diye replace korle-i shei
// same original image-r onek boro/sharp version paoa jay, kono extra API call
// chara-i. Admin-er nijer deya link ba TMDB-r poster (jegula ei pattern-e na)
// eta chhuye-o dekhe na - tader jonno eta no-op.
function upgradePosterQuality(url) {
    if (!url || typeof url !== 'string') return url;
    if (url.includes('media-amazon.com') || url.includes('images-amazon.com')) {
        return url.replace(/\._V1_.*?(\.jpg|\.jpeg|\.png)(\?.*)?$/i, '._V1_FMjpg_UX1000_$1');
    }
    // Kichu purono/legacy DB record-e (ba age-r kono code version theke) TMDB poster
    // choto size-e (w92/w154/w185/w200/w300 - eigula shudhu admin-er list-view thumbnail-er
    // jonno banano, boro poster box-er jonno na) save hoye gechilo - "Auto TMDB poster"
    // hoyeo tai details page-e stretch hoye blurry dekhay. URL-er size segment-take boro
    // (w780) size diye replace korle same image-erই boro/sharp version paoa jay, kono
    // notun DB update chara-i - legacy record shoho shob khetre kaj korbe.
    if (url.includes('image.tmdb.org')) {
        return url.replace(/\/t\/p\/w\d+\//i, '/t/p/w780/');
    }
    return url;
}

// Download link/label theke quality (480p/720p/1080p/4K) khuje ber kora -
// admin-panel-e quality field na thakle (purono record) label text theke
// backward-compatible bhabe detect kore.
function extractQualityFromText(text) {
    const m = String(text || '').match(/(2160p|4k|1080p|720p|480p|360p)/i);
    return m ? m[1].toUpperCase().replace('4K', '4K') : null;
}
const QUALITY_SORT_ORDER = ['360P', '480P', '720P', '1080P', '2160P', '4K'];

// Details page-er "Quality" badge-e age shob shomoy hardcoded "720p" dekhato,
// admin 1080p link dileo. Ekhon movie-r shob download link/season item ghure
// asholeh quality(gula) ber kore dekhay (jemon "720p / 1080p"), na paile
// default "720p" dekhay.
function getMovieQualityBadge(movie) {
    const blocks = Array.isArray(movie && movie.downloadBlocks) ? movie.downloadBlocks : [];
    const found = new Set();
    blocks.forEach(sec => {
        if (Array.isArray(sec.items) && sec.items.length > 0) {
            sec.items.forEach(it => {
                const q = (it.quality && it.quality.toUpperCase()) || extractQualityFromText(`${sec.label || ''} ${it.quality || ''}`);
                if (q) found.add(q);
            });
        } else {
            const q = (sec.quality && sec.quality.toUpperCase()) || extractQualityFromText(sec.label || '');
            if (q) found.add(q);
        }
    });
    if (found.size === 0) return '720p';
    const sorted = Array.from(found).sort((a, b) => QUALITY_SORT_ORDER.indexOf(a) - QUALITY_SORT_ORDER.indexOf(b));
    return sorted.map(q => q.replace('P', 'p')).join(' / ');
}

// Details page-er ZIP contents: database-e save kora zipFiles theke button banay
let publicZipListings = [];

function buildPublicZipButtonsHTML(movie) {
    const blocks = Array.isArray(movie && movie.downloadBlocks) ? movie.downloadBlocks : [];
    const listings = [];
    blocks.forEach(sec => {
        const isSeries = Array.isArray(sec.items);
        const sources = isSeries ? sec.items : [sec];
        sources.forEach(it => {
            if (!Array.isArray(it.zipFiles) || !it.zipFiles.length) return;
            const files = it.zipFiles.map(f => ({ zip: f.zip || it.zipName || 'ZIP', name: f.name, size: Number(f.size) || 0, extras: !!f.extras }));
            const context = isSeries ? String(sec.label || '').trim().slice(0, 30) : '';
            const label = [context, String(it.quality || '').toUpperCase()].filter(Boolean).join(' · ');
            listings.push({
                kind: it.zipKind || 'zip',
                zipName: it.zipName || 'ZIP',
                zipSize: Number(it.zipSize) || 0,
                files,
                count: files.length,
                totalSize: files.reduce((sum, f) => sum + f.size, 0),
                label
            });
        });
    });
    if (!listings.length) { publicZipListings = []; return ''; }

    // Ekta-i button: sob season/quality-r ZIP ekta popup-e serial onujayi dekhano hoy
    let merged;
    if (listings.length === 1) {
        merged = listings[0];
    } else {
        // Proti season/quality-r ZIP ekta alada group (1, 2, 3...) hishebe dekhabe
        const files = [];
        listings.forEach(l => {
            // zip: group-er label (display); extraZip: asol ZIP-er nam (txt save-er key-er jonno)
            l.files.forEach(f => files.push({ zip: l.label || f.zip, name: f.name, size: f.size, extras: f.extras, extraZip: f.zip }));
        });
        merged = {
            zipName: String(movie.title || 'ZIP contents'),
            // Sob ZIP archive-er mot size (season/quality onujayi)
            zipSize: listings.reduce((sum, l) => sum + (l.zipSize || 0), 0),
            files,
            count: files.length,
            totalSize: files.reduce((sum, f) => sum + f.size, 0),
            label: ''
        };
    }
    publicZipListings = [merged];
    // Sob listing media (MKV/MP4) hole button-e "Media contents" lekha hobe, na hole "ZIP contents"
    const btnLabel = listings.every(l => l.kind === 'media') ? 'Media contents' : 'ZIP contents';
    return `<button type="button" class="zip-public-btn" title="${btnLabel}" onclick="openPublicZipContents(0)"><svg class="zip-public-icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M10 12h2v2h-2z"/><path d="M10 16h2v2h-2z"/></svg><span>${btnLabel}</span></button>`;
}

function openPublicZipContents(index) {
    const listing = publicZipListings[index];
    if (!listing) return;
    showZipListingModal(listing, null);
}

// A poster <img> can fail to load once on a "cold" first visit (DNS/TLS not
// warmed up yet, slow first connection to image.tmdb.org / OMDb's poster
// host) even though the URL is perfectly valid - a plain reload fixes it
// because the connection is warm the second time. Retrying once in-place
// covers that case automatically instead of making the user reload.
function handlePosterImgError(imgEl) {
    if (!imgEl) return;
    if (imgEl.dataset.posterRetried === '1') {
        imgEl.onerror = null;
        imgEl.src = POSTER_PLACEHOLDER_MISSING;
        return;
    }
    imgEl.dataset.posterRetried = '1';
    const originalSrc = imgEl.src;
    setTimeout(() => {
        if (imgEl.isConnected) imgEl.src = originalSrc;
    }, 800);
}

async function fetchAllMovieRows() {
    const PAGE = 1000;
    const all = [];
    for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabaseClient
            .from('movies')
            .select('*')
            .order('display_order', { ascending: true, nullsFirst: false })
            .order('id', { ascending: false })
            .range(from, from + PAGE - 1);
        if (error) return { data: null, error };
        if (!data || data.length === 0) break;
        all.push(...data);
        if (data.length < PAGE) break;
    }
    return { data: all, error: null };
}

async function fetchMoviesFromSupabase() {
    try {
        // Supabase ekbare sorbochcho 1000 row-i dey, tai pati kore sob row anhi (1000-er beshi content-o jeno baad na jay)
        const { data: movies, error } = await fetchAllMovieRows();

        if (error) {
            console.error('Error fetching movies from Supabase:', error.message);
            return;
        }

        if (movies && movies.length > 0) {
            console.log('Database Movies Loaded:', movies);

            function parseBlocksField(str) {
                if (!str) return [];
                if (Array.isArray(str)) return str;
                try {
                    const j = JSON.parse(str);
                    if (Array.isArray(j)) return j;
                } catch (e) {}

                return str.split(';;').map(part => {
                    const [label, link] = part.split('=>');
                    return {
                        label: label ? label.trim() : '',
                        link: link ? link.trim() : ''
                    };
                }).filter(b => b.label && b.link);
            }

            function parseCategoryField(val) {
                if (!val) return [];
                if (Array.isArray(val)) return val;
                try {
                    const j = JSON.parse(val);
                    if (Array.isArray(val)) return val;
                } catch (e) { /* JSON না */ }
                return String(val).split('|').map(s => normalizeCategorySlug(s)).filter(Boolean);
            }

            const parsedAll = movies.map(m => {
                const parsed = { ...m };
                parsed.downloadBlocks = parseBlocksField(parsed.downloadBlocks);
                parsed.fastServers = parseBlocksField(parsed.fastServers);
                parsed.seasonTrailers = parseBlocksField(parsed.seasonTrailers);
                parsed.watchSeasonLinks = parseBlocksField(parsed.watchSeasonLinks);
                parsed.category = parseCategoryField(parsed.category);
                return parsed;
            });

            // Split into active content and soft-deleted (recycle bin) content
            allMovies = parsedAll.filter(m => !m.deleted_at);
            allDeletedMovies = parsedAll.filter(m => !!m.deleted_at);
            moviesDataLoaded = true; hideSiteLoader(); // data সফলভাবে লোড হয়ে গেছে — এরপর থেকে "No content found" দেখানো যাবে

            // Auto-purge items that have been in the recycle bin longer than the retention period
            purgeExpiredTrash();
            updateAdminTrashBadge();
            
            const oldMoviesCount = 387;
            
            if (allMovies.length > oldMoviesCount) {
                const newMoviesCount = allMovies.length - oldMoviesCount;
                
                const recentMovies = allMovies.slice(0, newMoviesCount); 
                
                const restMovies = allMovies.slice(newMoviesCount).reverse(); 
                
                allMovies = [...recentMovies, ...restMovies];
            } else {
                allMovies = allMovies.reverse();
            }
            // Serial (display_order) দেওয়া item গুলোকে ঠিক সেই নাম্বার position-এ বসানো
            allMovies = applyManualSerialPositions(allMovies);
            // category নামের ঠিক পরে ?page= বসানো থাকে (যেমন #anime?page=2),
            // তাই hash কে category আর page — এই দুই ভাগে ভেঙে পড়া হচ্ছে
            let initialCategory = document.body.getAttribute('data-category') || 'all';
            let initialPage = 1;
            const pathRoute = readCategoryFromLocation();
            if (pathRoute) { initialCategory = pathRoute.category; initialPage = pathRoute.page; }
            // Purono "#anime" link hole sheta-o path-e niye jabe (/anime)
            const legacyRoute = readLegacyHashRoute();
            if (legacyRoute) {
                initialCategory = legacyRoute.category;
                initialPage = legacyRoute.page;
                safeSetUrl('replaceState', buildCategoryUrl(legacyRoute.category, legacyRoute.page));
            }
            switchCategory(initialCategory, initialPage);
            restoreScrollPositionOnce(); // refresh-er por age-r scroll jaiga-te phire jai
            refreshOngoingData(); // ongoing content-er episode data load kore page-er 1 no jaigay bosay
            restoreMovieModalFromUrl(); // ?movie=<id> URL-e thakle (refresh) shei details page abar khule dao

            const adminOverlayEl = document.getElementById('adminOverlay');
            if (adminOverlayEl && adminOverlayEl.style.display !== 'none') {
                if (currentAdminTab === 'dashboard') {
                    loadAdminDashboardStats();
                } else if (currentAdminTab === 'manage') {
                    const searchInput = document.getElementById('adminSearchInput');
                    renderAdminDatabaseList(searchInput ? searchInput.value.trim() : '');
                } else if (currentAdminTab === 'trailer') {
                    // Trailer/Teaser tab-o Database tab-er moto-i ekই bug-e
                    // atkato - page refresh-er shathe shathe ei tab khola thakle
                    // (mane movies data load hওয়ar AGE-i tab-ta active thakle),
                    // "Loading content..." dekhiye আটকে thakto, karon data load
                    // shesh hওয়ar por eta re-render korar kono case-i chilo na.
                    const searchInput = document.getElementById('adminTrailerSearchInput');
                    renderAdminTrailerList(searchInput ? searchInput.value.trim() : '');
                } else if (currentAdminTab === 'watch') {
                    // Watch Button tab-eও ekই bug (upore-r comment dekho).
                    const searchInput = document.getElementById('adminWatchSearchInput');
                    renderAdminWatchList(searchInput ? searchInput.value.trim() : '');
                } else if (currentAdminTab === 'server') {
                    const searchInput = document.getElementById('adminServerSearchInput');
                    renderAdminServerList(searchInput ? searchInput.value.trim() : '');
                } else if (currentAdminTab === 'posterlabel') {
                    const searchInput = document.getElementById('adminPosterLabelSearchInput');
                    renderAdminPosterLabelList(searchInput ? searchInput.value.trim() : '');
                } else if (currentAdminTab === 'original') {
                    const searchInput = document.getElementById('adminOriginalSearchInput');
                    renderAdminOriginalList(searchInput ? searchInput.value.trim() : '');
                } else if (currentAdminTab === 'banner') {
                    const searchInput = document.getElementById('adminBannerSearchInput');
                    renderAdminBannerList(searchInput ? searchInput.value.trim() : '');
                } else if (currentAdminTab === 'navigation') {
                    // Category banner list-টা allMovies-এর category tag থেকেও category বের করে,
                    // তাই movies load hওয়ার আগে Navigation tab খোলা থাকলে "No categories found"
                    // দেখায় আর data আসার পরও রিফ্রেশ হতো না — এখন movies load শেষ হলে এটাও রিফ্রেশ হবে
                    const catBannerSearchInput = document.getElementById('adminCategoryBannerSearchInput');
                    renderAdminCategoryBannerList(catBannerSearchInput ? catBannerSearchInput.value.trim() : '');
                } else if (currentAdminTab === 'trash') {
                    renderAdminTrashList();
                }
            }
        } else {
            console.warn('No movies found in database.');
            moviesDataLoaded = true; hideSiteLoader(); 
        }
    } catch (err) {
        console.error('Unexpected error loading database:', err);
    }
}

// ==================== HOME HERO BANNER FUNCTIONS ====================

let heroSlidesData = [];
let heroCurrentIndex = 0; // real/logical slide index (0..N-1) - drives the dots
let heroPos = 1;          // actual position inside the extended DOM track (clone-of-last, slide0..slideN-1, clone-of-first)
let heroAutoplayTimer = null;
let heroUserPaused = false; // user nijer hate pause korle autoplay thamo thakbe
let heroWrapTimeout = null;
let heroInitialized = false;
const heroBackdropCache = new Map();
let heroDotGroupStarts = []; // maps dot index -> starting slide index for that dot's group

function clearHeroWrapTimeout() {
    if (heroWrapTimeout) {
        clearTimeout(heroWrapTimeout);
        heroWrapTimeout = null;
        // Wrap-er snap pending thakle ekhoni real slide-e niye ashi, jate track clone/out-of-range position-e na thake
        heroPos = heroCurrentIndex + 1;
        updateHeroTrackPosition(false);
    }
}

// Pashe-er slide-er backdrop age theke load kore rakhi, jate fast slide-e black na dekhay
function preloadHeroNeighbors() {
    const N = heroSlidesData.length;
    if (!N) return;
    [heroCurrentIndex - 1, heroCurrentIndex + 1, heroCurrentIndex + 2].forEach(k => {
        const movie = heroSlidesData[((k % N) + N) % N];
        if (!movie) return;
        fetchHeroBackdrop(movie).then(r => {
            if (r && r.backdrop) { const im = new Image(); im.src = r.backdrop; }
        }).catch(() => {});
    });
}

function getFeaturedMoviesForHero() {
    if (!Array.isArray(allMovies) || allMovies.length === 0) return [];

    const manuallyFeatured = allMovies
        .filter(m => m.featured === true)
        .sort((a, b) => (a.featured_order ?? 999) - (b.featured_order ?? 999));

    if (manuallyFeatured.length > 0) return manuallyFeatured;

    return allMovies;
}

function getHeroCategoryLabel(movie) {
    if (movie.featured_category_label) return movie.featured_category_label;
    if (movie.featured_category) {
        const overrideLink = document.querySelector(`.nav-link[data-target="${movie.featured_category}"]`);
        if (overrideLink) return overrideLink.textContent.trim();
        return String(movie.featured_category).replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    }
    const cats = Array.isArray(movie.category) ? movie.category : [];
    if (!cats.length) return '';
    const link = document.querySelector(`.nav-link[data-target="${cats[0]}"]`);
    if (link) return link.textContent.trim();
    return String(cats[0]).replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

// Title-er sheshe "(2024)" ba "(2019-24)" thakle shegulo bad diye dekhay (display-only)
function stripYearSuffix(title) {
    const t = String(title || '');
    return t.replace(/\s*\(\s*\d{4}(?:\s*[-–]\s*\d{2,4})?\s*\)\s*$/, '').trim() || t;
}
// Card-er jonno year: movie.year theke 4-digit bochor, na thakle title-er shesh theke
function getCardYearLabel(movie) {
    const fromField = String(movie && movie.year != null ? movie.year : '').match(/\d{4}/);
    if (fromField) return fromField[0];
    return getYearFromTitle(movie && movie.title);
}
function getYearFromTitle(title) {
    const m = String(title || '').match(/\((\d{4}(?:-\d{2,4})?)\)\s*$/);
    return m ? m[1] : '';
}

function formatHeroDateLabel(movie, isoDate) {
    if (isoDate) {
        const d = new Date(isoDate);
        if (!isNaN(d.getTime())) return d.toLocaleString('en-US', { month: 'short', year: 'numeric' });
    }
    if (movie.year) return String(movie.year);
    return getYearFromTitle(movie.title);
}

async function fetchHeroBackdrop(movie) {
    const cacheKey = movie && (movie.id != null ? `id:${movie.id}` : `title:${(movie.searchName || movie.title || '').toLowerCase()}`);
    if (cacheKey && heroBackdropCache.has(cacheKey)) return heroBackdropCache.get(cacheKey);

    const promise = (async () => {
        if (movie.featured_image) return { backdrop: movie.featured_image, releaseDate: null };
        if (!TMDB_API_KEY) return { backdrop: movie.poster || null, releaseDate: null };
        try {
            let mediaType = movie.tmdbType || 'movie';
            let matchId = movie.tmdbId || null;
            const cleanImdbId = extractImdbId(movie.imdbId);

            if (!matchId && cleanImdbId) {
                const findRes = await fetchWithTimeout(`${TMDB_BASE_URL}/find/${cleanImdbId}?api_key=${TMDB_API_KEY}&external_source=imdb_id`, {}, 6000);
                if (findRes.ok) {
                    const findData = await findRes.json();
                    if (findData.movie_results && findData.movie_results.length > 0) {
                        matchId = findData.movie_results[0].id; mediaType = 'movie';
                    } else if (findData.tv_results && findData.tv_results.length > 0) {
                        matchId = findData.tv_results[0].id; mediaType = 'tv';
                    }
                }
            }

            if (!matchId && (movie.title || movie.searchName)) {
                const cleanQuery = (movie.searchName || movie.title).replace(/\s*\([\d\-]+\)/g, '').trim();
                const searchRes = await fetchWithTimeout(`${TMDB_BASE_URL}/search/multi?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(cleanQuery)}`, {}, 6000);
                if (searchRes.ok) {
                    const searchData = await searchRes.json();
                    const match = searchData?.results?.find(item => item.media_type === 'movie' || item.media_type === 'tv') || searchData?.results?.[0];
                    if (match) { matchId = match.id; mediaType = match.media_type === 'tv' ? 'tv' : 'movie'; }
                }
            }

            if (!matchId) return { backdrop: movie.poster || null, releaseDate: null };

            const detailRes = await fetchWithTimeout(`${TMDB_BASE_URL}/${mediaType}/${matchId}?api_key=${TMDB_API_KEY}`, {}, 6000);
            if (!detailRes.ok) return { backdrop: movie.poster || null, releaseDate: null };
            const detailData = await detailRes.json();

            return {
                backdrop: detailData.backdrop_path ? `https://image.tmdb.org/t/p/w1280${detailData.backdrop_path}` : (movie.poster || null),
                releaseDate: detailData.release_date || detailData.first_air_date || null
            };
        } catch (e) {
            return { backdrop: movie.poster || null, releaseDate: null };
        }
    })();

    if (cacheKey) heroBackdropCache.set(cacheKey, promise);
    return promise;
}

function renderHeroSlides() {
    const heroSection = document.getElementById('heroBanner');
    const track = document.getElementById('heroTrack');
    const dotsWrap = document.getElementById('heroDots');
    if (!heroSection || !track || !dotsWrap) return;

    stopHeroAutoplay();
    clearHeroWrapTimeout();
    heroSlidesData = getFeaturedMoviesForHero();

    if (heroSlidesData.length === 0) {
        heroSection.style.display = 'none';
        track.innerHTML = '';
        dotsWrap.innerHTML = '';
        return;
    }

    heroCurrentIndex = 0;
    heroPos = 1; 
    track.innerHTML = '';
    dotsWrap.innerHTML = '';

    const N = heroSlidesData.length;

    function buildSlideEl(movie, i, idSuffix) {
        const catLabel = getHeroCategoryLabel(movie);
        const catSlug = movie.featured_category || (Array.isArray(movie.category) && movie.category.length ? movie.category[0] : '');
        const fullTitle = movie.title || '';
        const cleanTitle = fullTitle.replace(/\s*\([\d\-]+\)\s*$/, '').trim() || fullTitle;
        const isClone = idSuffix != null;
        const domId = isClone ? idSuffix : i;
        const slide = document.createElement('div');
        slide.className = 'hero-slide';
        if (isClone) slide.setAttribute('aria-hidden', 'true');
        slide.innerHTML = `
            <div class="hero-slide-bg" id="heroBg-${domId}" style="background-image:url('${upgradePosterQuality(movie.poster) || POSTER_PLACEHOLDER_LOADING}')"></div>
            <div class="hero-slide-shade"></div>
            <div class="hero-slide-top">
                <span class="hero-badge hero-badge-featured">Featured</span>
                ${catLabel ? `<span class="hero-badge hero-badge-cat" id="heroCat-${domId}">${catLabel}</span>` : ''}
            </div>
            <div class="hero-slide-info">
                <h2 class="hero-slide-title" id="heroTitle-${domId}">${cleanTitle}</h2>
                <p class="hero-slide-subtitle">${fullTitle}</p>
                <div class="hero-slide-meta-row">
                    <span class="hero-meta-hd">HD</span>
                    <span class="hero-meta-date" id="heroDate-${domId}">${movie.year ? movie.year : getYearFromTitle(fullTitle)}</span>
                </div>
                <button type="button" class="hero-watch-btn" id="heroWatchBtn-${domId}" ${isClone ? 'tabindex="-1"' : ''}>▶ Watch Now</button>
            </div>
        `;
        const watchBtn = slide.querySelector(`#heroWatchBtn-${domId}`);
        if (watchBtn) watchBtn.addEventListener('click', () => openMovieModal(heroSlidesData[i]));

        const titleEl = slide.querySelector(`#heroTitle-${domId}`);
        if (titleEl) titleEl.addEventListener('click', () => openMovieModal(heroSlidesData[i]));

        const catEl = slide.querySelector(`#heroCat-${domId}`);
        if (catEl && catSlug) {
            catEl.addEventListener('click', (e) => {
                e.stopPropagation();
                switchCategory(catSlug);
                window.scrollTo({ top: 0, behavior: 'smooth' });
            });
        }

        return slide;
    }

    track.appendChild(buildSlideEl(heroSlidesData[N - 1], N - 1, 'cloneLast'));

    heroSlidesData.forEach((movie, i) => {
        track.appendChild(buildSlideEl(movie, i));
    });

    track.appendChild(buildSlideEl(heroSlidesData[0], 0, 'cloneFirst'));

    // Dots are capped at MAX_HERO_DOTS regardless of how many slides exist.
    // When there are more slides than dots, each dot represents a group of
    // slides spread evenly across the total, and the active dot is derived
    // from whichever group the current slide falls into.
    const MAX_HERO_DOTS = 8;
    const dotCount = Math.min(N, MAX_HERO_DOTS);
    heroDotGroupStarts = Array.from({ length: dotCount }, (_, d) => Math.floor((d * N) / dotCount));

    for (let d = 0; d < dotCount; d++) {
        const startIndex = heroDotGroupStarts[d];
        const dot = document.createElement('button');
        dot.type = 'button';
        dot.className = 'hero-dot' + (d === 0 ? ' active' : '');
        dot.setAttribute('aria-label', `Slide group ${d + 1}`);
        dot.addEventListener('click', () => goToHeroSlide(startIndex));
        dotsWrap.appendChild(dot);
    }

    const counterEl = document.getElementById('heroSlideCounter');
    if (counterEl) {
        if (N > MAX_HERO_DOTS) {
            counterEl.style.display = '';
            counterEl.textContent = `1 / ${N}`;
        } else {
            counterEl.style.display = 'none';
        }
    }

    heroSection.style.display = '';
    updateHeroTrackPosition(false);
    startHeroAutoplay();

    heroSlidesData.forEach((movie, i) => {
        fetchHeroBackdrop(movie).then(data => {
            const targetIds = [i];
            if (i === 0) targetIds.push('cloneFirst');
            if (i === N - 1) targetIds.push('cloneLast');
            targetIds.forEach(id => {
                const bgEl = document.getElementById(`heroBg-${id}`);
                if (bgEl && data && data.backdrop) bgEl.style.backgroundImage = `url('${upgradePosterQuality(data.backdrop)}')`;
                const dateEl = document.getElementById(`heroDate-${id}`);
                if (dateEl) {
                    const label = formatHeroDateLabel(movie, data && data.releaseDate);
                    dateEl.textContent = label ? `${label}` : '';
                }
            });
        });
    });
}

function updateHeroTrackPosition(animate = true) {
    const track = document.getElementById('heroTrack');
    if (!track) return;
    preloadHeroNeighbors();
    track.style.transition = animate ? 'transform 0.6s cubic-bezier(.4,0,.2,1)' : 'none';
    track.style.transform = `translate3d(-${heroPos * 100}%, 0, 0)`;

    // Determine which dot's group the current slide belongs to (last group
    // whose start index is <= heroCurrentIndex).
    let activeDotIndex = 0;
    for (let d = 0; d < heroDotGroupStarts.length; d++) {
        if (heroDotGroupStarts[d] <= heroCurrentIndex) activeDotIndex = d;
        else break;
    }
    document.querySelectorAll('#heroDots .hero-dot').forEach((d, i) => d.classList.toggle('active', i === activeDotIndex));

    const counterEl = document.getElementById('heroSlideCounter');
    if (counterEl && counterEl.style.display !== 'none') {
        counterEl.textContent = `${heroCurrentIndex + 1} / ${heroSlidesData.length}`;
    }
    syncHeroCtl();
}

// Top-left pill: "5 / 9" + pause/play button
function syncHeroCtl() {
    const ctl = document.getElementById('heroCtl');
    if (!ctl) return;
    const N = heroSlidesData.length;
    ctl.style.display = N > 1 ? '' : 'none';
    const countEl = document.getElementById('heroCtlCount');
    if (countEl) countEl.textContent = `${heroCurrentIndex + 1} / ${N}`;
    const btn = document.getElementById('heroPlayPauseBtn');
    // Icon shudhu state bodole bodlabe: prottek drag/mouseup-e DOM bodlale click hariye jay
    const wantState = heroUserPaused ? 'play' : 'pause';
    if (btn && btn.dataset.state !== wantState) {
        btn.dataset.state = wantState;
        // SVG icon: text-er glyph-er jonno ektu off-centre hoy na
        btn.innerHTML = heroUserPaused
            ? '<svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path d="M2.5 1.2 L8.6 5 L2.5 8.8 Z" fill="currentColor"/></svg>'
            : '<svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><rect x="2" y="1.5" width="2.2" height="7" rx=".5" fill="currentColor"/><rect x="5.8" y="1.5" width="2.2" height="7" rx=".5" fill="currentColor"/></svg>';
        btn.setAttribute('aria-label', heroUserPaused ? 'Play slideshow' : 'Pause slideshow');
        btn.title = heroUserPaused ? 'Play' : 'Pause';
    }
}

function toggleHeroPlayPause() {
    heroUserPaused = !heroUserPaused;
    if (heroUserPaused) stopHeroAutoplay();
    else { stopHeroAutoplay(); heroAutoplayTimer = setInterval(heroGoNext, 6000); }
    syncHeroCtl();
}

function goToHeroSlide(i) {
    if (!heroSlidesData.length) return;
    clearHeroWrapTimeout();
    heroCurrentIndex = ((i % heroSlidesData.length) + heroSlidesData.length) % heroSlidesData.length;
    heroPos = heroCurrentIndex + 1;
    updateHeroTrackPosition(true);
    startHeroAutoplay();
}

function heroGoNext() {
    if (!heroSlidesData.length) return;
    clearHeroWrapTimeout();
    const N = heroSlidesData.length;
    if (heroCurrentIndex === N - 1) {
        heroPos = N + 1; // clone-first এর position
        heroCurrentIndex = 0;
        updateHeroTrackPosition(true);
        heroWrapTimeout = setTimeout(() => {
            heroPos = 1; 
            updateHeroTrackPosition(false); // no animation - clone আর আসল slide0 দেখতে same
        }, 620);
    } else {
        heroCurrentIndex += 1;
        heroPos += 1;
        updateHeroTrackPosition(true);
    }
    startHeroAutoplay();
}

function heroGoPrev() {
    if (!heroSlidesData.length) return;
    clearHeroWrapTimeout();
    const N = heroSlidesData.length;
    if (heroCurrentIndex === 0) {
        heroPos = 0; // clone-last এর position
        heroCurrentIndex = N - 1;
        updateHeroTrackPosition(true);
        heroWrapTimeout = setTimeout(() => {
            heroPos = N; // আসল শেষ slide
            updateHeroTrackPosition(false);
        }, 620);
    } else {
        heroCurrentIndex -= 1;
        heroPos -= 1;
        updateHeroTrackPosition(true);
    }
    startHeroAutoplay();
}

function startHeroAutoplay() {
    stopHeroAutoplay();
    if (heroSlidesData.length <= 1) return;
    if (heroUserPaused) return; // user pause korle abar chalu hobe na
    heroAutoplayTimer = setInterval(heroGoNext, 6000);
}
function stopHeroAutoplay() {
    if (heroAutoplayTimer) { clearInterval(heroAutoplayTimer); heroAutoplayTimer = null; }
}

// শুধু একবারই button click/swipe listener বসানো হয় - প্রতিটা slide re-render এ না
function setupHeroBannerControls() {
    if (heroInitialized) return;
    heroInitialized = true;

    const heroSection = document.getElementById('heroBanner');
    const prevBtn = document.getElementById('heroPrevBtn');
    const nextBtn = document.getElementById('heroNextBtn');
    if (prevBtn) prevBtn.addEventListener('click', heroGoPrev);
    if (nextBtn) nextBtn.addEventListener('click', heroGoNext);
    const ppBtn = document.getElementById('heroPlayPauseBtn');
    if (ppBtn) ppBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleHeroPlayPause(); });
    if (!heroSection) return;

    heroSection.addEventListener('mouseenter', stopHeroAutoplay);
    heroSection.addEventListener('mouseleave', startHeroAutoplay);

    let touchStartX = 0, touchDeltaX = 0, isTouching = false, touchSectionWidth = 0;
    let dragRafId = null;
    const track = document.getElementById('heroTrack');

    function applyDragTransform(deltaX, sectionWidth) {
        if (dragRafId) return;
        dragRafId = requestAnimationFrame(() => {
            dragRafId = null;
            if (!track) return;
            const percent = (deltaX / sectionWidth) * 100;
            track.style.transform = `translate3d(calc(-${heroPos * 100}% + ${percent}%), 0, 0)`;
        });
    }

    heroSection.addEventListener('touchstart', (e) => {
        isTouching = true; touchDeltaX = 0;
        touchStartX = e.touches[0].clientX;
        touchSectionWidth = heroSection.offsetWidth;
        stopHeroAutoplay();
        clearHeroWrapTimeout();
        if (track) { track.style.transition = 'none'; track.style.willChange = 'transform'; }
    }, { passive: true });
    heroSection.addEventListener('touchmove', (e) => {
        if (!isTouching || !track) return;
        touchDeltaX = e.touches[0].clientX - touchStartX;
        applyDragTransform(touchDeltaX, touchSectionWidth);
    }, { passive: true });
    heroSection.addEventListener('touchend', () => {
        if (!isTouching) return;
        isTouching = false;
        if (dragRafId) { cancelAnimationFrame(dragRafId); dragRafId = null; }
        if (track) track.style.willChange = '';
        if (Math.abs(touchDeltaX) > 40) {
            touchDeltaX < 0 ? heroGoNext() : heroGoPrev();
        } else {
            updateHeroTrackPosition(true); 
            startHeroAutoplay();
        }
        touchDeltaX = 0;
    });

    const heroViewportEl = heroSection.querySelector('.hero-viewport');
    let mouseStartX = 0, mouseDeltaX = 0, isMouseDragging = false, mouseSectionWidth = 0;
    heroSection.addEventListener('mousedown', (e) => {
        isMouseDragging = true; mouseDeltaX = 0;
        mouseStartX = e.clientX;
        mouseSectionWidth = heroSection.offsetWidth;
        stopHeroAutoplay();
        clearHeroWrapTimeout();
        if (track) { track.style.transition = 'none'; track.style.willChange = 'transform'; }
        if (heroViewportEl) heroViewportEl.style.cursor = 'grabbing';
        e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
        if (!isMouseDragging || !track) return;
        mouseDeltaX = e.clientX - mouseStartX;
        applyDragTransform(mouseDeltaX, mouseSectionWidth);
    });
    window.addEventListener('mouseup', () => {
        if (!isMouseDragging) return;
        isMouseDragging = false;
        if (dragRafId) { cancelAnimationFrame(dragRafId); dragRafId = null; }
        if (track) track.style.willChange = '';
        if (heroViewportEl) heroViewportEl.style.cursor = '';
        if (Math.abs(mouseDeltaX) > 40) {
            mouseDeltaX < 0 ? heroGoNext() : heroGoPrev();
        } else {
            updateHeroTrackPosition(true);
            startHeroAutoplay();
        }
        mouseDeltaX = 0;
    });
}

function updateHeroVisibilityForSearch(hasQuery) {
    const heroSection = document.getElementById('heroBanner');
    if (!heroSection) return;

    if (hasQuery) {
        heroSection.style.display = 'none';
        stopHeroAutoplay();
        return;
    }

    const currentCategory = document.body.getAttribute('data-category') || 'all';
    updateHeroVisibilityForCategory(currentCategory);
}

function updateHeroVisibilityForCategory(category) {
    const heroSection = document.getElementById('heroBanner');
    if (!heroSection) return;

    if (category !== 'all') {
        heroSection.style.display = 'none';
        stopHeroAutoplay();
    } else if (heroSlidesData.length === 0) {
        renderHeroSlides();
    } else {
        heroSection.style.display = '';
        startHeroAutoplay();
    }
}

// ==================== HELPER FUNCTIONS ====================

async function fetchWithTimeout(url, options = {}, timeout = 2500) {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeout);
    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        clearTimeout(id);
        return response;
    } catch (error) {
        clearTimeout(id);
        throw error;
    }
}

async function runWithConcurrencyLimit(items, limit, worker) {
    let cursor = 0;
    const workerCount = Math.min(limit, items.length);
    const runners = new Array(workerCount).fill(0).map(async () => {
        while (cursor < items.length) {
            const currentIndex = cursor++;
            try {
                await worker(items[currentIndex], currentIndex);
            } catch (e) {
                console.error("Card detail fetch error:", e);
            }
        }
    });
    await Promise.all(runners);
}

function extractImdbId(input) {
    if (!input) return null;
    const match = String(input).match(/tt\d+/);
    return match ? match[0] : null;
}

function formatCurrency(amount) {
    if (!amount || amount === 0 || amount === "0" || amount === "N/A") return "N/A";
    const num = parseFloat(amount);
    if (isNaN(num) || num <= 0) return "N/A";

    if (num >= 1000000000) return `$${(num / 1000000000).toFixed(1).replace(/\.0$/, '')}B`;
    if (num >= 1000000) return `$${(num / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
    if (num >= 1000) return `$${(num / 1000).toFixed(1).replace(/\.0$/, '')}k`;
    return `$${num}`;
}

function convertRuntimeToHours(runtimeStr) {
    if (!runtimeStr || runtimeStr === "N/A") return "N/A";
    const minutes = parseInt(runtimeStr, 10);
    if (isNaN(minutes)) return runtimeStr;
    
    const hrs = Math.floor(minutes / 60);
    const mins = minutes % 60;

    if (hrs > 0 && mins > 0) return `${hrs}h ${mins}m`;
    if (hrs > 0) return `${hrs}h`;
    return `${mins}m`;
}

function formatViewCount(num) {
    const n = Number(num) || 0;
    if (n < 1000) return `${n} views`;
    if (n < 1000000) return `${(n / 1000).toFixed(1)}K views`;
    let m = (n / 1000000).toFixed(1);
    if (m.endsWith('.0')) m = m.slice(0, -2);
    return `${m}M views`;
}

function formatTimeAgo(dateStr) {
    if (!dateStr) return '';
    const then = new Date(dateStr).getTime();
    if (isNaN(then)) return '';

    const diffSec = Math.floor((Date.now() - then) / 1000);
    if (diffSec < 60) return 'Just now';

    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} min ago`;

    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr} hr ago`;

    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 7) return `${diffDay} day ago`;

    const diffWeek = Math.floor(diffDay / 7);
    if (diffWeek < 4) return `${diffWeek} week ago`;

    return new Date(dateStr).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

let currentModalMovie = null;

// ==================== COMMENTS: STATE ====================
let commentsCurrentMovieId = null;
let commentsSortMode = 'newest';   // 'newest' | 'top'

async function incrementMovieViews(movie) {
    if (!movie || movie.id === undefined || movie.id === null) return;

    const newViews = (Number(movie.views) || 0) + 1;
    movie.views = newViews; 

    const viewsEl = document.getElementById('modalViewsVal');
    if (viewsEl) viewsEl.textContent = formatViewCount(newViews);

    try {
        const { error } = await supabaseClient
            .from('movies')
            .update({ views: newViews })
            .eq('id', movie.id);
        if (error) console.error('Error updating views:', error.message);
    } catch (err) {
        console.error('Unexpected error updating views:', err);
    }
}

function closeNotice() { 
    const banner = document.getElementById('noticeBanner');
    if (banner) banner.style.display = 'none'; 
}

function closeMovieModal() {
    document.getElementById('movieModalOverlay').style.display = 'none';
    document.body.classList.remove('modal-open');
    commentsCurrentMovieId = null;
    stopModalTrailerPlayback();
    clearMovieModalUrlParam(); // URL theke ?movie= sorie dao, nahole porer refresh-e abar ei details page-i khule jabe
}

// ---------- Details page (movie modal) refresh persistence ----------
// Dashboard/Auth page-er jeta age-theke-i ache (?dashboard=1, ?auth=signin
// URL-e rekhe refresh-eo shei page-e thaka), thik shei-i pattern-e - kono
// content-er "Details" (Watch/Download) modal khola thakle URL-e
// "?movie=<id>" jure deya hoy, jate কেউ page REFRESH korleo shei details
// page-i thake, home-e ferot chole na jay. Modal bondho korle (closeMovieModal)
// ei param URL theke sorie deya hoy.
// URL format: https://bottmovies-zone.vercel.app/movie/<movie-name>
//             https://bottmovies-zone.vercel.app/series/<series-name>
// (movie na paile purono "?movie=<id>" format-o kaj kore - backward compatible)
function movieUrlBaseSlug(title) {
    return String(title || '')
        .toLowerCase()
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}
// Ekই naam-er ekadhik content thakle "-<id>" jog kore alada kore deya hoy
// Anime category-r content hole URL-e "anime" thakbe (series/movie na)
function isAnimeMovie(movie) {
    const cats = Array.isArray(movie.category)
        ? movie.category
        : (movie.category ? String(movie.category).split('|') : []);
    return cats.some(c => {
        const slug = String(c || '').trim().toLowerCase();
        return slug === 'anime' || slug.startsWith('anime-');
    });
}
function getMovieUrlPath(movie) {
    const list = Array.isArray(allMovies) ? allMovies : [];
    const base = movieUrlBaseSlug(stripYearSuffix(movie.title)) || String(movie.id);
    const dup = list.some(m => String(m.id) !== String(movie.id) && movieUrlBaseSlug(stripYearSuffix(m.title)) === base);
    let kind = 'movie';
    if (isAnimeMovie(movie)) kind = 'anime';
    else if (movie.tmdbType === 'tv') kind = 'series';
    return { kind, slug: dup ? `${base}-${movie.id}` : base };
}
function findMovieByUrlSlug(slug) {
    const list = Array.isArray(allMovies) ? allMovies : [];
    return list.find(m => getMovieUrlPath(m).slug === slug) || null;
}
// ---------- Path-based category routing: /, /anime, /english-movies?page=2 ----------
// Browser URL bodlanor safe wrapper. file:// (local-e index.html kholle) pathname bodlanо jay na,
// tai sheshane URL bodlano skip hoy - nahole SecurityError-e switchCategory-r baki kaj (grid render) thame.
function safeSetUrl(method, url) {
    if (window.location.protocol === 'file:') return;
    try { history[method](null, '', url); } catch (e) { console.warn('URL update skipped:', e && e.message); }
}

function categoryBasePath(category) {
    return (!category || category === 'all') ? '/' : '/' + encodeURIComponent(category);
}
// Category + page URL banay. Onno query param (dashboard/auth) thakle rakhe.
function buildCategoryUrl(category, page) {
    const params = new URLSearchParams(window.location.search);
    params.delete('page');
    if (page > 1) params.set('page', String(page));
    const qs = params.toString();
    return categoryBasePath(category) + (qs ? '?' + qs : '');
}
// URL theke category/page pora. Movie details path hole null.
function readCategoryFromLocation() {
    // file:// (local index.html) hole file-er folder path-ke category bhabe na
    if (window.location.protocol === 'file:') return { category: 'all', page: 1 };
    if (isMoviePathname(window.location.pathname)) return null;
    const seg = window.location.pathname.split('/').filter(Boolean);
    let category = seg.length ? decodeURIComponent(seg[0]) : 'all';
    if (/\.html$/i.test(category)) category = 'all';
    const p = parseInt(new URLSearchParams(window.location.search).get('page'), 10);
    return { category, page: p > 0 ? p : 1 };
}
// Purono "#anime?page=2" format theke category/page (shudhu valid category hole)
function readLegacyHashRoute() {
    const raw = window.location.hash.replace('#', '');
    if (!raw) return null;
    const qIndex = raw.indexOf('?');
    const category = qIndex === -1 ? raw : raw.substring(0, qIndex);
    if (!category) return null;
    const isKnown = category === 'all' || category === 'home' || !!document.querySelector(`.nav-link[data-target="${category}"]`);
    if (!isKnown) return null;
    let page = 1;
    if (qIndex !== -1) {
        const p = parseInt(new URLSearchParams(raw.substring(qIndex + 1)).get('page'), 10);
        if (p > 0) page = p;
    }
    return { category: category === 'home' ? 'all' : category, page };
}

function isMoviePathname(pathname) {
    return /^\/(movie|series|anime)\/[^/]+\/?$/.test(pathname);
}

function setMovieModalUrlParam(movie) {
    if (!movie || movie.id == null) return;
    const { kind, slug } = getMovieUrlPath(movie);
    const target = `/${kind}/${slug}`;
    const params = new URLSearchParams(window.location.search);
    params.delete('movie');
    // Movie details modal ar dashboard/auth page - dutoi ekshathe URL-e rakha
    // hoy na (ekbar-e ekta-i "full page overlay" active thaka uchit).
    params.delete('dashboard');
    params.delete('auth');
    const qs = params.toString();
    const newUrl = target + (qs ? '?' + qs : ''); // hash (#anime) URL-e rakha hoy na
    if (window.location.pathname + window.location.search === newUrl) return;
    safeSetUrl('replaceState', newUrl);
}
function clearMovieModalUrlParam() {
    const params = new URLSearchParams(window.location.search);
    const onMoviePath = isMoviePathname(window.location.pathname);
    if (!onMoviePath && !params.has('movie')) return;
    params.delete('movie');
    const basePath = onMoviePath ? '/' : window.location.pathname;
    const qs = params.toString();
    const newUrl = basePath + (qs ? '?' + qs : '');
    safeSetUrl('replaceState', newUrl);
}
// Movies data load hওয়ার পর ekbar call kora hoy (fetchMoviesFromSupabase theke) -
// URL-e "?movie=<id>" thakle (age kono details page khola obosthay refresh
// kora hoyeche), shei content-take khuje ber kore automatic-bhabe details
// modal-ta abar khule dey.
function restoreMovieModalFromUrl() {
    try {
        if (isMoviePathname(window.location.pathname)) {
            const slug = decodeURIComponent(window.location.pathname.split('/').filter(Boolean)[1] || '');
            const foundByPath = findMovieByUrlSlug(slug);
            if (foundByPath) openMovieModal(foundByPath);
            else clearMovieModalUrlParam();
            return;
        }
        const params = new URLSearchParams(window.location.search);
        const movieIdParam = params.get('movie');
        if (!movieIdParam) return;
        const source = Array.isArray(allMovies) ? allMovies : [];
        const found = source.find(m => String(m.id) === String(movieIdParam));
        if (found) {
            openMovieModal(found);
        } else {
            // Content-ta khuje na paile (delete hoye geche, ba bhul id) - URL-e
            // atkano bhul "?movie=" thakle porer refresh-eo abar try korte
            // thakbe, tai eikhaneই sorie dewa hoy.
            clearMovieModalUrlParam();
        }
    } catch (e) {
        console.error('Restore movie modal from URL error:', e);
    }
}

// Modal-e kono video (Trailer-er YouTube iframe OTHOBA "Online Watch"
// box-er iframe) play hocche emon obosthay modal close korle - age shudhu
// Trailer-er iframe-i remove kora hoto, Watch box-er iframe-ta thekei
// jeto, fole modal bondho kora shotteo background-e shobdo/video chalu
// thakto. Ekhon overlay-r bhitorer shob "trailer-video-wrap" (Trailer +
// Watch, dutoi ekই class use kore) remove kora hoy, jate kono obosthateই
// modal bondho korar por r kono video/audio background-e na baje.
function stopModalTrailerPlayback() {
    const overlay = document.getElementById('movieModalOverlay');
    if (!overlay) return;
    overlay.querySelectorAll('.trailer-video-wrap, .watch-player-toolbar').forEach(el => el.remove());
}

// Kono kono khetre trailerKey resolve hoy (tai trailer-box render hoye jay),
// kintu shei YouTube video-ta আসলে thake na (delete/private/invalid id) -
// tokhon img.youtube.com thumbnail hishebe ekটা fixed 120x90 "no thumbnail"
// placeholder pathay (normal thumbnail onek boro hoy, jemon maxresdefault
// 1280x720 ba hqdefault 480x360).
// Amra "maxresdefault" (shobcheye high-quality HD thumbnail) age try kori -
// kintu shob purono/choto video-r jonno YouTube eta generate kore na, tokhon
// oi 120x90 placeholder ashe (video-ta bhanga na, shudhu HD thumbnail-i nei) -
// tokhon "hqdefault"-e (shob video-teই thake) fallback kora hoy. Duitai
// (maxres ar hq) fail korle - mane video-ta আসলেই bhanga/delete/private -
// tokhon pura .trailer-box-take hide kore dei, jate user ekta "load hocche na"
// emon khali/bhanga trailer box r dekhbe na.
function handleTrailerThumbLoad(imgEl) {
    if (imgEl.naturalWidth === 120 && imgEl.naturalHeight === 90) {
        if (imgEl.dataset.thumbTier === 'maxres' && imgEl.dataset.ytid) {
            imgEl.dataset.thumbTier = 'hq';
            imgEl.src = `https://img.youtube.com/vi/${encodeURIComponent(imgEl.dataset.ytid)}/hqdefault.jpg`;
            return;
        }
        hideBrokenTrailerBox(imgEl);
    }
}
function handleTrailerThumbError(imgEl) {
    // Shadharonoto img.youtube.com kokhono real error/404 dey na (maxresdefault
    // na thakleo 120x90 placeholder-i pathay, tai eta onload-e-i handle hoy) -
    // kintu kono network issue-e sotti error hole-o age hq-e try na kore direct
    // hide na kore, ekbar hq fallback try kora hocche safety hishebe.
    if (imgEl.dataset.thumbTier === 'maxres' && imgEl.dataset.ytid) {
        imgEl.dataset.thumbTier = 'hq';
        imgEl.src = `https://img.youtube.com/vi/${encodeURIComponent(imgEl.dataset.ytid)}/hqdefault.jpg`;
        return;
    }
    hideBrokenTrailerBox(imgEl);
}
function hideBrokenTrailerBox(imgEl) {
    const box = imgEl.closest('.trailer-box');
    if (!box) return;
    // Season dropdown thakle (series) pura box remove korle dropdown-o hariye jay, tai
    // box-ta rekhe shudhu body-te "Coming Soon" dekhai - user onno season select korte parbe.
    const seasonSelect = box.querySelector('.trailer-season-select');
    const bodyEl = box.querySelector('#trailerBoxBody');
    if (seasonSelect && bodyEl) {
        // Thumbnail 404 mane video-ta nei - ID-ta dead hisebe mark kore, ekbar notun kore khujbo
        markDeadYoutubeKey(imgEl.dataset.ytid || box.getAttribute('data-ytid'));
        if (box.dataset.recovered !== '1') {
            box.dataset.recovered = '1';
            changeModalTrailerSeason(seasonSelect, true);
            return;
        }
        bodyEl.innerHTML = buildTrailerComingSoonHTML(`Season ${seasonSelect.value} trailer not added yet`, buildSeasonTrailerSearchQuery(currentModalMovie && currentModalMovie.title, seasonSelect.value));
        box.setAttribute('data-ytid', '');
        return;
    }
    box.remove();
}

function copyDownloadLink(linkId, btnElement) {
    const linkElement = document.getElementById(linkId);
    if (linkElement && linkElement.href) {
        incrementMovieViews(currentModalMovie); // লিংক কপি করলে ভিউ কাউন্ট বাড়বে

        const headerEl = linkElement.closest('.season-box-item')?.querySelector('.season-box-header');
        const linkLabel = headerEl?.dataset.label || '';
        logDownloadHistory(currentModalMovie, linkLabel);

        navigator.clipboard.writeText(linkElement.href).then(() => {
            const originalText = btnElement.innerText;
            btnElement.innerText = 'Copied!';
            btnElement.style.borderColor = '#8bc34a';
            btnElement.style.color = '#8bc34a';
            setTimeout(() => {
                btnElement.innerText = originalText;
                btnElement.style.borderColor = '';
                btnElement.style.color = '';
            }, 2000);
        }).catch(err => console.error('Failed to copy: ', err));
    }
}

// ==================== BROKEN LINK ALERTS ====================
// The admin panel's 🔔 Alerts tab is fed by a best-effort background check
// (autoCheckDownloadLinks below), which only catches links whose domain/server
// is completely unreachable. Browsers cannot read the response of a cross-origin
// Terabox page (CORS), so this CANNOT detect "file removed, page still loads".
// Visitors now report that kind of dead link through the dedicated
// report-broken-links.html comment page instead of an in-modal button.

async function flagAutoCheckAlert(movie, label, link) {
    try {
        const { data: existing } = await supabaseClient
            .from('link_alerts')
            .select('id')
            .eq('movie_id', movie.id)
            .eq('link_url', link)
            .eq('status', 'open')
            .limit(1);
        if (existing && existing.length > 0) return; // already flagged — don't duplicate

        await supabaseClient.from('link_alerts').insert([{
            movie_id: movie.id,
            movie_title: movie.title || '',
            link_label: label,
            link_url: link,
            source: 'auto_check',
            status: 'open'
        }]);
    } catch (err) {
        console.error('Auto-check alert insert failed:', err);
    }
}

// Best-effort automatic check — runs at most once per movie per browser per day.
// It can only detect a link whose domain is completely dead (DNS/connection failure);
// it cannot see whether a Terabox share itself was removed, since cross-origin responses
// are opaque to the browser (CORS). Real "content deleted on Terabox" detection relies on
// visitor reports posted through report-broken-links.html.
async function autoCheckDownloadLinks(movie) {
    if (!movie || !movie.id || !Array.isArray(movie.downloadBlocks)) return;

    const throttleKey = `bottmovies_autocheck_${movie.id}`;
    const lastCheck = Number(localStorage.getItem(throttleKey) || 0);
    if (Date.now() - lastCheck < 24 * 60 * 60 * 1000) return;
    localStorage.setItem(throttleKey, String(Date.now()));

    const linkItems = [];
    movie.downloadBlocks.forEach(sec => {
        if (Array.isArray(sec.items) && sec.items.length > 0) {
            sec.items.forEach(it => { if (it.link) linkItems.push({ label: sec.label || 'Episode', link: it.link }); });
        } else if (sec.link) {
            linkItems.push({ label: sec.label || 'Download Link', link: sec.link });
        }
    });

    for (const item of linkItems) {
        try {
            await fetchWithTimeout(item.link, { mode: 'no-cors', method: 'HEAD' }, 6000);
        } catch (err) {
            flagAutoCheckAlert(movie, item.label, item.link);
        }
    }
}

// ==================== API DETAILS FETCHING ====================

async function getFullTMDBDetails(movie) {
    // একই মুভির জন্য বারবার TMDB কল না করে ক্যাশ করে রাখা হয় - না হলে
    // search box এ প্রতিটা key press এ grid re-render হয় আর প্রতিটা card
    // এর জন্য আবার নতুন করে fetch শুরু হয়, স্লো মোবাইল কানেকশনে এটা
    // request জ্যাম তৈরি করে ফেলে (তখন মুভি খুললেও poster/rating "N/A"
    // দেখায়, কারণ ততক্ষণে network এ ভিড় জমে থাকে বা rate-limit হয়ে যায়)।
    const cacheKey = movie && (movie.id != null ? `id:${movie.id}` : `title:${(movie.searchName || movie.title || '').toLowerCase()}`);
    if (cacheKey && tmdbDetailsCache.has(cacheKey)) return tmdbDetailsCache.get(cacheKey);
    const promise = fetchFullTMDBDetailsUncached(movie);
    if (cacheKey) tmdbDetailsCache.set(cacheKey, promise);
    return promise;
}

// Movie/series-r shathe shothik TMDB entry (id + media type) khoja hoy ei
// ekta shared function diye - age eta fetchFullTMDBDetailsUncached()-er
// vitor-e duplicate kora chilo (poster/rating/etc TMDB theke ana-r jonno
// ekhono ei function-i use hoy - "original title" search feature ekhon
// IMDb (OMDb)-er upor base kore, tai eta ar shei feature-e use hoy na).
async function resolveTmdbMatch(movie) {
    if (!TMDB_API_KEY) return null;
    let mediaType = movie.tmdbType || 'movie';
    let matchId = movie.tmdbId || null;
    const cleanImdbId = extractImdbId(movie.imdbId);

    if (!matchId && cleanImdbId) {
        const findRes = await fetchWithTimeout(`${TMDB_BASE_URL}/find/${cleanImdbId}?api_key=${TMDB_API_KEY}&external_source=imdb_id`, {}, 6000);
        if (findRes.ok) {
            const findData = await findRes.json();
            if (findData.movie_results && findData.movie_results.length > 0) {
                matchId = findData.movie_results[0].id;
                mediaType = 'movie';
            } else if (findData.tv_results && findData.tv_results.length > 0) {
                matchId = findData.tv_results[0].id;
                mediaType = 'tv';
            }
        }
    }

    // Title-e year thakle (jemon "Dracula (2020)") stored TMDB id-er release year oi year-er sathe na mile
    // oi TMDB data use kora hobe na - tokhon title-er year-i thakbe, ar title diye year-matched search hobe
    const titleYearHint = (String(movie.searchName || movie.title || '').match(/\(\s*((?:19|20)\d{2})(?:\s*[-–]\s*\d{2,4})?\s*\)/) || [])[1] || null;
    // Admin-er deya movie.year-o year hisebe byabohar hoy (title-e year na thakleo). Ekhane ±1 bochor chhara-chhari dhore.
    const adminYear = (String(movie.year || '').match(/\b(19|20)\d{2}\b/) || [])[0] || null;
    if (matchId && (titleYearHint || adminYear)) {
        try {
            const chkRes = await fetchWithTimeout(`${TMDB_BASE_URL}/${mediaType}/${matchId}?api_key=${TMDB_API_KEY}`, {}, 6000);
            if (chkRes.ok) {
                const chk = await chkRes.json();
                const realYear = String(chk.release_date || chk.first_air_date || '').slice(0, 4);
                if (realYear && titleYearHint && realYear !== titleYearHint) matchId = null;
                if (realYear && !titleYearHint && adminYear && Math.abs(Number(realYear) - Number(adminYear)) > 1) matchId = null;
            }
        } catch (e) { /* check fail hole stored id-i thakbe */ }
    }

    if (!matchId && (movie.title || movie.searchName)) {
        const rawTitle = (movie.searchName || movie.title || '');
        // Title-e "(2017-20)" / "(2017-2020)" / "(2024)" type year hint thakle
        // seta age ber kore rakha hocche - eta search query theke bad deya
        // hoy (TMDB search year shoho query-te thakle onek shomoy kom result
        // dey), kintu niche result bachai korar shomoy ei year-take use kore
        // shothik entry-ta khoja hoy (age eta ekdom fele deya hoto, fole
        // "Dark", "Cross"-er moto common naam-er khetre TMDB-r first result-i
        // niye newa hoto - seta prai shomoyi onno kono ontirikto movie/show
        // hoye jeto, karon kono year/popularity check-i chilo na).
        const yearHintMatch = rawTitle.match(/\((\d{4})(?:[\-–](\d{2,4}))?\)/);
        const yearHint = yearHintMatch ? yearHintMatch[1] : (String(movie.year || '').match(/\b(19|20)\d{2}\b/) || [])[0] || null;
        // Year-ta search query theke bad, kintu yearHint diye niche filter kora hobe
        const cleanQuery = cleanSearchQuery(rawTitle).replace(/\s*\b(?:19|20)\d{2}\b\s*$/, '').trim();
        const searchRes = await fetchWithTimeout(`${TMDB_BASE_URL}/search/multi?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(cleanQuery)}`, {}, 6000);
        if (searchRes.ok) {
            const searchData = await searchRes.json();
            // Admin je type select korechhe (TV/Movie) shei type-er result-i nebo - TV select korle movie ashbe na
            const explicitType = movie.tmdbType === 'tv' || movie.tmdbType === 'movie' ? movie.tmdbType : null;
            const candidates = (searchData && Array.isArray(searchData.results) ? searchData.results : [])
                .filter(item => explicitType ? item.media_type === explicitType : (item.media_type === 'movie' || item.media_type === 'tv'));
            if (candidates.length > 0) {
                const normalize = (s) => String(s || '').toLowerCase().trim();
                const cleanQueryNorm = normalize(cleanQuery);
                const ranked = candidates
                    .map(item => {
                        const itemTitle = item.media_type === 'tv' ? item.name : item.title;
                        const itemDate = item.media_type === 'tv' ? item.first_air_date : item.release_date;
                        const itemYear = itemDate ? itemDate.slice(0, 4) : null;
                        let matchScore = 0;
                        // Year hint (title-e deya thakle) match korle boro priority -
                        // eta-i "Dark (2024-er onno kichu)" vs "Dark (2017 আসল)"
                        // gulor moddhe thik-ta ber korte shobcheye kaj kore.
                        if (yearHint && itemYear === yearHint) matchScore += 100;
                        // Exact title match (case-insensitive) shomoyi priority pabe -
                        // partial/substring match-er cheye eta onek beshi reliable.
                        if (normalize(itemTitle) === cleanQueryNorm) matchScore += 20;
                        // Shesh-e TMDB-r nijer popularity diye tie-break kora hoy, jate
                        // shoman score-er modhye shobcheye পরিচিত/সঠিক entry-ta jite jay.
                        matchScore += Math.min(item.popularity || 0, 50) / 50 * 10;
                        return { item, matchScore };
                    })
                    .sort((a, b) => b.matchScore - a.matchScore);
                // Shudhu tokhoni match nebo jokhon title mile jay (exact, othoba year-sho close title).
                // Age top result-i jor kore nita, fole onno title-er content-o TMDB id peye poster/title bodle jeto.
                // Year dewa thakle shudhu shei year-er result-i nebo (ager moto onno year-er same-naam content load hobe na)
                const yearPool = yearHint
                    ? ranked.filter(r => {
                        const d = r.item.media_type === 'tv' ? r.item.first_air_date : r.item.release_date;
                        return !!d && d.slice(0, 4) === yearHint;
                    })
                    : ranked;
                const top = yearPool[0] ? yearPool[0].item : null;
                if (top) {
                    const topTitle = normalize(top.media_type === 'tv' ? top.name : top.title);
                    const topDate = top.media_type === 'tv' ? top.first_air_date : top.release_date;
                    const topYear = topDate ? topDate.slice(0, 4) : null;
                    const exact = topTitle === cleanQueryNorm;
                    const closeTitle = cleanQueryNorm.length >= 4 && (topTitle.includes(cleanQueryNorm) || cleanQueryNorm.includes(topTitle));
                    const yearOk = !!yearHint && topYear === yearHint;
                    if (exact || (closeTitle && yearOk)) {
                        matchId = top.id;
                        mediaType = top.media_type === 'tv' ? 'tv' : 'movie';
                    }
                }
            }
        }
    }

    return matchId ? { matchId, mediaType } : null;
}

// TMDB-e movie/series-er "Original Title" (jemon "Guardian: The Lonely and
// Great God"-er original title "쓸쓸하고 찬란하神-도깨비") niye ashe. Eta-i
// aslo "original title" (native/original-language title) data-r shobcheye
// reliable source - IMDb/OMDb-er "Title" field-e emon kono aksha thake na,
// OMDb khali IMDb-e dekhano (aksharai English/localized) title-i dey, tai
// OMDb-r upor shudhu bhorosha korle Korean/non-English content-er original
// title-gula miss hoye jay (jemonta ei feature-e age dhora poreche).
async function fetchTmdbOriginalTitle(movie) {
    if (!TMDB_API_KEY) return null;
    try {
        const resolved = await resolveTmdbMatch(movie);
        if (!resolved) return null;
        const detailRes = await fetchWithTimeout(`${TMDB_BASE_URL}/${resolved.mediaType}/${resolved.matchId}?api_key=${TMDB_API_KEY}`, {}, 6000);
        if (!detailRes.ok) return null;
        const detailData = await detailRes.json();
        const originalTitle = detailData.original_title || detailData.original_name || null;
        const currentTitle = detailData.title || detailData.name || null;
        if (originalTitle && currentTitle && originalTitle.trim().toLowerCase() === currentTitle.trim().toLowerCase()) {
            return null;
        }
        return originalTitle;
    } catch (e) {
        console.error('fetchTmdbOriginalTitle error:', e);
        return null;
    }
}

// IMDb (OMDb API diye) theke movie/series-er official Title ana hoy. Eta
// mostly TMDB-e match na paoya content-er jonno fallback hisebe use hoy -
// karon OMDb shudhu IMDb-e dekhano (English/localized) title-i dey, native
// original-language title na, tai eta diye ekla "original title diye
// search" feature-ta shothikvabe kaj kore na.
async function fetchImdbOriginalTitle(movie) {
    try {
        const omdb = await getOMDbDetails(movie);
        if (!omdb || !omdb.title) return null;
        const imdbTitle = omdb.title;
        const currentTitle = (movie.title || movie.searchName || '');
        if (currentTitle && imdbTitle.trim().toLowerCase() === currentTitle.trim().toLowerCase()) {
            return null;
        }
        return imdbTitle;
    } catch (e) {
        console.error('fetchImdbOriginalTitle error:', e);
        return null;
    }
}

// "Original title diye search" feature-er jonno actual title fetch kora
// hoy ekhane - age eta khali IMDb (OMDb) theke ashto, kintu OMDb-r "Title"
// field asholei non-English content-er native/original title dey na (jemon
// Korean drama "Guardian: The Lonely and Great God"-er original title
// "Sseulsseulhago Chanranhasin: Dokkaebi" IMDb/OMDb theke pawa jay na - IMDb
// khali English display title-i dekhay). Tai ekhon TMDB-r "Original Title"
// field-take primary source hisebe rakha hoyeche (eta-i asholei native/
// original-language title thik moto dey), ar IMDb (OMDb) shudhu fallback
// hisebe use hocche - jei content-er jonno TMDB-e kono match paoya jayni,
// shei khetre IMDb-er title-take original title hisebe rakha hocche.
async function fetchOriginalTitle(movie) {
    const tmdbOriginal = await fetchTmdbOriginalTitle(movie).catch(() => null);
    if (tmdbOriginal) return tmdbOriginal;
    return await fetchImdbOriginalTitle(movie).catch(() => null);
}

// Notun feature: "Original Title diye search" চালু howar age theke jei
// content-gula database-e add kora ache, segulor originalTitle field khali
// - eta admin panel theke ekbar run korle shob content-er jonno original
// title (TMDB primary, IMDb fallback) fetch kore database-e save kore dey,
// jate purono kono content-o baad na pore ei feature theke. API rate-limit-e
// giye jate quota shesh na hoy, tai ekta chhoto delay diye ekta ekta kore
// call kora hocche (parallel na kore).
// Details page-e main title-er niche "Original title: ..." line. Original title
// main title-er sathe same hole (case-insensitive) dekhano hoy na.
function buildOriginalTitleLineHTML(movie) {
    const original = (movie && movie.originalTitle ? String(movie.originalTitle) : '').trim();
    if (!original) return '';
    const mainTitle = stripYearSuffix(movie.title || '').trim();
    if (original.toLowerCase() === mainTitle.toLowerCase()) return '';
    return `<p class="card-original-title">Original title: <span>${escapeHtml(original)}</span></p>`;
}

// Database + Original Title tab-er duita fetch button/status-i ekshathe update hoy
const backfillStatusProxy = {
    set textContent(v) {
        document.querySelectorAll('.admin-backfill-status').forEach(el => { el.textContent = v; });
    }
};

async function backfillOriginalTitles() {
    const btns = document.querySelectorAll('.admin-backfill-btn');
    const statusEl = backfillStatusProxy;
    if (!btns.length) return;

    const pending = (allMovies || []).filter(m => !m.deleted_at && !m.originalTitle);
    if (pending.length === 0) {
        statusEl.textContent = '✅ All content already has original titles checked.';
        return;
    }

    btns.forEach(b => { b.disabled = true; });
    let done = 0, updated = 0, failed = 0;

    for (const movie of pending) {
        done++;
        statusEl.textContent = `Checking ${done}/${pending.length} — "${movie.title || movie.searchName || ''}"...`;
        try {
            const originalTitle = await fetchOriginalTitle(movie);
            if (originalTitle) {
                const { error } = await supabaseClient.from('movies').update({ originalTitle }).eq('id', movie.id);
                if (error) throw error;
                movie.originalTitle = originalTitle;
                updated++;
            }
        } catch (e) {
            console.error('backfillOriginalTitles error for', movie && movie.title, e);
            failed++;
        }
        // TMDB API-r opor chaap kom rakhte proti call-er majhe ekta choto gap.
        await new Promise(r => setTimeout(r, 250));
    }

    btns.forEach(b => { b.disabled = false; });
    statusEl.textContent = `✅ Done. Checked ${done}, updated ${updated}${failed ? `, failed ${failed}` : ''}.`;
    renderAdminOriginalList((document.getElementById('adminOriginalSearchInput') || {}).value || '');
}

async function fetchFullTMDBDetailsUncached(movie) {
    if (!TMDB_API_KEY) return null;
    try {
        const resolved = await resolveTmdbMatch(movie);
        if (!resolved) return null;
        const matchId = resolved.matchId;
        const mediaType = resolved.mediaType;
        const cleanImdbId = extractImdbId(movie.imdbId);
        const detailRes = await fetchWithTimeout(`${TMDB_BASE_URL}/${mediaType}/${matchId}?api_key=${TMDB_API_KEY}&append_to_response=credits,external_ids,release_dates,content_ratings,videos&${TMDB_VIDEO_LANG_PARAM}`, {}, 6000);
        if (!detailRes.ok) return null;
        const detailData = await detailRes.json();

        let directorsList = [];
        let writersList = [];
        let cast = "N/A";

        if (detailData.created_by && detailData.created_by.length > 0) {
            directorsList.push(...detailData.created_by.map(c => c.name));
        }

        if (detailData.credits && detailData.credits.crew) {
            detailData.credits.crew.forEach(person => {
                const job = person.job ? person.job.toLowerCase() : '';
                const dept = person.department ? person.department.toLowerCase() : '';

                if (job === 'director' || dept === 'directing') {
                    if (!directorsList.includes(person.name)) directorsList.push(person.name);
                }
                if (job === 'writer' || job === 'screenplay' || job === 'story' || job === 'creator' || dept === 'writing') {
                    if (!writersList.includes(person.name)) writersList.push(person.name);
                }
            });
        }

        if (detailData.credits && detailData.credits.cast) {
            cast = detailData.credits.cast.slice(0, 5).map(c => c.name).join(", ");
        }

        const director = directorsList.length > 0 ? directorsList.slice(0, 3).join(", ") : "N/A";
        const writer = writersList.length > 0 ? writersList.slice(0, 3).join(", ") : "N/A";

        const releaseDate = detailData.release_date || detailData.first_air_date || "N/A";
        const year = releaseDate !== "N/A" ? releaseDate.split("-")[0] : "N/A";
        const genres = detailData.genres ? detailData.genres.map(g => g.name).join(", ") : "N/A";
        const runtime = detailData.runtime ? `${detailData.runtime} min` : (detailData.episode_run_time && detailData.episode_run_time.length ? `${detailData.episode_run_time[0]} min` : "N/A");

        let extractedTagline = detailData.tagline ? detailData.tagline.trim() : "";
        if (!extractedTagline && detailData.overview) {
            const firstSentenceMatch = detailData.overview.match(/[^.!?]+[.!?]/);
            if (firstSentenceMatch) extractedTagline = firstSentenceMatch[0].trim();
        }

        const tmdbRating = detailData.vote_average ? detailData.vote_average.toFixed(1) : "N/A";
        let contentRating = "NR"; 
        
        if (mediaType === 'movie' && detailData.release_dates && detailData.release_dates.results) {
            const usRelease = detailData.release_dates.results.find(r => r.iso_3166_1 === 'US');
            if (usRelease && usRelease.release_dates && usRelease.release_dates.length > 0) {
                const certObj = usRelease.release_dates.find(d => d.certification !== '');
                if (certObj) contentRating = certObj.certification;
            }
        } else if (mediaType === 'tv' && detailData.content_ratings && detailData.content_ratings.results) {
            const usRating = detailData.content_ratings.results.find(r => r.iso_3166_1 === 'US');
            if (usRating && usRating.rating) contentRating = usRating.rating;
        }
        
        const finalImdbId = cleanImdbId || (detailData.external_ids && detailData.external_ids.imdb_id) || null;

        // Trailer - series/TV show hole shobsomoy shobcheye latest (notun) season-er
        // trailer dekhano hoy (overall show trailer na), r notun season TMDB-e add
        // hole automatic-i shei notun season-er trailer-e switch hobe. Priority:
        // 1) latest season-er TMDB video, 2) show-er overall TMDB video, 3) YouTube
        // search (quota-costly, tai last resort - eta-o season mention kore search kore).
        const ytTitle = detailData.title || detailData.name || movie.title;
        const latestSeasonNumber = mediaType === 'tv' ? getLatestRealSeasonNumber(detailData) : null;

        let trailerKey = null;
        let manualTrailerThumb = null;
        // Age eta strict getManualSeasonTrailer(movie, latestSeasonNumber) call korto -
        // fole TMDB-e kono series-er "notun" season announce/renew hoye placeholder
        // (episode/trailer chara) add hoye gele latestSeasonNumber sheta dhore nito,
        // ar admin-er deya aager season-er manual trailer match na kore bad pore jeto
        // (tokhon auto/YouTube search-o notun season-er kono trailer na peye trailer-i
        // dekhato na). resolveManualSeasonTrailerFallback() use kora hocche ekhon -
        // eta age latestSeasonNumber-e direct match try kore, na mile admin-er deya
        // seasonTrailers-er modhye shobcheye notun (highest) season-take fallback
        // hishebe use kore - jate real trailer thakle seta shobsomoy dekhay.
        const manualLatestSeasonTrailer = mediaType === 'tv' ? resolveManualSeasonTrailerFallback(movie, true, latestSeasonNumber) : null;
        if (manualLatestSeasonTrailer) {
            trailerKey = manualLatestSeasonTrailer.key;
            manualTrailerThumb = manualLatestSeasonTrailer.thumb;
        } else if (mediaType === 'tv' && latestSeasonNumber != null) {
            trailerKey = await getLatestSeasonTrailerKey(matchId, latestSeasonNumber);
        }
        // Series-er jonno show-er overall trailer use kora hoy na - seta shobsomoy latest
        // season-er (ekhono release hoy ni emon season-er) trailer hishebe purono season-er
        // trailer hote pare. Tai series-e shudhu season-specific trailer dekhabe.
        if (!trailerKey && mediaType !== 'tv') {
            trailerKey = pickTmdbTrailerKey(detailData);
        }
        if (!trailerKey && movie.trailerEnabled !== false && mediaType !== 'tv') {
            // (Trailer "Off" thakle YouTube search-o kora hoy na - quota bachano jonno)
            // Series-er jonno search kora hoy na - search onno season-er trailer ene dey
            const searchTitle = latestSeasonNumber != null ? `${ytTitle} Season ${latestSeasonNumber}` : ytTitle;
            trailerKey = await searchYoutubeTrailer(searchTitle, year !== "N/A" ? year : null);
        }

        return {
            id: matchId,
            mediaType: mediaType,
            title: detailData.title || detailData.name || movie.title,
            poster: detailData.poster_path ? `https://image.tmdb.org/t/p/w500${detailData.poster_path}` : null,
            plot: detailData.overview || "",
            year: year,
            releaseDate: releaseDate,
            runtime: runtime,
            numberOfSeasons: (mediaType === 'tv' ? getReleasedSeasonCount(detailData) : null) || detailData.number_of_seasons || null, 
            genre: genres,
            tagline: extractedTagline,
            director: director,
            writer: writer,
            cast: cast,
            tmdbRating: tmdbRating,
            imdbId: finalImdbId,
            contentRating: contentRating,
            budget: detailData.budget || 0,
            revenue: detailData.revenue || 0,
            trailerKey: trailerKey,
            trailerThumb: manualTrailerThumb,
            originalTitle: (detailData.original_title || detailData.original_name || null),
            latestSeasonNumber: latestSeasonNumber
        };
    } catch(e) {
        console.error("TMDB Details Error or Timeout:", e);
    }
    return null;
}

async function getOMDbDetails(movie) {
    // TMDB এর মতো এটাতেও ক্যাশ - বারবার একই মুভির জন্য OMDb কল এড়াতে
    // (OMDb এর free key তে rate limit আছে, বারবার কল করলে সেটাও ফুরিয়ে যেতে পারে)
    const cacheKey = movie && (movie.id != null ? `id:${movie.id}` : `title:${(movie.searchName || movie.title || '').toLowerCase()}`);
    if (cacheKey && omdbDetailsCache.has(cacheKey)) return omdbDetailsCache.get(cacheKey);
    const promise = fetchOMDbDetailsUncached(movie);
    if (cacheKey) omdbDetailsCache.set(cacheKey, promise);
    return promise;
}

async function fetchOMDbDetailsUncached(movie) {
    try {
        const cleanImdb = extractImdbId(movie.imdbId);
        const cleanName = (movie.searchName || movie.title).replace(/\s*\([\d\-]+\)/g, '').trim();
        const omdbQuery = cleanImdb ? `i=${encodeURIComponent(cleanImdb)}` : `t=${encodeURIComponent(cleanName)}`;
        const res = await fetchWithTimeout(`https://www.omdbapi.com/?${omdbQuery}&apikey=${OMDB_API_KEY}`, {}, 6000);
        const data = await res.json();
        if (data && data.Response === "True") {
            return {
                title: data.Title || null,
                imdbRating: (data.imdbRating && data.imdbRating !== "N/A") ? data.imdbRating : null,
                awards: (data.Awards && data.Awards !== "N/A") ? data.Awards : "N/A",
                director: (data.Director && data.Director !== "N/A") ? data.Director : "N/A",
                writer: (data.Writer && data.Writer !== "N/A") ? data.Writer : "N/A",
                cast: (data.Actors && data.Actors !== "N/A") ? data.Actors : "N/A",
                plot: (data.Plot && data.Plot !== "N/A") ? data.Plot : "",
                poster: (data.Poster && data.Poster !== "N/A") ? data.Poster : null,
                year: data.Year || "N/A",
                genre: data.Genre || "N/A",
                imdbID: data.imdbID || cleanImdb || null
            };
        }
    } catch(e) {
        console.error("OMDb Details Error or Timeout:", e);
    }
    return null;
}

function getSmartRating(tmdbData, omdbData) {
 if (omdbData && omdbData.imdbRating && omdbData.imdbRating !== "N/A") return omdbData.imdbRating;
 if (tmdbData && tmdbData.tmdbRating && tmdbData.tmdbRating !== "N/A") return tmdbData.tmdbRating;
 return "N/A";
}

function sendMissingMovieEmail(movieName) {
    const cleanName = movieName.trim();
    if (cleanName.length < 2 || sentRequests.has(cleanName.toLowerCase())) return;
    sentRequests.add(cleanName.toLowerCase()); 

    const templateParams = { movie_title: cleanName, status: "Movie Not Found Request" };
    emailjs.send(EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID, templateParams);
}

// ==================== RENDERING & PAGINATION ====================

function getGridColumnsCount() {
    const grid = document.getElementById('movieGrid');
    if (!grid) return 5;
    const cols = window.getComputedStyle(grid).getPropertyValue('grid-template-columns')
        .split(' ')
        .filter(Boolean).length;
    return cols || 5;
}


function isForcedDesktopOnPhone(cols) {
    if (cols !== 5) return false;
    const isTouch = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0);
    if (!isTouch) return false;
    const realScreenNarrow = Math.min(window.screen.width || 0, window.screen.height || 0) < 500;
    return realScreenNarrow;
}


function getMoviesPerPage() {
    let cols = getGridColumnsCount();
    if (cols > 5) cols = 5;

    if (isForcedDesktopOnPhone(cols)) {
        const vw = window.innerWidth || document.documentElement.clientWidth || 1;
        const vh = window.innerHeight || document.documentElement.clientHeight || 1;
        const aspect = vh / vw; 
        const rows = Math.max(2, Math.round(2 * aspect)) + 1;
        return cols * rows;
    }

    if (cols === 3 || cols === 4) return 12;
    return 10;
}

let _lastGridColsForResize = null;
function handleResponsiveGridResize() {
    const cols = getGridColumnsCount();
    if (cols === _lastGridColsForResize) return;
    _lastGridColsForResize = cols;
    if (currentFilteredMovies && currentFilteredMovies.length) {
        renderMoviesByPage(currentFilteredMovies, 1);
    }
}
(function initResponsiveGridWatcher() {
    let resizeTimer = null;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(handleResponsiveGridResize, 200);
    });
})();

function renderPaginationControls(movies, page) {
    const container = document.getElementById('paginationContainer');
    if (!container) return;
    container.innerHTML = '';

    const totalPages = Math.ceil(movies.length / moviesPerPage);
    if (totalPages <= 1) return;

    const prevBtn = document.createElement('button');
    prevBtn.className = 'page-num prev-next' + (page === 1 ? ' disabled' : '');
    prevBtn.innerHTML = '&laquo; Prev';
    prevBtn.addEventListener('click', () => {
        if (page > 1) renderMoviesByPage(movies, page - 1);
    });
    container.appendChild(prevBtn);

    let pagesToShow = [];
    if (totalPages <= 7) {
        for (let i = 1; i <= totalPages; i++) pagesToShow.push(i);
    } else {
        pagesToShow.push(1);
        if (page > 3) pagesToShow.push('...');
        let start = Math.max(2, page - 1);
        let end = Math.min(totalPages - 1, page + 1);
        for (let i = start; i <= end; i++) {
            if (!pagesToShow.includes(i)) pagesToShow.push(i);
        }
        if (page < totalPages - 2) pagesToShow.push('...');
        if (!pagesToShow.includes(totalPages)) pagesToShow.push(totalPages);
    }

    pagesToShow.forEach(p => {
        if (p === '...') {
            const dots = document.createElement('span');
            dots.className = 'page-dots';
            dots.innerText = '...';
            container.appendChild(dots);
        } else {
            const btn = document.createElement('button');
            btn.className = 'page-num' + (p === page ? ' active' : '');
            btn.innerText = p;
            btn.addEventListener('click', () => {
                if (p !== page) renderMoviesByPage(movies, p);
            });
            container.appendChild(btn);
        }
    });

    const nextBtn = document.createElement('button');
    nextBtn.className = 'page-num prev-next' + (page === totalPages ? ' disabled' : '');
    nextBtn.innerHTML = 'Next &raquo;';
    nextBtn.addEventListener('click', () => {
        if (page < totalPages) renderMoviesByPage(movies, page + 1);
    });
    container.appendChild(nextBtn);
}

// ===== Page Sections: admin-defined sections (name + serial + sub-boxes of content), shown only on selected category pages (not home) =====
var pageSectionsCache = [];
var pageSectionsLoaded = false;
var pageSectionsLoading = null;
var adminSectionsDraft = null;
// Section page values are compared with the same slug rule the grid uses (raw "Hindi Series" == "hindi-series")
function sectionPageSlug(p) {
    return normalizeCategorySlug(slugifyCategory(String(p || '')));
}

var lastGridSourceMovies = null; // last full movie list given to the grid (used to re-render after section changes)

// Movies placed in a section of this category are shown in that section, so they are left out of the grid
function sectionMovieIdsForCategory(cat) {
    const ids = new Set();
    if (!cat || cat === 'all' || !pageSectionsLoaded) return ids;
    pageSectionsCache.forEach(sec => {
        if (!sec.pages.some(p => sectionPageSlug(p) === cat)) return;
        sec.groups.forEach(g => g.movie_ids.forEach(id => ids.add(String(id))));
    });
    return ids;
}

// Re-draw the grid for the current category after section data changes
function refreshCategoryGrid() {
    if (lastGridSourceMovies) renderMoviesByPage(lastGridSourceMovies, currentPage);
}

var lastGridMoviesCount = 0; // how many movies the main grid has for the current category

function sectionAllMovieIds(sec) {
    const out = [];
    sec.groups.forEach(g => g.movie_ids.forEach(id => out.push(id)));
    return out;
}

function cloneSectionData(s) {
    return {
        id: s.id,
        name: s.name,
        serial: s.serial,
        pages: s.pages.slice(),
        groups: s.groups.map(g => ({ title: g.title, movie_ids: g.movie_ids.slice() }))
    };
}

function sortedPageSections() {
    return pageSectionsCache.slice().sort((a, b) => (a.serial - b.serial) || (Number(a.id) - Number(b.id)));
}

async function loadPageSections(force) {
    if (pageSectionsLoading) return pageSectionsLoading;
    if (pageSectionsLoaded && !force) return;
    pageSectionsLoading = (async () => {
        try {
            if (!supabaseClient) return;
            const { data, error } = await supabaseClient.from('page_sections').select('*');
            if (error) throw error;
            pageSectionsCache = (data || []).map(r => {
                const legacyIds = Array.isArray(r.movie_ids) ? r.movie_ids : [];
                const groups = Array.isArray(r.groups) && r.groups.length
                    ? r.groups.map(g => ({ title: g.title || '', movie_ids: Array.isArray(g.movie_ids) ? g.movie_ids : [] }))
                    : [{ title: '', movie_ids: legacyIds }];
                return {
                    id: r.id,
                    name: r.name || '',
                    serial: Number(r.serial) || 0,
                    pages: Array.isArray(r.pages) ? r.pages : [],
                    groups: groups
                };
            });
            pageSectionsLoaded = true;
        } catch (err) {
            console.warn('Page sections load failed:', err && err.message ? err.message : err);
        } finally {
            pageSectionsLoading = null;
            renderPageSections();
            refreshCategoryGrid();
        }
    })();
    return pageSectionsLoading;
}

// Page section-er poster-o normal grid-er moto: IMDb/TMDB rating badge, favorite button,
// status tag, ongoing check - shob ekhane-o thakbe
function buildSectionTile(m) {
    const card = document.createElement('div');
    card.className = 'movie-card page-section-item';
    card.dataset.movieId = m.id;
    const title = stripYearSuffix(m.title) || 'Untitled';
    const poster = upgradePosterQuality(m.poster) || POSTER_PLACEHOLDER_LOADING;
    const yearLabel = getCardYearLabel(m);
    const yearHTML = yearLabel ? ` <span class="movie-card-year">(${escapeHtml(String(yearLabel))})</span>` : '';
    const isFav = isMovieFavorited(m.id);
    card.innerHTML = `
        <div class="poster-wrapper">
            <div class="poster-rating-badge"><span>★</span> N/A</div>
            <button type="button" class="card-fav-btn${isFav ? ' active' : ''}" title="${isFav ? 'Remove from Favorites' : 'Add to Favorites'}">${isFav ? '❤️' : '🤍'}</button>
            ${buildStatusTagHTML(m)}
            <img src="${escapeAttr(poster)}" alt="${escapeAttr(title)}" referrerpolicy="no-referrer" decoding="async">
        </div>
        <div class="movie-details"><p class="movie-title">${escapeHtml(title)}${yearHTML}</p></div>`;

    card.addEventListener('click', () => openMovieModal(m));
    const favBtn = card.querySelector('.card-fav-btn');
    favBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleFavoriteMovie(m, favBtn);
    });

    const img = card.querySelector('img');
    const ratingEl = card.querySelector('.poster-rating-badge');
    Promise.all([
        getFullTMDBDetails(m).catch(() => null),
        getOMDbDetails(m).catch(() => null)
    ]).then(([tmdb, omdb]) => {
        const resolvedPoster = m.poster || (tmdb && tmdb.poster) || (omdb && omdb.poster) || null;
        if (!m.poster && resolvedPoster && img.isConnected) img.src = upgradePosterQuality(resolvedPoster);
        const finalRating = getSmartRating(tmdb, omdb);
        if (finalRating !== 'N/A') ratingEl.innerHTML = `<span>★</span> ${finalRating}`;
    });
    return card;
}

var pageSectionBoxPages = {};

function renderPageSections() {
    const box = document.getElementById('pageSectionsBox');
    if (!box) return;
    box.innerHTML = '';
    const cat = document.body.getAttribute('data-category') || 'all';
    if (cat === 'all' || !pageSectionsLoaded) return;
    // Sections show on page 1 of a selected category, whatever the grid's page numbers
    if ((Number(currentPage) || 1) !== 1) return;

    const perPage = getMoviesPerPage();
    // Same movie is shown only once per page: the section with the lower serial wins
    const seen = new Set();

    sortedPageSections()
        .filter(sec => sec.pages.some(p => sectionPageSlug(p) === cat))
        .forEach(sec => {
            // Flatten all boxes of this section into one list, so each page holds perPage items in total
            const entries = [];
            sec.groups.forEach((g, gi) => {
                g.movie_ids.forEach(id => {
                    const key = String(id);
                    if (seen.has(key)) return;
                    const m = allMovies.find(x => String(x.id) === key);
                    if (!m) return;
                    seen.add(key);
                    entries.push({ movie: m, gi: gi, title: g.title });
                });
            });
            if (!entries.length) return;

            const wrap = document.createElement('section');
            wrap.className = 'page-section';
            wrap.innerHTML = `<h2 class="page-section-title"><span class="page-section-serial">${escapeHtml(String(sec.serial))}.</span> ${escapeHtml(sec.name)}</h2>`;

            // Sections have no pages of their own: all of a section's content is shown
            const pageEntries = entries;

            // Consecutive items from the same box share one box heading and one grid
            let currentGroup = null;
            let grid = null;
            pageEntries.forEach(en => {
                if (!currentGroup || currentGroup.gi !== en.gi) {
                    currentGroup = { gi: en.gi };
                    const gw = document.createElement('div');
                    gw.className = 'page-section-group';
                    if (en.title) gw.innerHTML = `<h3 class="page-section-group-title">----- ${escapeHtml(en.title)} -----</h3>`;
                    grid = document.createElement('div');
                    grid.className = 'movie-grid page-section-grid';
                    gw.appendChild(grid);
                    wrap.appendChild(gw);
                }
                grid.appendChild(buildSectionTile(en.movie));
            });

            box.appendChild(wrap);
        });
    // Ongoing check section-er card-gulo-o
    scheduleCardOngoingCheck();
}

// ---- Admin: Page Sections tab ----
function renderAdminSectionsTab() {
    if (adminSectionsDraft) {
        drawAdminSections();
        return;
    }
    const list = document.getElementById('adminSectionsList');
    if (list) list.innerHTML = '<p class="admin-empty-note">Loading sections...</p>';
    loadPageSections(true).then(() => {
        whenMoviesReady(() => {
            adminSectionsDraft = pageSectionsCache.map(cloneSectionData);
            drawAdminSections();
        });
    });
}

// The movie list loads asynchronously; the editor must not decide "not on site" before it is ready
function whenMoviesReady(cb) {
    if (moviesDataLoaded) return cb();
    setTimeout(() => whenMoviesReady(cb), 300);
}

function drawAdminSections() {
    const list = document.getElementById('adminSectionsList');
    if (!list) return;
    list.innerHTML = '';
    if (!adminSectionsDraft.length) {
        list.innerHTML = '<p class="admin-empty-note">No sections yet. Click "Add Section" to create one.</p>';
        return;
    }
    adminSectionsDraft.forEach((sec, idx) => list.appendChild(buildAdminSectionCard(sec, idx)));
}

function addAdminSection() {
    if (!adminSectionsDraft) adminSectionsDraft = [];
    const maxSerial = adminSectionsDraft.reduce((mx, s) => Math.max(mx, Number(s.serial) || 0), 0);
    adminSectionsDraft.push({ id: null, name: '', serial: maxSerial + 1, pages: [], groups: [{ title: '', movie_ids: [] }] });
    drawAdminSections();
}

function setAdminSectionStatus(card, text, isError) {
    const el = card.querySelector('.admin-section-status');
    if (!el) return;
    el.textContent = text || '';
    el.style.color = isError ? '#e74c3c' : '';
}

function buildAdminSectionCard(sec, idx) {
    const card = document.createElement('div');
    card.className = 'admin-section-card';

    const cats = Array.from(new Set(getAllKnownCategories().concat(sec.pages).map(sectionPageSlug).filter(Boolean))).sort();

    const groupsHTML = sec.groups.map((g, gi) => {
        const chips = g.movie_ids.map(id => {
            const m = allMovies.find(x => String(x.id) === String(id));
            const label = m ? (stripYearSuffix(m.title) || 'Untitled') : (moviesDataLoaded ? `Not on site (#${id}, maybe in Recycle Bin)` : `Loading... (#${id})`);
            return `<span class="admin-section-chip">${escapeHtml(label)}<button type="button" data-act="remove" data-gi="${gi}" data-id="${escapeAttr(String(id))}" title="Remove">×</button></span>`;
        }).join('');
        return `
        <div class="admin-section-group">
            <div class="admin-section-group-head">
                <input type="text" class="admin-section-group-title" data-gi="${gi}" placeholder="Box title (optional), e.g. Phase One" value="${escapeAttr(g.title)}">
                <button type="button" class="admin-section-group-del" data-act="delbox" data-gi="${gi}">✕ Remove box</button>
            </div>
            <div class="admin-section-chips">${chips || '<span class="admin-empty-note">No content in this box yet.</span>'}</div>
            <input type="text" class="admin-section-search" data-gi="${gi}" placeholder="Search movie/series to add in this box...">
            <div class="admin-section-results" data-gi="${gi}"></div>
        </div>`;
    }).join('');

    card.innerHTML = `
        <div class="admin-section-head">
            <input type="number" class="admin-section-serial" min="0" value="${escapeAttr(String(sec.serial))}" title="Serial">
            <input type="text" class="admin-section-name" placeholder="Section name, e.g. FANTASTIC FOUR (PRE-MCU)" value="${escapeAttr(sec.name)}">
            <button type="button" class="admin-ongoing-toggle admin-section-del">🗑 Delete</button>
        </div>
        <div class="admin-section-label">Show on these pages:</div>
        <div class="admin-section-pages">
            ${cats.length ? cats.map(c => `<label><input type="checkbox" value="${escapeAttr(c)}" ${sec.pages.some(p => sectionPageSlug(p) === c) ? 'checked' : ''}> ${escapeHtml(c)}</label>`).join('') : '<span class="admin-empty-note">No categories found yet.</span>'}
        </div>
        <div class="admin-section-label">Boxes in this section:</div>
        ${groupsHTML}
        <div class="admin-section-foot">
            <button type="button" class="admin-ongoing-toggle admin-section-addbox">➕ Add Box</button>
            <button type="button" class="admin-ongoing-toggle admin-section-prune">🧹 Remove not-on-site</button>
            <button type="button" class="admin-ongoing-toggle admin-section-save">💾 Save Section</button>
            <span class="admin-section-status"></span>
        </div>`;

    card.querySelector('.admin-section-serial').addEventListener('input', e => { sec.serial = Number(e.target.value) || 0; });
    card.querySelector('.admin-section-name').addEventListener('input', e => { sec.name = e.target.value; });

    card.querySelectorAll('.admin-section-pages input[type="checkbox"]').forEach(cb => {
        cb.addEventListener('change', () => {
            if (cb.checked) { if (!sec.pages.some(p => sectionPageSlug(p) === cb.value)) sec.pages.push(cb.value); }
            else sec.pages = sec.pages.filter(p => sectionPageSlug(p) !== cb.value);
        });
    });

    card.querySelectorAll('.admin-section-group-title').forEach(inp => {
        inp.addEventListener('input', () => { sec.groups[Number(inp.dataset.gi)].title = inp.value; });
    });

    card.querySelectorAll('.admin-section-search').forEach(searchEl => {
        searchEl.addEventListener('input', () => {
            const gi = Number(searchEl.dataset.gi);
            const resultsEl = card.querySelector(`.admin-section-results[data-gi="${gi}"]`);
            const q = searchEl.value.trim().toLowerCase();
            resultsEl.innerHTML = '';
            if (!q) return;
            const used = sectionAllMovieIds(sec).map(String);
            const matches = allMovies
                .filter(m => !used.includes(String(m.id)))
                .filter(m => String(stripYearSuffix(m.title) || '').toLowerCase().includes(q))
                .slice(0, 8);
            matches.forEach(m => {
                const row = document.createElement('div');
                row.className = 'admin-section-result';
                row.innerHTML = `<span>${escapeHtml(stripYearSuffix(m.title) || 'Untitled')}</span><button type="button" class="admin-ongoing-toggle" data-act="add" data-gi="${gi}" data-id="${escapeAttr(String(m.id))}">+ Add</button>`;
                resultsEl.appendChild(row);
            });
            if (!matches.length) resultsEl.innerHTML = '<span class="admin-empty-note">No match.</span>';
        });
    });

    // Chip removal, box add/remove and movie add: delegated, then the card is rebuilt
    card.addEventListener('click', e => {
        const btn = e.target.closest('[data-act]');
        if (btn) {
            const act = btn.dataset.act;
            const gi = Number(btn.dataset.gi);
            if (act === 'remove') {
                sec.groups[gi].movie_ids = sec.groups[gi].movie_ids.filter(id => String(id) !== String(btn.dataset.id));
            } else if (act === 'add') {
                sec.groups[gi].movie_ids.push(btn.dataset.id);
            } else if (act === 'delbox') {
                const g = sec.groups[gi];
                if (g.movie_ids.length && !confirm('This box has content. Remove the whole box?')) return;
                sec.groups.splice(gi, 1);
                if (!sec.groups.length) sec.groups.push({ title: '', movie_ids: [] });
            }
            refreshAdminSectionCard(idx, card);
            return;
        }
        if (e.target.closest('.admin-section-prune')) {
            if (!moviesDataLoaded) { setAdminSectionStatus(card, 'Movie list still loading, try again.', true); return; }
            const missing = sectionAllMovieIds(sec).filter(id => !allMovies.some(m => String(m.id) === String(id)));
            if (!missing.length) { setAdminSectionStatus(card, 'Nothing to remove.'); return; }
            sec.groups.forEach(g => { g.movie_ids = g.movie_ids.filter(id => allMovies.some(m => String(m.id) === String(id))); });
            const fresh = refreshAdminSectionCard(idx, card);
            setAdminSectionStatus(fresh, `Removed ${missing.length} not-on-site item(s). Click Save.`);
            return;
        }
        if (e.target.closest('.admin-section-addbox')) {
            sec.groups.push({ title: '', movie_ids: [] });
            refreshAdminSectionCard(idx, card);
            return;
        }
        if (e.target.closest('.admin-section-save')) { saveAdminSection(idx, card); return; }
        if (e.target.closest('.admin-section-del')) { deleteAdminSection(idx); }
    });

    return card;
}

function refreshAdminSectionCard(idx, oldCard) {
    const sec = adminSectionsDraft[idx];
    if (!sec) return;
    const newCard = buildAdminSectionCard(sec, idx);
    oldCard.replaceWith(newCard);
    return newCard;
}

async function saveAdminSection(idx, card) {
    const sec = adminSectionsDraft[idx];
    if (!sec) return;
    const name = (sec.name || '').trim();
    if (!name) { setAdminSectionStatus(card, 'Section name lekhun.', true); return; }
    if (!sec.pages.length) { setAdminSectionStatus(card, 'Kono page select korun (tick din).', true); return; }
    if (!supabaseClient) { setAdminSectionStatus(card, 'Database connect hoy nai.', true); return; }

    const groups = sec.groups.map(g => ({ title: (g.title || '').trim(), movie_ids: g.movie_ids.slice() }));
    const row = {
        name: name,
        serial: Number(sec.serial) || 0,
        pages: sec.pages.slice(),
        groups: groups,
        movie_ids: groups.reduce((acc, g) => acc.concat(g.movie_ids), [])
    };
    setAdminSectionStatus(card, 'Saving...');
    try {
        let res;
        if (sec.id) {
            res = await supabaseClient.from('page_sections').update(row).eq('id', sec.id).select().single();
        } else {
            res = await supabaseClient.from('page_sections').insert(row).select().single();
        }
        if (res.error) throw res.error;

        sec.id = res.data.id;
        const saved = { id: sec.id, name: name, serial: row.serial, pages: row.pages.slice(), groups: groups.map(g => ({ title: g.title, movie_ids: g.movie_ids.slice() })) };
        const pos = pageSectionsCache.findIndex(s => String(s.id) === String(sec.id));
        if (pos >= 0) pageSectionsCache[pos] = saved; else pageSectionsCache.push(saved);

        setAdminSectionStatus(card, 'Saved ✓');
        renderPageSections();
        refreshCategoryGrid();
        if (typeof showToast === 'function') showToast('Section saved', 'success');
    } catch (err) {
        console.error('Section save failed:', err);
        setAdminSectionStatus(card, 'Save hoy nai. Supabase e page-sections-setup.sql run kora ache kina check korun.', true);
    }
}

// Centered confirm dialog for section delete (replaces the browser's native confirm box)
function showSectionConfirm(message) {
    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.className = 'section-confirm-overlay';
        overlay.innerHTML = `<div class="section-confirm-box" role="dialog" aria-modal="true"><p class="section-confirm-text">${escapeHtml(message)}</p><div class="section-confirm-actions"><button type="button" class="section-confirm-cancel">Cancel</button><button type="button" class="section-confirm-ok">Delete</button></div></div>`;
        const done = (value) => { overlay.remove(); resolve(value); };
        overlay.querySelector('.section-confirm-cancel').addEventListener('click', () => done(false));
        overlay.querySelector('.section-confirm-ok').addEventListener('click', () => done(true));
        overlay.addEventListener('click', e => { if (e.target === overlay) done(false); });
        document.body.appendChild(overlay);
    });
}

async function deleteAdminSection(idx) {
    const sec = adminSectionsDraft[idx];
    if (!sec) return;
    const ok = await showSectionConfirm(`Delete section "${sec.name || 'Untitled'}"?`);
    if (!ok) return;
    if (sec.id && supabaseClient) {
        // Supabase does not return an error when row-level security blocks a delete, so check the deleted rows
        const { data, error } = await supabaseClient.from('page_sections').delete().eq('id', sec.id).select('id');
        if (error || !data || !data.length) {
            const msg = error ? error.message : 'No row was deleted (check admin login / page_sections policies)';
            if (typeof showToast === 'function') showToast('Delete hoy nai: ' + msg, 'error');
            return;
        }
    }
    adminSectionsDraft.splice(idx, 1);
    pageSectionsCache = pageSectionsCache.filter(s => String(s.id) !== String(sec.id));
    renderPageSections();
    refreshCategoryGrid();
    drawAdminSections();
    if (typeof showToast === 'function') showToast('Section deleted', 'success');
    loadPageSections(true);
}

function renderMoviesByPage(movies, page) {
    const grid = document.getElementById('movieGrid');
    if (!grid) return;
    lastGridSourceMovies = movies;
    const hiddenBySections = sectionMovieIdsForCategory(document.body.getAttribute('data-category') || 'all');
    if (hiddenBySections.size) movies = movies.filter(m => !hiddenBySections.has(String(m.id)));
    // Grid khali kore notun card bosanor majhe page-er height hothat kome gele browser scroll-ta
    // nicher section (Browse/500K+) e tene niye jay. Tai age-r height dhore rakha hoy, render shesh hole chharha hoy.
    const keepHeight = grid.offsetHeight;
    if (keepHeight) grid.style.minHeight = keepHeight + 'px';
    requestAnimationFrame(() => { grid.style.minHeight = ''; });
    grid.innerHTML = '';
    currentPage = page;
    lastGridMoviesCount = movies.length;
    loadPageSections();
    renderPageSections();

    const pageUrlParams = new URLSearchParams(window.location.search);
    if (!pageUrlParams.has('dashboard') && !pageUrlParams.has('auth') && !isMoviePathname(window.location.pathname)) {
        const currentCategory = document.body.getAttribute('data-category') || 'all';
        safeSetUrl('replaceState', buildCategoryUrl(currentCategory, page));
    }

    if (movies.length === 0) {
        grid.innerHTML = `<p style="grid-column: 1/-1; text-align: center; color: #888; padding: 50px 0;">No content found!</p>`;
        const paginationContainer = document.getElementById('paginationContainer');
        if (paginationContainer) paginationContainer.innerHTML = '';
        return;
    }

    moviesPerPage = getMoviesPerPage();
    _lastGridColsForResize = getGridColumnsCount() > 5 ? 5 : getGridColumnsCount();

    const startIndex = (page - 1) * moviesPerPage;
    const endIndex = startIndex + moviesPerPage;
    const paginatedMovies = movies.slice(startIndex, endIndex);

    paginatedMovies.forEach((movie, index) => {
        // নাম্বার সবসময় sequential (1, 2, 3...) দেখাবে - admin-এর Serial (display_order)
        // শুধু sort/order ঠিক করার জন্য ব্যবহার হয় (sortAllMoviesByDisplayOrder এ),
        // কার্ডে raw serial value হিসেবে দেখানো হয় না, যাতে gap (1, 8, 3...) না হয়
        const serialNumber = ((currentPage - 1) * moviesPerPage) + index + 1;
        const card = document.createElement('div');
        card.className = 'movie-card';
        card.dataset.movieId = movie.id;
        scheduleCardOngoingCheck();

        const isFav = isMovieFavorited(movie.id);
        card.innerHTML = `
        <div class="poster-wrapper">
            <div class="poster-rating-badge" id="card-rating-${index}">
                <span>★</span> N/A
            </div>
            <button type="button" class="card-fav-btn${isFav ? ' active' : ''}" id="card-fav-${index}" title="${isFav ? 'Remove from Favorites' : 'Add to Favorites'}">${isFav ? '❤️' : '🤍'}</button>
            ${buildStatusTagHTML(movie)}
            <img src="${upgradePosterQuality(movie.poster) || POSTER_PLACEHOLDER_LOADING}" id="card-poster-${index}" alt="${escapeAttr(stripYearSuffix(movie.title))}" referrerpolicy="no-referrer" decoding="async" onerror="handlePosterImgError(this)">
        </div>
        <div class="movie-details"><p class="movie-title">${serialNumber}. ${escapeHtml(stripYearSuffix(movie.title) || 'Untitled')}${getCardYearLabel(movie) ? ` <span class="movie-card-year">(${escapeHtml(getCardYearLabel(movie))})</span>` : ''}</p></div>
        `;

        card.addEventListener('click', () => openMovieModal(movie));
        const favBtn = card.querySelector(`#card-fav-${index}`);
        if (favBtn) {
            favBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                toggleFavoriteMovie(movie, favBtn);
            });
        }
        grid.appendChild(card);
    });

    runWithConcurrencyLimit(paginatedMovies, 4, async (movie, index) => {
        const [tmdb, omdb] = await Promise.all([
            getFullTMDBDetails(movie),
            getOMDbDetails(movie)
        ]);

        // Fetch shesh hobar age grid bodle gele (page/filter change) purono task notun card-e bhul poster
        // boshato. Tai lekhar aage check kori je ei index-er card-e shotti ei movie-i ache kina.
        const imgEl = document.getElementById(`card-poster-${index}`);
        const ratingEl = document.getElementById(`card-rating-${index}`);
        const ownerCard = imgEl ? imgEl.closest('.movie-card') : null;
        if (!ownerCard || ownerCard.dataset.movieId !== String(movie.id)) return;

        const resolvedPoster = movie.poster || (tmdb && tmdb.poster) || (omdb && omdb.poster) || null;
        if (imgEl && resolvedPoster) {
            imgEl.src = upgradePosterQuality(resolvedPoster);
        }

        const finalRating = getSmartRating(tmdb, omdb);
        if (ratingEl && finalRating !== "N/A") {
            ratingEl.innerHTML = `<span>★</span> ${finalRating}`;
        }
    });

    renderPaginationControls(movies, page);
}

function getFileTypeBadge(link, label = '', fileType = '') {
    // Admin file type select-e jei type deya hoyeche sheta-i age use hoy
    const explicit = String(fileType || '').toLowerCase();
    if (['zip', 'mkv', 'mp4', 'rar'].includes(explicit)) return explicit.toUpperCase();
    const fullText = (String(link || '') + ' ' + String(label || '')).toLowerCase();

    if (fullText.includes('mkv')) return 'MKV';
    if (fullText.includes('rar')) return 'RAR';
    if (fullText.includes('7z'))  return '7Z';
    if (fullText.includes('mp4')) return 'MP4';

    return 'ZIP';
}

// ==================== MODAL WINDOW (BULLETPROOF & NON-BLOCKING) ====================

async function openMovieModal(movie) {
    // Homepage-er "1M+ Movies & TV Shows" search player-e (jodi kono
    // alada window/tab na, ei-i page-e) video chalu thakte thakte user onno
    // kono movie/series-er details page (ei modal) khulle - shei video-take
    // pause/stop kore deya hoy, jate background-e onno video-o baja-i na
    // thake. Notably eta shudhu video-take thumbnail-e ferot pathay, gোটা
    // massive-watch section-take hide/collapse kore na - eta jekhaneই thakuk
    // (page-e) shobshomoy dekha jabe.
    pauseMassiveWatchIfPlaying();

    const modalOverlay = document.getElementById('movieModalOverlay');
    const modalBox = document.getElementById('modalDynamicBox');

    currentModalMovie = movie; 

    modalOverlay.style.display = 'flex';
    document.body.classList.add('modal-open');
    setMovieModalUrlParam(movie); // URL-e ?movie=<id> - refresh dile-o ei details page-i thakbe

    // Series hole "series", na hole "movie" dekhabe
    const loadingKind = (movie.tmdbType === 'tv' || movie.type === 'tv' || /series/i.test(movie.category || '')) ? 'series' : 'movie';
    modalBox.innerHTML = `
        <span class="modal-close-btn" onclick="closeMovieModal()">✖</span>
        <div style="text-align: center; padding: 24px 20px; color: #fff;">
            <h2 style="font-size: 20px; margin-bottom: 8px;">🔄 Fetching Data...</h2>
            <p style="color: #aaa; margin: 0;">Please wait while we load the ${loadingKind} details.</p>
        </div>
    `;

    let title = stripYearSuffix(movie.title) || "N/A";
    let poster = movie.poster || POSTER_PLACEHOLDER_MISSING;
    let year = movie.year || "N/A";
    let genre = movie.genre || "Drama";
    let plot = movie.plot || "No plot description available.";
    let director = movie.director || "N/A";
    let writer = movie.writer || "N/A";
    let cast = movie.cast || "N/A";
    let tagline = movie.tagline || "";
    let releaseDate = "N/A";
    let contentRating = "NR"; 
    let tmdbUrl = `https://www.themoviedb.org/search?query=${encodeURIComponent(title)}`;
    let budgetFormatted = "N/A";
    let revenueFormatted = "N/A";
    
    let fetchedImdbId = extractImdbId(movie.imdbId) || null;
    let smartRating = "N/A";
    let awards = "N/A";

    const isTV = movie.tmdbType === 'tv';

    // Admin panel-e TMDB ID field-e manually ID deya thakle shuru-te seta-i use kora
    // hoy, kintu deya na thakle - thik jevabe trailer/poster/original title-er jonno
    // TMDB-te auto-search (title/searchName ba IMDb ID diye) hoy, shei ekই auto-search
    // (resolveTmdbMatch(), niche tmdb.id hishebe result ashe) theke paoa ID-i Watch
    // Button-er jonno use kora hobe - admin-ke ID hate boshate hobe na.
    let resolvedTmdbId = movie.tmdbId || null;

    // Admin panel theke manually YouTube link/ID disol thakle seta-i shobar age priority
    // pabe - TMDB/YouTube auto-search shudhu tokhon-i chole jokhon eta deya nei ba
    // eta theke video ID ber kora jayni. Series-er khetre (isTV) proti-season manual
    // trailer (movie.seasonTrailers) thakle segula ei legacy shingle-link-er cheye
    // age priority pabe - shei check porer dike (tmdb resolve howar por) kora hoy.
    const manualTrailerId = extractYoutubeVideoId(movie.trailerLink);
    let trailerKey = manualTrailerId || null;
    let trailerThumbOverride = null; // manual per-season trailer thumbnail (series only)
    let trailerTvId = null;
    let trailerSeasonCount = getMaxManualSeasonNumber(movie) || null;
    let trailerSelectedSeason = null;
    let trailerAvailableSeasons = null; // trailer-ache-emon season-gulo (null = shob season)

    let durationOrSeasonPill = movie.runtime || "N/A";

    if (isTV) {
        let seasonsCount = Math.max(
            (movie.downloadBlocks ? movie.downloadBlocks.length : 1),
            getMaxManualSeasonNumber(movie)
        );
        durationOrSeasonPill = seasonsCount > 1 ? `${seasonsCount} Seasons` : `${seasonsCount} Season`;
    }

    if (!tagline && title.includes(":")) tagline = title.split(":").slice(1).join(":").trim();
    if (!tagline) tagline = genre;

    const metaSubtitle = `${genre} ${releaseDate !== "N/A" ? '| ' + releaseDate : ''}`;
    let imdbUrl = fetchedImdbId ? `https://www.imdb.com/title/${fetchedImdbId}/` : `https://www.imdb.com/find/?q=${encodeURIComponent(title)}`;
    const googleUrl = `https://www.google.com/search?q=${encodeURIComponent(title)}`;

    const viewsCount = Number(movie.views) || 0;
    const uploadedAt = movie.created_at || movie.createdAt || null;
    const uploadedAtLabel = formatTimeAgo(uploadedAt);

let downloadHTML = '';
    if (Array.isArray(movie.downloadBlocks) && movie.downloadBlocks.length > 0) {
        movie.downloadBlocks.forEach((sec, idx) => {

            // 0. Coming soon season: download/copy button-er jaygay "Waiting" message
            if (sec.comingSoon) {
                const cLabel = comingSoonLabel(String(sec.label || '').replace(/^⚡\s*/g, ''), sec.season || idx + 1);
                downloadHTML += `
                <div class="season-box-item season-coming-soon">
                    <div class="season-box-header" style="cursor:default;">
                        <span>${DOWNLOAD_HEADER_ICON} ${escapeHtml(cLabel)}</span>
                    </div>
                    <div class="season-coming-soon-body">${comingSoonStatusHTML(sec, idx)}</div>
                </div>
                `;
                return;
            }

            // 1. (Multiple Items in Season)
        if (Array.isArray(sec.items) && sec.items.length > 0) {
            sec.items.forEach((it, iIdx) => {
                const uid = `${idx}-${iIdx}`;
                
                // Media file hole "Complete" na dekhiye episode range dekhano hoy (jemon "E01-03 Added")
                const mediaTag = it.zipKind === 'media' ? mediaEpisodeTagFromFiles(it.zipFiles, sec.season || idx + 1) : '';
                const seasonLabel = mediaTag
                    ? String(sec.label || `Season ${sec.season || idx + 1} Complete 720p`).replace(/\bComplete\b/i, mediaTag)
                    : (sec.label || `Season ${sec.season || idx + 1} Complete 720p`);
                // Season label-e (jemon "Season 1 Complete 720p") already quality
                // thakte pare - item-er nijer quality dropdown theke asha quality
                // jog korar age label theke purono quality token soriye newa hocche,
                // na hole "720p 720p" er moto duplicate dekhabe. Ekhi season-er
                // vinno vinno file-e vinno quality thakleo eta thik moto dekhabe.
                const seasonLabelNoQuality = seasonLabel.replace(/\b(360p|480p|720p|1080p|2160p|4k)\b/gi, '').replace(/\s+/g, ' ').trim();
                const rawHeader = it.quality ? `${seasonLabelNoQuality} ${it.quality}`.trim() : seasonLabel;
                
                // Strip any size already baked into the label (e.g. "...720p [350MB]") so it can't be shown twice
                // Also strip a leading "Download Link" prefix — series/season headers shouldn't show it
                const cleanHeaderLabel = rawHeader.replace(/^⚡\s*/g, '').replace(/^Download Link\s*/i, '').replace(/\s*\[[^\]]*\]\s*$/, '').trim();
                
                // ZIP scan theke ei item-er mot file size (sob file-er jog); na thakle admin-er deya size
                const scannedZipBytes = Array.isArray(it.zipFiles) ? it.zipFiles.reduce((sum, f) => sum + (Number(f.size) || 0), 0) : 0;
                const sizeText = scannedZipBytes ? ` [${formatZipBytes(scannedZipBytes)}]` : (it.size ? ` [${it.size}]` : '');
                
                const fileTypeLabel = getFileTypeBadge(it.link, `${sec.label || ''} ${it.quality || ''}`, it.fileType);

                downloadHTML += `
                <div class="season-box-item">
                    <div class="season-box-header" data-label="${escapeAttr(cleanHeaderLabel + sizeText)}" onclick="toggleAccordion('dl-body-${uid}')">
                        <span>${DOWNLOAD_HEADER_ICON} ${cleanHeaderLabel}${sizeText}</span>
                        <div class="season-badges-right">
                            <span class="badge-icon-list">${fileTypeLabel}</span>
                        </div>
                    </div>
                    <div class="season-download-body" id="dl-body-${uid}">
                        <div class="download-button-group">
                            <a href="${it.link}" target="_blank" class="btn-zip-download" id="dl-link-${uid}" onclick="incrementMovieViews(currentModalMovie); logDownloadHistory(currentModalMovie, '${jsAttrStr(cleanHeaderLabel + sizeText)}')">Download ${fileTypeLabel}</a>
                            <button type="button" class="btn-copy-link" onclick="copyDownloadLink('dl-link-${uid}', this)">Copy Link</button>
                        </div>
                    </div>
                </div>
                `;
            });
        }
            
            // 2. (Single Movie Link)
            else if (sec.link) {
                // Strip any size already baked into the label (e.g. "720p [517MB]") so it can't be shown twice
                let cleanLabel = (sec.label || '').replace(/^⚡\s*/g, '').replace(/\s*\[[^\]]*\]\s*$/, '').trim();
                if (isTV) {
                    // Series/season entries should never show a "Download Link" prefix
                    cleanLabel = cleanLabel.replace(/^Download Link\s*/i, '').trim();
                } else {
                    // Backfill "Download Link " prefix for older movie entries saved before this was added
                    if (cleanLabel && !/^Download Link/i.test(cleanLabel)) {
                        cleanLabel = `Download Link ${cleanLabel}`;
                    }
                }
                const sizeText = sec.size ? ` [${sec.size}]` : '';
   
                const fileTypeLabel = getFileTypeBadge(sec.link, sec.label || '', sec.fileType);

                downloadHTML += `
                <div class="season-box-item">
                    <div class="season-box-header" data-label="${escapeAttr(cleanLabel + sizeText)}" onclick="toggleAccordion('dl-body-${idx}')">
                        <span>${DOWNLOAD_HEADER_ICON} ${cleanLabel}${sizeText}</span>
                        <div class="season-badges-right">
                            <span class="badge-icon-list">${fileTypeLabel}</span>
                        </div>
                    </div>
                    <div class="season-download-body" id="dl-body-${idx}">
                        <div class="download-button-group">
                            <a href="${sec.link}" target="_blank" class="btn-zip-download" id="dl-link-${idx}" onclick="incrementMovieViews(currentModalMovie); logDownloadHistory(currentModalMovie, '${jsAttrStr(cleanLabel + sizeText)}')">Download ${fileTypeLabel}</a>
                            <button type="button" class="btn-copy-link" onclick="copyDownloadLink('dl-link-${idx}', this)">Copy Link</button>
                        </div>
                    </div>
                </div>
                `;
            }
        });
    }

    // Best-effort background check — fires and forgets, doesn't block the modal
    autoCheckDownloadLinks(movie);

    const fastServersList = (Array.isArray(movie.fastServers) && movie.fastServers.length > 0) 
        ? movie.fastServers 
        : DEFAULT_FAST_SERVERS;

let fastServersHTML = '';
fastServersList.forEach((fs, fIdx) => {
    const cleanFsLabel = (fs.label || '').replace(/^⚡\s*/g, '');

    fastServersHTML += `
    <div class="season-box-item fast-server-box">
        <div class="season-box-header" onclick="toggleAccordion('fs-body-${fIdx}')">
            <span>⚡ ${cleanFsLabel}</span>
            <div class="season-badges-right"><span class="badge-icon-list">WEB</span></div>
        </div>
        <div class="season-download-body" id="fs-body-${fIdx}">
            <div class="download-button-group">
                <a href="${fs.link}" target="_blank" class="btn-zip-download" id="fs-link-${fIdx}">Downloader Online</a>
            </div>
        </div>
    </div>
    `;
});

    function renderModalContent(finalRating = "N/A") {
        if (document.getElementById('movieModalOverlay').style.display !== 'flex') return;

        // N/A / khali thakle shei row/field ta hide kore dao (auto-detect na hole dekhabe na)
        const hasVal = (v) => v !== undefined && v !== null && String(v).trim() !== "" && String(v).trim().toUpperCase() !== "N/A";

        const directorRow = hasVal(director) ? `<div id="modalDirectorDiv"><strong>DIRECTOR</strong> ${director}</div>` : '';
        const writerRow = hasVal(writer) ? `<div id="modalWriterDiv"><strong>WRITER</strong> ${writer}</div>` : '';
        const castRow = hasVal(cast) ? `<div id="modalCastDiv"><strong>CAST</strong> ${cast}</div>` : '';
        const awardsRow = hasVal(awards) ? `<div><strong>AWARDS</strong> <span id="modalAwardsVal">${awards}</span></div>` : '';
        const budgetRow = hasVal(budgetFormatted) ? `<div class="meta-inline-item" id="modalBudgetDiv"><strong>BUDGET</strong> ${budgetFormatted}</div>` : '';
        const revenueRow = hasVal(revenueFormatted) ? `<div class="meta-inline-item" id="modalRevenueDiv"><strong>REVENUE</strong> ${revenueFormatted}</div>` : '';
        const budgetRevenueGroup = (budgetRow || revenueRow) ? `<div class="meta-inline-group">${budgetRow}${revenueRow}</div>` : '';

        const trailerThumbUrl = trailerThumbOverride || movie.trailerThumb || (trailerKey ? `https://img.youtube.com/vi/${trailerKey}/maxresdefault.jpg` : '');

        // Series-er khetre ekta Season dropdown dekhano hoy, jate user chaile onno
        // (age-r) season-er trailer-o dekhte pare - default-e latest season select kora thake.
        let trailerSeasonSelectorHTML = '';
        const seasonList = trailerAvailableSeasons || (trailerSeasonCount ? Array.from({ length: trailerSeasonCount }, (_, i) => i + 1) : []);
        if (isTV && trailerTvId && seasonList.length > 1) {
            let seasonOptionsHTML = '';
            seasonList.forEach(s => {
                seasonOptionsHTML += `<option value="${s}" ${s === trailerSelectedSeason ? 'selected' : ''}>Season ${s}</option>`;
            });
            trailerSeasonSelectorHTML = `
            <div class="trailer-season-row">
                <label for="trailerSeasonSelect">Trailer:</label>
                <select id="trailerSeasonSelect" class="trailer-season-select" data-tvid="${trailerTvId}" onchange="changeModalTrailerSeason(this)">
                    ${seasonOptionsHTML}
                </select>
            </div>`;
        }

        const trailerBodyInnerHTML = trailerKey ? `
            <div class="trailer-thumb-wrap" onclick="playModalTrailer(this)">
                <img class="trailer-thumb-img" src="${trailerThumbUrl}" data-ytid="${trailerKey || ''}" data-thumb-tier="maxres" alt="${escapeAttr(title)} Trailer" loading="lazy" onload="handleTrailerThumbLoad(this)" onerror="handleTrailerThumbError(this)">
                <button type="button" class="trailer-play-btn" aria-label="Play trailer">▶</button>
            </div>
            <div class="trailer-label">Watch Trailer</div>
        ` : (trailerSeasonSelectorHTML ? buildTrailerComingSoonHTML('Trailer not added yet', buildSeasonTrailerSearchQuery(movie.title, trailerSelectedSeason || 1)) : '');

        // Admin panel theke Trailer "Off" kora thakle (movie.trailerEnabled === false)
        // Trailer box-i dekhano hobe na (auto/manual kono trailer-i na). Column-er
        // value null/undefined/true hole age-r moto trailer dekhabe.
        const trailerIsOff = movie.trailerEnabled === false;
        const trailerHTML = (!trailerIsOff && (trailerKey || trailerSeasonSelectorHTML)) ? `
        <div class="trailer-box" id="trailerBox" data-ytid="${escapeAttr(trailerKey || '')}" data-thumb="${escapeAttr(trailerThumbUrl)}">
            ${trailerSeasonSelectorHTML}
            <div id="trailerBoxBody">${trailerBodyInnerHTML}</div>
        </div>
        ` : '';

        // "Watch Now" box - shudhu tokhon-i show hobe jokhon effective watch link
        // paoa jay. Series (TV)-er khetre admin panel-e (Watch Button tab) kono
        // season-er jonno manually "Custom Watch Link" add kora thakle
        // (movie.watchSeasonLinks) - segula-r modhye shobcheye notun (highest)
        // season-take default hishebe dhora hoy (user pore "Online Watch"
        // box-er Season dropdown diye onno season-o select korte parbe, Trailer
        // tab-er season dropdown-er ekdom ekই bhabe). Kono manual season-link
        // na thakle - purono (legacy) shingle "watchLink" field-i (thakle)
        // byabohar hoy, jate age-theke shet-up kora movie/series-o bhenge na
        // jay. Custom link (season-wise ba legacy, jekono-ta) shobar age
        // priority pabe. Na thakle, admin panel-e Watch Button "On" kora
        // thakle (movie.watchEnabled), TMDB-r ID diye vidly.pro-er URL
        // auto-generate hoy - eta trailer/poster/original title-er moto-i TMDB
        // theke auto-search kore paoa (resolvedTmdbId, title/IMDb ID diye khoja
        // hoy) - admin-ke TMDB ID field-e hate kore ID boshate hoy na (dile seta-o
        // priority pabe). Content type (Movie/TV Series) onujayi URL-er path-o
        // thik shei onujayi bosbe (movie hole "movie/{tmdbId}", series hole
        // "tv/{tmdbId}/1/1"). Watch Button Off thakle ba TMDB match-i na paile
        // (resolvedTmdbId na thakle) ei goto box-i render hobe na, mane Watch
        // button kokhono dekhabe na.
        const manualWatchFallback = isTV ? resolveManualSeasonWatchLinkFallback(movie, isTV, null) : null;
        const legacyWatchLink = (movie.watchLink && String(movie.watchLink).trim()) || null;
        const customWatchLink = (manualWatchFallback && manualWatchFallback.link) || legacyWatchLink;
        // Series (TV)-er khetre vidly.pro-er embed URL-e season/episode-o dorkar hoy
        // (jemon: "tv/{tmdbId}/1/1"), shudhu "tv/{tmdbId}" dile embed kaj kore na.
        // Ei auto-embed URL-ta shudhu tokhon-i lage jokhon admin kono manual link
        // (season-wise ba legacy) deyni - tai eta shobshomoy Season 1, Episode 1
        // use kore (movie-r khetre age-r moto-i thake).
        const autoWatchLink = (!customWatchLink && movie.watchEnabled && resolvedTmdbId)
            ? (isTV
                ? `https://vidly.pro/tv/${encodeURIComponent(resolvedTmdbId)}/1/1`
                : `https://vidly.pro/movie/${encodeURIComponent(resolvedTmdbId)}`)
            : null;
        const effectiveWatchLink = customWatchLink || autoWatchLink;

        // Watch link paoa gele-o button-ta shathe shathe boshano hoy na - age
        // background-e ekta reachability check (verifyAndRenderWatchBox, "download
        // link auto-check"-er moto shudhu domain/server shompurno unreachable kina
        // dekhe) chalano hoy, seta pass korleই ei khali placeholder-er bhitore
        // asol Watch box boshe (nicher <script> chalanor por). Fole domain/server-i
        // jodi shompurno down thake, Watch button ekdom show-i hobe na.
        // NOTE (limitation): browser-er cross-origin (CORS) restriction-er karone
        // domain live thakle o oi nirdishto video/episode-ta আসলেই paoa jacche
        // kina (server "not found"/"content unavailable" HTML page dilewhole seta-o
        // ekta shadharon 200 response) seta client-side theke shotik bhabe dekha
        // shomvob na - tai shudhu "domain/server shomponno unreachable" case-e-i
        // best-effort-e button hide kora hoy, "wrong/missing video kintu domain live"
        // case-ta 100% dhora jabe na.
        // "Online Watch" ekhon nijer alada box-e thake (download list-er box theke
        // shomponno alada) - tai link/auto-embed kono-tai na paile eijonno wrapper
        // box-taই render kora hoy na (na hole khali box dekha jeto). Reachability
        // check cholte cholte (background-e, 2-3 minute porjonto shomoy lagte
        // pare) - age eituku shomoy-e box-ta ekdom khali/ফাঁকা dekhaতo (user
        // confuse hoye bhabto page bhanga), tai ekhon shuru-teই ekta "⚡ Online
        // Watch" header + choto spinner-shoho loading obostha dekhano hoy - check
        // shesh hole eta ashol interactive box diye (paওয়া gele) replace hoye
        // jay, na hole shompurno wrapper-take hide/remove kore deya hoy.
        const watchHTML = effectiveWatchLink
            ? '<div class="season-accordion-group watch-accordion-group"><div id="watchBoxContainer"><div class="season-box-item watch-box watch-box-loading"><div class="season-box-header" style="cursor:default;"><span>⚡ Online Watch</span><span class="watch-loading-spinner" aria-hidden="true"></span></div></div></div></div>'
            : '';
        // Note: trailer resolve na hole (TMDB-e video nei, YouTube quota shesh, etc.)
        // ekhon r kono user-facing error box dekhano hoy na - trailer box-ta chupchap
        // hide thake. Asol karon (HTTP status + response body) console-e already log
        // kora ache (`lastYoutubeTrailerError` variable-e o dhora ache) - shudhu
        // developer DevTools console kholeই seta dekhte pabe, shob visitor na.

        modalBox.innerHTML = `
        <span class="modal-close-btn" onclick="closeMovieModal()">✖</span>
        <div class="movie-summary-card">
            <div class="card-poster-side">
                <div class="card-rating-badge-overlay" id="modalRatingBadge">
                    <span class="star-icon">★</span>
                    <span id="modalRatingVal">${finalRating}</span>/10
                </div>
                ${buildStatusTagHTML(movie)}
                <img src="${upgradePosterQuality(poster)}" id="modalPosterImg" alt="${title}" referrerpolicy="no-referrer" onerror="handlePosterImgError(this)">
            </div>
            <div class="card-header-info">
                <h1 class="card-movie-title">${title}${getCardYearLabel(movie) ? ` <span class="movie-card-year">(${escapeHtml(getCardYearLabel(movie))})</span>` : ''}</h1>
                ${buildOriginalTitleLineHTML(movie)}
                <p class="card-tagline" id="modalTagline">${tagline}</p>
                <p class="card-meta-subtitle">${genre} ${releaseDate !== "N/A" ? '| ' + releaseDate : ''}</p>
                <div class="card-stats-row">
                <span id="modalOngoingSlot">${ongoingBadgeHTML(movie)}</span>
                    ${uploadedAtLabel ? `
                    <span class="stat-item">
                        <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.6"/><path d="M12 7V12L15.5 14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
                        ${uploadedAtLabel}
                    </span>
                    <span class="stat-dot">•</span>` : ''}
                    <span class="stat-item stat-item-comments" id="modalCommentsBtn" onclick="scrollToComments()">
                        <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>
                        <span id="modalCommentsCountVal">Comments</span>
                    </span>
                    <span class="stat-dot">•</span>
                    <span class="stat-item">
                        <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M2 12C2 12 5.5 5.5 12 5.5C18.5 5.5 22 12 22 12C22 12 18.5 18.5 12 18.5C5.5 18.5 2 12 2 12Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.75" stroke="currentColor" stroke-width="1.6"/></svg>
                        <span id="modalViewsVal">${formatViewCount(viewsCount)}</span>
                    </span>
                </div>
                <div class="card-pills-row">
                    <span class="card-pill">${year}</span>
                    <span class="card-pill" id="modalContentRating">${contentRating}</span>
                    <span class="card-pill">${durationOrSeasonPill}</span>
                </div>
            </div>
            <div class="card-body-info">
                <p class="card-plot-text" id="modalPlotText">${plot}</p>
                <div class="card-meta-list">
                    ${directorRow}
                    ${writerRow}
                    ${castRow}
                    ${awardsRow}
                    ${budgetRevenueGroup}
                </div>
                <div class="card-actions-row">
                    <button type="button" id="modalFavoriteBtn" class="btn-favorite-action${isMovieFavorited(movie.id) ? ' active' : ''}" onclick="toggleFavoriteMovie(currentModalMovie, document.getElementById('modalFavoriteBtn'))">${isMovieFavorited(movie.id) ? '❤️ In Favorites' : '🤍 Add to Favorites'}</button>
                    <a href="${imdbUrl}" id="modalImdbBtn" target="_blank" class="btn-imdb-action">IMDb</a>
                    <a href="${tmdbUrl}" id="modalTmdbBtn" target="_blank" class="btn-tmdb-action">TMDb</a>
                    <a href="${googleUrl}" target="_blank" class="btn-google-action">Google it!</a>
                    <span class="hide-modal-link" onclick="closeMovieModal()">Hide</span>
                </div>
            </div>
        </div>
        <div class="download-info-section">
            <div class="section-green-heading">Download ${escapeHtml(title)}${getCardYearLabel(movie) ? ' (' + escapeHtml(getCardYearLabel(movie)) + ')' : ''} Info:</div>
            <ul class="series-info-list">
                <li>• <strong>Full Name:</strong> ${escapeHtml(title)}${getCardYearLabel(movie) ? ' (' + escapeHtml(getCardYearLabel(movie)) + ')' : ''}</li>
                <li>
                    <div class="clamped-text-box" id="audioLangText">• <strong>Audio:</strong> ${movie.languages || 'N/A'}</div>
                    <button type="button" class="toggle-more-btn" id="audioLangToggleBtn" onclick="toggleMoreLess('audioLangText','audioLangToggleBtn')">More</button>
                </li>
                <li>
                    <div class="clamped-text-box" id="subsLangText">• <strong>Subtitles:</strong> ${movie.Subtitles || movie.subtitles || 'N/A'}</div>
                    <button type="button" class="toggle-more-btn" id="subsLangToggleBtn" onclick="toggleMoreLess('subsLangText','subsLangToggleBtn')">More</button>
                </li>
                <li>• <strong>Quality:</strong> <span class="badge-quality">${getMovieQualityBadge(movie)}</span> ${buildPublicZipButtonsHTML(movie)}</li>
            </ul>
        </div>
        ${trailerHTML}
        ${watchHTML}
        <div class="season-accordion-group">
            ${downloadHTML}
            ${fastServersHTML}
        </div>
        ${renderCommentsSectionShell()}
        `;
        setupExpandableText('audioLangText', 'audioLangToggleBtn');
        setupExpandableText('subsLangText', 'subsLangToggleBtn');
        initCommentsSection(movie);
        // Admin manually watch link dile (customWatchLink) Server 01/02 bar dekhano hobe na -
        // tai box-e TMDB ID boshano hoy na (Server bar shudhu TMDB ID thakle-i ashe).
        // Shudhu auto (TMDB-based) link hole-i Server 01/02 switcher thakbe.
        verifyAndRenderWatchBox(movie, effectiveWatchLink, title, poster, { id: customWatchLink ? null : resolvedTmdbId, isTV });
        liveOngoingCheck(movie, resolvedTmdbId);
    }

    // Age ei "isRendered" flag-ta timeout-fallback render howar por SHOB
    // SHOMOY true hoye thakto, ar tarpor je asol TMDB+OMDb data ashto (Promise.all
    // resolve hoile) seta-o `if (!isRendered)` check-e আটকে গিয়ে কখনো
    // apply/re-render hoto na - ফলে trailer (specially jokhon per-season TMDB video
    // na thakay YouTube search porjonto lagto, jate 1.5s timeout-er cheye beshi
    // shomoy lagto) shudhu-i "Coming Soon" dekhiye ATKE thakto, real trailer
    // pore paoya gele-o r kokhono dekhano hoto na. Ekhon "fallbackRendered" shudhu
    // timeout-ta EKBAR-i fire hoy eta nishchit korte byabohar hocche - asol
    // TMDB/OMDb data ashar por (deri hole-o) shobshomoy notun kore render hobe,
    // jate trailer/rating/cast ইত্যাদি shob field-i shesh porjonto thik data-ta pay.
    let fallbackRendered = false;
    const forceTimeout = setTimeout(() => {
        if (!fallbackRendered) {
            fallbackRendered = true;
            // TMDB response 1.5s-er modhye na ashle amra ei fallback render-e chole jai -
            // kintu tar age-o admin-er manually deya season trailer thakle seta lagiye
            // newa hoy, na hole TMDB slow/fail hoile trailer box-i miss hoye jeto.
            const fb = resolveManualSeasonTrailerFallback(movie, isTV, null);
            if (fb) {
                if (fb.key) trailerKey = fb.key;
                if (fb.thumb) trailerThumbOverride = fb.thumb;
                trailerSelectedSeason = fb.season;
                trailerTvId = movie.tmdbId || null;
            }
            renderModalContent("N/A");
        }
    }, 1500);

    try {
        const [tmdb, omdb] = await Promise.all([
            getFullTMDBDetails(movie).catch(() => null),
            getOMDbDetails(movie).catch(() => null)
        ]);

        clearTimeout(forceTimeout);
        // Ei fetch-ta shesh howar age-i user onno kono movie-r modal khule fele
        // thakle (currentModalMovie ekhon ar ei movie na) - ei purono/stale
        // result-ta notun modal-er upore giye bhul kore boshe pore na, tai
        // eikhane thamiye deya hoy.
        if (currentModalMovie !== movie) return;

        if (tmdb) {
            // Tumi poster link dile TMDB seta r overwrite korbe na
            if (tmdb.poster && !movie.poster) poster = tmdb.poster;
            if (tmdb.plot) plot = tmdb.plot;
            if (tmdb.tagline) tagline = tmdb.tagline;
            if (tmdb.contentRating) contentRating = tmdb.contentRating;
            if (tmdb.director && tmdb.director !== "N/A") director = tmdb.director;
            if (tmdb.writer && tmdb.writer !== "N/A") writer = tmdb.writer;
            if (tmdb.cast && tmdb.cast !== "N/A") cast = tmdb.cast;
            if (tmdb.budget) budgetFormatted = formatCurrency(tmdb.budget);
            if (tmdb.revenue) revenueFormatted = formatCurrency(tmdb.revenue);
            if (tmdb.id) tmdbUrl = `https://www.themoviedb.org/${tmdb.mediaType}/${tmdb.id}`;
            if (tmdb.id) resolvedTmdbId = tmdb.id;
            if (!manualTrailerId && tmdb.trailerKey) trailerKey = tmdb.trailerKey;
            if (!manualTrailerId && tmdb.trailerThumb) trailerThumbOverride = tmdb.trailerThumb;
            if (!fetchedImdbId && tmdb.imdbId) {
                fetchedImdbId = tmdb.imdbId;
                imdbUrl = `https://www.imdb.com/title/${fetchedImdbId}/`;
            }

            // --- NEW FIXES FOR GENRES, YEAR, AND RUNTIME/SEASONS ---
            if (tmdb.genre && tmdb.genre !== "N/A") genre = tmdb.genre;
            if (tmdb.year && tmdb.year !== "N/A") year = tmdb.year;
            if (tmdb.releaseDate && tmdb.releaseDate !== "N/A") releaseDate = tmdb.releaseDate;

            if (tmdb.mediaType === 'tv' || isTV) {
                // TMDB koto season dekhacche shetar shathe admin manually koto
                // number porjonto season trailer add koreche - dutor modhye
                // je-ta boro, shei-ta-i final season count hisebe dhora hoy.
                // Na hole TMDB-e data mismatch/wrong match thakle (jemon Money
                // Heist-er khetre hoyechilo, TMDB kom season dekhachilo) admin-er
                // manually add kora shesh 1-2ta season-er trailer dropdown-e
                // ashto na.
                const finalSeasonCount = Math.max(tmdb.numberOfSeasons || 0, getMaxManualSeasonNumber(movie));
                if (finalSeasonCount > 0) {
                    durationOrSeasonPill = finalSeasonCount > 1 ? `${finalSeasonCount} Seasons` : `1 Season`;
                    trailerSeasonCount = finalSeasonCount;
                }
                if (tmdb.id) trailerTvId = tmdb.id;
                if (tmdb.latestSeasonNumber) trailerSelectedSeason = tmdb.latestSeasonNumber;

                // Series-er khetre admin panel theke ei nirdishto (latest) season-er
                // jonno manually trailer deya thakle, seta shob kichur cheye age
                // priority pabe - legacy shingle trailerLink ba TMDB/YouTube auto
                // trailer-o override kore dey.
                const manualSeasonTrailer = getManualSeasonTrailer(movie, trailerSelectedSeason);
                if (manualSeasonTrailer) {
                    if (manualSeasonTrailer.key) trailerKey = manualSeasonTrailer.key;
                    if (manualSeasonTrailer.thumb) trailerThumbOverride = manualSeasonTrailer.thumb;
                }
            } else {
                if (tmdb.runtime && tmdb.runtime !== "N/A") {
                    durationOrSeasonPill = convertRuntimeToHours(tmdb.runtime);
                }
            }
            // -------------------------------------------------------
        }

        // Series-er jonno shudhu oi season-gulo dekhabe jader trailer ekhon paoya jay.
        // Trailer release na hole oi season-er number dropdown-e ashbe na.
        if (isTV && trailerTvId && trailerSeasonCount && trailerSeasonCount > 0) {
            // Released season-gulo dropdown-e thakbe (season-er trailer na thakleo). YouTube search
            // shudhu selected season-er jonno hobe - sob season-er jonno ekshathe search korle quota sesh hoy.
            trailerAvailableSeasons = Array.from({ length: trailerSeasonCount }, (_, i) => i + 1);
            const sel = trailerAvailableSeasons.includes(trailerSelectedSeason)
                ? trailerSelectedSeason
                : Math.max(...trailerAvailableSeasons);
            trailerSelectedSeason = sel;
            const selInfo = await resolveSeasonTrailerInfo(movie, trailerTvId, sel, sel === trailerSeasonCount);
            if (currentModalMovie !== movie) return;
            trailerKey = selInfo ? selInfo.key : null;
            trailerThumbOverride = selInfo && selInfo.thumb ? selInfo.thumb : null;
        }

        // TMDB shofol hoile-o (upore) kono karone (latestSeasonNumber match na khawa,
        // TMDB-e videos na thaka, ইত্যাদি) trailerKey ekhono set na hole - shesh
        // upay hishebe admin-er manually deya season trailer (thakle) lagiye newa hoy,
        // jate manually add kora trailer/teaser kokhono chupchap miss na hoy.
        if (isTV && !trailerKey) {
            const fb = resolveManualSeasonTrailerFallback(movie, isTV, trailerSelectedSeason);
            if (fb) {
                if (fb.key) trailerKey = fb.key;
                if (fb.thumb) trailerThumbOverride = fb.thumb;
                trailerSelectedSeason = fb.season;
                trailerTvId = trailerTvId || (tmdb && tmdb.id) || movie.tmdbId || null;
            }
        }

        if (omdb) {
            if (omdb.awards && omdb.awards !== "N/A") awards = omdb.awards;
            // TMDB-e match na paile OMDb (IMDb ID diye) er poster use koro
            if (omdb.poster && !movie.poster && !(tmdb && tmdb.poster)) poster = omdb.poster;
        }

        smartRating = getSmartRating(tmdb, omdb);

        renderModalContent(smartRating);
    } catch (err) {
        console.error("Modal fetch error:", err);
        clearTimeout(forceTimeout);
        if (currentModalMovie !== movie) return;
        const fb = resolveManualSeasonTrailerFallback(movie, isTV, trailerSelectedSeason);
        if (fb) {
            if (fb.key) trailerKey = fb.key;
            if (fb.thumb) trailerThumbOverride = fb.thumb;
            trailerSelectedSeason = fb.season;
            trailerTvId = trailerTvId || movie.tmdbId || null;
        }
        renderModalContent("N/A");
    }
}

function toggleMoreLess(textId, btnId) {
    const textEl = document.getElementById(textId);
    const btnEl = document.getElementById(btnId);
    if (!textEl || !btnEl) return;
    const isExpanded = textEl.classList.toggle('expanded');
    btnEl.textContent = isExpanded ? 'Less' : 'More';
}

function setupExpandableText(textId, btnId) {
    const textEl = document.getElementById(textId);
    const btnEl = document.getElementById(btnId);
    if (!textEl || !btnEl) return;

    textEl.classList.remove('expanded');
    btnEl.textContent = 'More';
    btnEl.style.display = 'none';

    const OVERFLOW_TOLERANCE = 2; 
    function checkOverflow() {
        const wasExpanded = textEl.classList.contains('expanded');
        if (wasExpanded) textEl.classList.remove('expanded');
        const isOverflowing = textEl.scrollHeight > textEl.clientHeight + OVERFLOW_TOLERANCE;
        btnEl.style.display = isOverflowing ? 'inline-block' : 'none';
        if (wasExpanded) textEl.classList.add('expanded');
    }

    requestAnimationFrame(() => { requestAnimationFrame(checkOverflow); });
    window.addEventListener('load', checkOverflow, { once: true });
}

// Watch box-e video (iframe) chalu thakle seta remove kore abar age-r
// thumbnail card (play button shoho) ferot boshiye dey - ei ekই logic
// duijaygay lage: (1) box-er nijer ✖ close button-e click korle, (2) "Online
// Watch" section-take accordion hide/collapse kore dile (toggleAccordion,
// nicher shathe dekho) - tai duibar code na likhe alada function-e ber kora
// hoyeche.
// "Online Watch" thumbnail-er (poster/backdrop) upore ekta choto label
// (badge) bosano hoy - eta getManualSeasonWatchBadge()-theke asha
// episode-RANGE text (jemon "EP-(01-02)", admin nijer custom label diye
// thakle seta, na hole auto min-max range) - kono season-e 1-er beshi
// episode-specific manual link na thakle (ba movie hole) ei text khali
// thake, tokhon kono badge dekhano hoy na.
function buildWatchThumbEpisodeBadgeHTML(badgeText) {
    const text = (badgeText || '').trim();
    if (!text) return '';
    return `<span class="watch-thumb-episode-badge">${escapeHtml(text)}</span>`;
}

function resetWatchBoxToThumbnail(box) {
    if (!box) return;
    const bodyEl = box.querySelector('#watchBoxBody');
    if (!bodyEl) return;
    const poster = box.getAttribute('data-poster') || '';
    const title = box.getAttribute('data-title') || '';
    const seasonNum = parseInt(box.getAttribute('data-season'), 10);
    // data-episode-o poRa hoy, jate Episode dropdown change korar por thumbnail
    // rebuild howar shomoy badge-e thik SELECTED episode-er number-i boshe.
    const epAttr = box.getAttribute('data-episode');
    const epNum = epAttr === null || epAttr === '' ? null : parseInt(epAttr, 10);
    const badgeText = Number.isFinite(seasonNum) ? getWatchThumbBadgeText(currentModalMovie, seasonNum, epNum) : '';
    const episodeBadgeHTML = buildWatchThumbEpisodeBadgeHTML(badgeText);
    bodyEl.innerHTML = `
        <div class="trailer-thumb-wrap" onclick="playModalWatch(this)">
            <img class="trailer-thumb-img" src="${poster}" alt="${title} Watch" loading="lazy" onerror="handlePosterImgError(this)">
            ${episodeBadgeHTML}
            <button type="button" class="trailer-play-btn watch-play-btn" aria-label="Play watch">▶</button>
        </div>
    `;
}

function toggleAccordion(id) {
    const el = document.getElementById(id);
    if (!el) return;
    // "Dropdown menu" feel deyar jonno ekhon r shorashori style.display
    // change kora hoy na - "open" class add/remove kore CSS transition
    // (max-height/opacity) diye smooth slide-down/slide-up animation hoy,
    // ar header-er "is-open" class diye dropdown-arrow (thakle) rotate hoy.
    //
    // Query-ta shudhu ei accordion je modal-box-er (movie details page)
    // bhitore ache, shei modal-box-er bhitore-i scope kora hoy - shompurno
    // "document" jure query korle, homepage-er "1M+ Movies & TV Shows"
    // (massive-watch player, jar nijer-o ekta "open" .season-download-body
    // thake) er moto modal-er BAIRE thaka, shompurno onno ekta section-o
    // bhul kore bondho/collapse hoye jeto - jemon: kono content search kore
    // seta play kore, tarpor ONNO ekta movie-r details page-e giye shei
    // notun modal-er kono download/watch accordion-e click korleই, age-r
    // search player-ta (background-e video chalu thaka shotteo) hঠাৎ hide
    // hoye jeto.
    const scope = el.closest('.modal-box') || document;
    const isOpen = el.classList.contains('open');
    scope.querySelectorAll('.season-download-body.open').forEach(item => {
        item.classList.remove('open');
        const hdr = item.previousElementSibling;
        if (hdr && hdr.classList.contains('season-box-header')) hdr.classList.remove('is-open');

        // "Online Watch" button/section hide (collapse) hoye gele - jodi
        // video (iframe) tokhon chalu thake - shudhu CSS-e hide korle iframe
        // DOM-e thekei jay ar background-e audio/video baja-i thake (thik
        // modal close korar shomoy-er ageer bug-tar moto-i). Tai emon
        // obosthay video-take remove kore abar thumbnail card-e ferot niye
        // asha hoy, jate "Online Watch" hide howar shathe shathe video-o
        // shathe shathe pause/stop hoye jay - shudhu nijer header-e abar
        // click korle na, onno kono download/server accordion khulleo
        // (jeta ei "Online Watch" box-take auto-collapse kore dey) ekই
        // bhabe kaj kore.
        if (item.querySelector('.trailer-video-wrap')) {
            const watchBox = item.closest('.watch-box');
            if (watchBox) resetWatchBoxToThumbnail(watchBox);
        }
    });
    if (!isOpen) {
        el.classList.add('open');
        const hdr = el.previousElementSibling;
        if (hdr && hdr.classList.contains('season-box-header')) hdr.classList.add('is-open');
    }
}

// ==================== TRAILER <-> ONLINE WATCH: ekta chalu hole arekta thame ====================
// Online Watch chalu korle trailer auto PAUSE hoy, r watch chalu thakar shomoy trailer-e
// click/play korle watch box bondho hoye (thumbnail-e ferot giye) trailer chale.
function pauseModalTrailer() {
    const f = document.querySelector('#movieModalOverlay #trailerBoxBody iframe');
    if (!f || !f.contentWindow) return;
    try {
        f.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'pauseVideo', args: '' }), '*');
    } catch (e) { /* iframe ekhono load na hole kichu korar nei */ }
}
function closeModalWatchIfPlaying() {
    const f = document.querySelector('#movieModalOverlay .watch-box #watchBoxBody iframe');
    if (!f) return;
    resetWatchBoxToThumbnail(f.closest('.watch-box'));
}

// ==================== AGE-RESTRICTED / NON-EMBEDDABLE TRAILER FIX ====================
// YouTube age-restricted (ba owner embed off kora) video kono website-e embed kore
// chalano jay na - eta YouTube-er nijer niyom, code diye bypass kora shomvob na.
// Tai YouTube IFrame API-r onError diye eta dhore, \"Sorry, this content is
// age-restricted\" screen-er bodole thumbnail + \"Watch on YouTube\" button dekhano hoy.
let ytIframeApiPromise = null;
function loadYouTubeIframeApi() {
    if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
    if (ytIframeApiPromise) return ytIframeApiPromise;
    ytIframeApiPromise = new Promise((resolve, reject) => {
        const prev = window.onYouTubeIframeAPIReady;
        window.onYouTubeIframeAPIReady = () => {
            if (typeof prev === 'function') { try { prev(); } catch (e) {} }
            resolve(window.YT);
        };
        const tag = document.createElement('script');
        tag.src = 'https://www.youtube.com/iframe_api';
        tag.onerror = () => { ytIframeApiPromise = null; reject(new Error('YT API load failed')); };
        document.head.appendChild(tag);
        setTimeout(() => reject(new Error('YT API timeout')), 8000);
    });
    return ytIframeApiPromise;
}

function showTrailerEmbedBlocked(bodyEl, ytId, thumbUrl) {
    if (!bodyEl) return;
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(ytId)}`;
    bodyEl.innerHTML = `<div class="trailer-video-wrap" style="background-image:url('${thumbUrl}');background-size:cover;background-position:center;position:relative;">
        <div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;background:rgba(0,0,0,0.72);text-align:center;padding:16px;">
            <div style="color:#fff;font-size:14px;line-height:1.4;">This trailer is age-restricted, so it can't be played here.</div>
            <a href="${watchUrl}" target="_blank" rel="noopener noreferrer" style="background:#fff;color:#111;font-weight:600;padding:9px 18px;border-radius:999px;text-decoration:none;font-size:14px;">&#9654; Watch on YouTube</a>
        </div>
    </div>`;
}

function watchTrailerEmbedErrors(bodyEl, ytId, thumbUrl) {
    const iframe = bodyEl && bodyEl.querySelector('iframe');
    if (!iframe) return;
    loadYouTubeIframeApi().then(YT => {
        if (!iframe.isConnected) return;
        new YT.Player(iframe, {
            events: {
                onStateChange: (e) => {
                    // 1 = playing: user iframe-er nijer play button-e chaple-o watch bondho hobe
                    if (e && e.data === 1) closeModalWatchIfPlaying();
                },
                onError: (e) => {
                    // 100 = not found/private, 101/150 = embed not allowed (age-restricted-o eta),
                    // 152/153 = embed restriction/config error
                    if ([100, 101, 150, 152, 153].includes(e && e.data) && iframe.isConnected) {
                        showTrailerEmbedBlocked(bodyEl, ytId, thumbUrl);
                    }
                }
            }
        });
    }).catch(() => { /* API load na hole normal iframe-i cholbe */ });
}

// Modal-এর Trailer বক্সে ক্লিক করলে thumbnail-এর জায়গায় YouTube video embed করে
// autoplay শুরু করে দেয় (আগে থেকে iframe লোড না করে শুধু thumbnail দেখিয়ে rakha হয়,
// tai modal khulei extra network/video load hoy na)
function playModalTrailer(el) {
    const box = el.closest('.trailer-box');
    if (!box) return;
    const bodyEl = box.querySelector('#trailerBoxBody');
    if (!bodyEl) return;
    const ytId = box.getAttribute('data-ytid');
    if (!ytId) return;
    closeModalWatchIfPlaying(); // watch chalu thakle bondho hoye thumbnail-e ferot jabe
    const embedUrl = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(ytId)}?autoplay=1&rel=0&enablejsapi=1&origin=${encodeURIComponent(location.origin)}`;
    // Ei site-e COOP/COEP header active thake (ffmpeg.wasm media-scan feature-er jonno
    // proyojon), r shei COEP-r karone third-party YouTube iframe-take browser default-e
    // block kore dei ("refused to connect" dekhায়) - eta youtube-r shomossha na.
    // "credentialless" attribute dile Chrome/Edge-e eta abar kaj kore (COEP bypass hoy
    // ei ekta frame-er jonno), kintu Firefox/Safari-te ei attribute support nei - tai
    // shei browser-e trailer nao chalte pare (iframe block hoye jete pare).
    // Admin panel theke manually thumbnail set kora thakle sheita age priority pabe,
    // na thakle auto YouTube thumbnail fallback hishebe use hobe.
    const thumbUrl = box.getAttribute('data-thumb') || `https://img.youtube.com/vi/${encodeURIComponent(ytId)}/maxresdefault.jpg`;
    // background-e thumbnail rekhe dewa holo, tai iframe block/blank thakle o box-ta
    // kokhono khali/kalo dekhabe na - thumbnail-i poster hishebe thakbe.
    // NOTE: shudhu #trailerBoxBody-r content replace kora hoy (pura .trailer-box na),
    // karon .trailer-box-er bhetore trailerSeasonSelectorHTML (Season dropdown)-o thake -
    // pura box replace korle shei dropdown-o muche jeto.
    bodyEl.innerHTML = `<div class="trailer-video-wrap" style="background-image:url('${thumbUrl}')">
        <iframe src="${embedUrl}" title="Trailer" frameborder="0" referrerpolicy="strict-origin-when-cross-origin" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen credentialless></iframe>
    </div>`;
    watchTrailerEmbedErrors(bodyEl, ytId, thumbUrl);
}

// ==================== WATCH LINK REACHABILITY CHECK ====================
// Download link auto-check (autoCheckDownloadLinks, upore dekho)-er moto-i ekই
// limitation ekhaneo prозошjjo: browser cross-origin response-er content
// (video asholei ache kina) dekhte pay na (CORS + Same-Origin Policy), tai
// eituku-i best-effort check kora shomvob - embed URL-er domain/server-i jodi
// shompurno unreachable hoy (DNS fail, connection refused, timeout), shudhu
// tokhon-i Watch button hide kora hoy. Domain live thakle (video na thakleo,
// jemon "not found" HTML page-o normal 200 response) button dekhabe - eta
// "video asholei play korbe"-r 100% guarantee na, DEAD DOMAIN-er khetre
// button na dekhano-r best-effort guarantee.
// ==================== WATCH LINK REACHABILITY CHECK ====================
// Download link auto-check (autoCheckDownloadLinks, upore dekho)-er moto-i ekই
// limitation ekhaneo prозошjjo: browser cross-origin response-er content
// (video asholei ache kina) dekhte pay na (CORS + Same-Origin Policy), tai
// eituku-i best-effort check kora shomvob - embed URL-er domain/server-i jodi
// shompurno unreachable hoy (DNS fail, connection refused, timeout), shudhu
// tokhon-i Watch button hide kora hoy. Domain live thakle (video na thakleo,
// jemon "not found" HTML page-o normal 200 response) button dekhabe - eta
// "video asholei play korbe"-r 100% guarantee na, DEAD DOMAIN-er khetre
// button na dekhano-r best-effort guarantee.
//
// Server slow hoye active hote shomoy nite pare (cold start, temporary
// overload, ইত্যাদি) - tai shudhu ekবার check kore shathe shathe hide kore
// deya hoy na. Kono active response na paoa porjonto proti kicchu shomoy
// por por retry kora hoy, mote WATCH_CHECK_MAX_WINDOW_MS (~2.5 minute)
// shomoy dhore - eituku shomoy-er modhyeo kono response na ele-i shesh
// porjonto "no active server" dhore niye Watch button hide kora hoy.
const watchLinkAvailabilityCache = new Map();
const WATCH_CHECK_ATTEMPT_TIMEOUT_MS = 6000;
const WATCH_CHECK_RETRY_DELAY_MS = 8000;
const WATCH_CHECK_MAX_WINDOW_MS = 150000; // ~2.5 minutes total retry window

// Watch server-er host-e age-bhage connection khule rakha - play click korle DNS/TLS handshake-er somoy bache
function warmWatchOrigin(url) {
    try {
        const origin = new URL(url).origin;
        if (document.querySelector(`link[rel="preconnect"][href="${origin}"]`)) return;
        const l = document.createElement('link');
        l.rel = 'preconnect';
        l.href = origin;
        l.crossOrigin = 'anonymous';
        document.head.appendChild(l);
    } catch (e) { /* invalid url - skip */ }
}

async function checkWatchLinkReachable(url, shouldContinue) {
    if (!url) return false;
    if (watchLinkAvailabilityCache.has(url)) return watchLinkAvailabilityCache.get(url);
    const promise = (async () => {
        const startedAt = Date.now();
        while (Date.now() - startedAt < WATCH_CHECK_MAX_WINDOW_MS) {
            // User modal bondho kore diyeche ba onno movie khule ফেললে ar
            // background-e retry chaliye lav nei - shathe shathe theme jai.
            if (typeof shouldContinue === 'function' && !shouldContinue()) return false;
            try {
                await fetchWithTimeout(url, { mode: 'no-cors', method: 'HEAD' }, WATCH_CHECK_ATTEMPT_TIMEOUT_MS);
                return true;
            } catch (err) {
                // eituku somoy avaliable thakle retry hobe, na hole niche loop-i shesh hobe
            }
            const remaining = WATCH_CHECK_MAX_WINDOW_MS - (Date.now() - startedAt);
            if (remaining <= 0) break;
            await new Promise(res => setTimeout(res, Math.min(WATCH_CHECK_RETRY_DELAY_MS, remaining)));
        }
        return false;
    })();
    watchLinkAvailabilityCache.set(url, promise);
    return promise;
}

// Modal render howar por background-e ei function-i asholei "Watch Now" box-take
// khali placeholder (#watchBoxContainer)-er bhitore boshay - kintu shudhu tokhon-i,
// jokhon reachability check pass kore (upore-r 2-3 minute retry window-er
// modhye kono active response paoa gele). Ei shomoy-er moddhe user modal bondho
// kore dile ba onno kono movie-r modal khule ফেললে (currentModalMovie change
// hoye gele) - ba shesh porjonto kono active server na paoa gele - kichu-i
// inject kora hoy na, mane Watch button kokhono dekha jay na.
// TV series-e admin je-je season-er jonno (season-wide ba episode-specific,
// jekono-ta) Watch link diyeche, shegular UNIQUE season number-er sorted
// list dey - Season dropdown banate lage. (Ekek season-e ekaadhik row thakte
// pare - jemon S1-er "gota season" entry + S1E5-er alada entry - tai
// duplicate bad deya hoy.)
function getManualWatchSeasonsList(movie) {
    if (!movie || movie.tmdbType !== 'tv' || !Array.isArray(movie.watchSeasonLinks) || !movie.watchSeasonLinks.length) return [];
    return movie.watchSeasonLinks
        .filter(sw => sw && sw.link && Number.isFinite(Number(sw.season)))
        .map(sw => Number(sw.season))
        .filter((v, i, arr) => arr.indexOf(v) === i)
        .sort((a, b) => a - b);
}

// "Online Watch" box-er Season + Episode, duto dropdown-er HTML ekshathe
// banay (selectedSeason-er upor bhitti kore Episode dropdown-er option-gula
// thik hoy) - eta prothom render (verifyAndRenderWatchBox) ar Season change
// (changeModalWatchSeason) duto jaygay-i reuse hoy, jate code duibar likhte
// na hoy.
function buildWatchSelectorsHTML(movie, manualWatchSeasons, selectedSeason) {
    let html = '';
    if (manualWatchSeasons.length > 1) {
        let seasonOptionsHTML = '';
        manualWatchSeasons.forEach(s => {
            // Admin nijer TEXT label diye thakle dropdown-e shei lekha-i
            // dekhabe, na hole shadharon "Season 5".
            const sText = getManualSeasonLabel(movie, s) || `Season ${s}`;
            seasonOptionsHTML += `<option value="${s}" ${s === selectedSeason ? 'selected' : ''}>${escapeHtml(sText)}</option>`;
        });
        html += `
        <div class="trailer-season-row watch-season-row">
            <label for="watchSeasonSelect">Season:</label>
            <select id="watchSeasonSelect" class="trailer-season-select watch-season-select" onchange="changeModalWatchSeason(this)">
                ${seasonOptionsHTML}
            </select>
        </div>`;
    }
    const episodes = selectedSeason != null ? getManualEpisodesForSeason(movie, selectedSeason) : [];
    const defaultEpisode = episodes.length ? episodes[0] : null;
    // Episode dropdown shudhu tokhon-i dekhano hoy jokhon shei season-er
    // jonno 1-er beshi ALADA-episode-specific link deya ache - na hole
    // (shudhu "gota season" entry thakle) ekta-i link shob episode-e chole,
    // tai Episode dropdown dorkar nei.
    if (episodes.length > 1) {
        let episodeOptionsHTML = '';
        episodes.forEach(e => {
            // Admin nijer TEXT label diye thakle dropdown-e shei lekha-i
            // dekhabe, na hole shadharon "Episode 3".
            const epText = getManualEpisodeLabel(movie, selectedSeason, e) || `Episode ${e}`;
            episodeOptionsHTML += `<option value="${e}" ${e === defaultEpisode ? 'selected' : ''}>${escapeHtml(epText)}</option>`;
        });
        html += `
        <div class="trailer-season-row watch-season-row watch-episode-row">
            <label for="watchEpisodeSelect">Episode:</label>
            <select id="watchEpisodeSelect" class="trailer-season-select watch-season-select" onchange="changeModalWatchEpisode(this)">
                ${episodeOptionsHTML}
            </select>
        </div>`;
    }
    return { html, defaultEpisode };
}

async function verifyAndRenderWatchBox(movie, link, title, poster, tmdbInfo) {
    if (!link) return;
    const stillRelevant = () => {
        if (currentModalMovie !== movie) return false;
        const overlay = document.getElementById('movieModalOverlay');
        return !!overlay && overlay.style.display === 'flex';
    };
    // Box ekhoni render hobe; reachability check background-e cholbe (2-3 minute retry hote pare).
    // Shei window-er modhe kono active server na paoa gele box-ta remove kore dewa hobe.
    warmWatchOrigin(link);
    // Check fail korleo box hide kora hobe na - player shobshomoy dekhano thakbe, shudhu Server 01 "slow/down" hishebe mark hobe
    checkWatchLinkReachable(link, stillRelevant).then(reachable => {
        if (reachable) return;
        const box = document.querySelector('.watch-accordion-group .watch-box');
        if (box) box.setAttribute('data-server1-down', '1');
    });
    if (!stillRelevant()) return;
    const overlay = document.getElementById('movieModalOverlay');
    if (!overlay || overlay.style.display !== 'flex') return;
    const container = document.getElementById('watchBoxContainer');
    if (!container) return;

    // Series (TV)-er khetre admin panel-e (Watch Button tab) 1-er beshi
    // season-er jonno alada-alada manual watch link add kora thakle, ekta
    // Season dropdown dekhano hoy (Trailer tab-er moto-i) - ar shei season-er
    // modhye abar alada-alada EPISODE-er jonno-o link deya thakle, ekta
    // Episode dropdown-o dekhano hoy - jate user chaile nirdishto episode-o
    // select korte pare. Shudhu segula season-i list-e dekhano hoy jegular
    // jonno admin আসলেই link diyeche (1-theke-N continuous dhore newa hoy
    // na) - eta "sudhu manually link add korle-i" show hoy, auto TMDB embed
    // byabohar hole ei dropdown-gula ashe na.
    const manualWatchSeasons = getManualWatchSeasonsList(movie);
    const defaultWatchSeason = manualWatchSeasons.length ? manualWatchSeasons[manualWatchSeasons.length - 1] : null;
    const { html: watchSeasonSelectorHTML, defaultEpisode: defaultWatchEpisode } = buildWatchSelectorsHTML(movie, manualWatchSeasons, defaultWatchSeason);

    // Thumbnail priority: (1) shei nirdishto season+episode-er Watch Link
    // row-e manually deya thumbnail (jodi TV series-e season/episode-wise
    // link byabohar hoy) - (2) "Custom watch thumbnail" (global, shob
    // season-er jonno common) field - (3) TMDB-r "backdrop" (16:9 landscape
    // screenshot-moto image, Hero banner-e jeta byabohar hoy, poster-er theke
    // box-er shape-er shathe onek beshi manay) - (4) shesh upay hishebe
    // movie/series-er "poster" (lomba/portrait). "fallbackThumbUrl" (global
    // watchThumb/backdrop/poster) ta box-e data-attribute hishebe rekhe deya
    // hoy, jate Season/Episode dropdown-e switch korar shomoy backdrop abar
    // fetch na kore-i reuse kora jay.
    const seasonSpecificThumb = defaultWatchSeason != null ? getManualSeasonWatchThumb(movie, defaultWatchSeason, defaultWatchEpisode) : null;
    const defaultWatchBadge = defaultWatchSeason != null ? getWatchThumbBadgeText(movie, defaultWatchSeason, defaultWatchEpisode) : '';
    const customWatchThumb = (movie.watchThumb && String(movie.watchThumb).trim()) || null;
    let fallbackThumbUrl = customWatchThumb;
    if (!fallbackThumbUrl) {
        const backdropData = await fetchHeroBackdrop(movie).catch(() => null);
        if (!stillRelevant()) return; // ei await cholakalin modal bondho/movie change hoye gele ar egono na
        fallbackThumbUrl = (backdropData && backdropData.backdrop) || poster;
    }
    const watchThumbUrl = seasonSpecificThumb || fallbackThumbUrl;

    // Download list-er row-gulor moto ekই style-e (purple header + ZIP-er moto
    // right-side badge) "Online Watch" row hishebe boshano hoy, jate ei button-o
    // download button-er moto-i dekhte lage - header-e click korle
    // toggleAccordion() diye body shudhu show/hide (toggle) hoy, view count
    // barano hoy na. View count শুধু video-r ▶ play button-e click korle-i
    // (playModalWatch()) barbe, jate accordion-ta shudhu open kore dekhleই
    // "view" count na hoye jay.
    container.innerHTML = `
        <div class="season-box-item watch-box" id="watchBox" data-default-server="${[2, 3].includes(Number(movie && movie.watchServer)) ? Number(movie.watchServer) : 1}"${tmdbInfo && tmdbInfo.id ? ` data-tmdb-id="${escapeAttr(tmdbInfo.id)}" data-tmdb-type="${tmdbInfo.isTV ? 'tv' : 'movie'}"` : ''} data-link="${escapeAttr(link)}" data-poster="${escapeAttr(watchThumbUrl)}" data-fallback-thumb="${escapeAttr(fallbackThumbUrl)}" data-title="${escapeAttr(title)}" data-season="${defaultWatchSeason != null ? defaultWatchSeason : ''}" data-episode="${defaultWatchEpisode != null ? defaultWatchEpisode : ''}">
            <div class="season-box-header" onclick="toggleAccordion('watchAccordionBody')">
                <span>⚡ Online Watch</span>
                <div class="season-badges-right">
                    <span class="dropdown-arrow">▼</span>
                </div>
            </div>
            <div class="season-download-body" id="watchAccordionBody">
                <div id="watchSelectorArea">${watchSeasonSelectorHTML}</div>
                <div id="watchBoxBody">
                    <div class="trailer-thumb-wrap" onclick="playModalWatch(this)">
                        <img class="trailer-thumb-img" src="${watchThumbUrl}" alt="${escapeAttr(title)} Watch" loading="lazy" onerror="handlePosterImgError(this)">
                        ${buildWatchThumbEpisodeBadgeHTML(defaultWatchBadge)}
                        <button type="button" class="trailer-play-btn watch-play-btn" aria-label="Play watch">▶</button>
                    </div>
                </div>
            </div>
        </div>
    `;
}

// Watch button-e (Online Watch modal box ba homepage-er "500K+" search
// player, sob jaygay-i) ▶ play-e click korle - vidly.pro/third-party
// video source-e majhe-modhye pop-up/redirect ads dekhate pare, tai video
// load howar shathe shathe screen-er upore ekta choto (auto-dismiss hoye
// jay) reminder toast dekhano hoy, jate user AdBlocker use korar bepare
// shotorko thake.
function showAdblockNotice() {
    showToast('⚠️ Use an AdBlocker for the best experience — this video source may show pop-up ads.', null, { duration: 6000 });
}

// ==================== Watch server switcher (Server 01 / Server 02) ====================
// Server 01 = ager embed (vidly.pro ba admin-er deya custom link) - ager moto-i.
// Server 02 = nxsha.space embed:
//   Movie  -> https://nxsha.space/embed/movie/{tmdbId}
//   Series -> https://nxsha.space/embed/tv/{tmdbId}/{season}/{episode}
// Server 03 = vidrift.net embed (TMDB ID diye):
//   Movie  -> https://embed.vidrift.net/embed/movie/{tmdbId}?brandLogo=...
//   Series -> https://embed.vidrift.net/embed/tv/{tmdbId}/{season}/{episode}?brandLogo=...
// Player box-e data-tmdb-id + data-tmdb-type thakle-i Server 02 o 03 dekhano hoy.

function resolveWatchEmbedUrl(link) {
    const ytId = extractYoutubeVideoId(link);
    return ytId ? `https://www.youtube-nocookie.com/embed/${encodeURIComponent(ytId)}?autoplay=1&rel=0` : link;
}
function boxHasServer2(box) {
    return !!(box && box.getAttribute('data-tmdb-id') && box.getAttribute('data-tmdb-type'));
}
// Default server of a watch box (admin: Watch Button -> "Default server").
//  - Movie details modal: the title's own value is written on the box (data-default-server)
//  - Home search player: titles are TMDB results, so the library entry with the same TMDB id
//    is looked up; anything not in the library stays on Server 01.
// Server 02 can only be the default when it can actually be built (TMDB id known).
function getBoxDefaultServer(box) {
    if (!boxHasServer2(box)) return 1;
    let n = parseInt(box.getAttribute('data-default-server'), 10);
    if (!n) {
        const id = box.getAttribute('data-tmdb-id');
        const type = box.getAttribute('data-tmdb-type');
        const m = (typeof allMovies !== 'undefined' && Array.isArray(allMovies))
            ? allMovies.find(x => x && String(x.tmdbId) === String(id) && ((x.tmdbType || 'movie') === type))
            : null;
        n = m ? parseInt(m.watchServer, 10) : 1;
    }
    return (n === 2 || n === 3) ? n : 1;
}
function getWatchServerUrl(box, server) {
    if (server === 2 && boxHasServer2(box)) {
        const SERVER2_EMBED_BASE = 'https://nxsha.space/embed';
        const id = encodeURIComponent(box.getAttribute('data-tmdb-id'));
        if (box.getAttribute('data-tmdb-type') === 'tv') {
            const season = parseInt(box.getAttribute('data-season'), 10);
            const episode = parseInt(box.getAttribute('data-episode'), 10);
            return `${SERVER2_EMBED_BASE}/tv/${id}/${Number.isFinite(season) && season > 0 ? season : 1}/${Number.isFinite(episode) && episode > 0 ? episode : 1}`;
        }
        return `${SERVER2_EMBED_BASE}/movie/${id}`;
    }
    if (server === 3 && boxHasServer2(box)) {
        const SERVER3_EMBED_BASE = 'https://embed.vidrift.net/embed';
        const SERVER3_BRAND_LOGO = '?brandLogo=https%3A%2F%2Fbottmovies-zone.vercel.app%2Flogo.png';
        const id = encodeURIComponent(box.getAttribute('data-tmdb-id'));
        if (box.getAttribute('data-tmdb-type') === 'tv') {
            const season = parseInt(box.getAttribute('data-season'), 10);
            const episode = parseInt(box.getAttribute('data-episode'), 10);
            return `${SERVER3_EMBED_BASE}/tv/${id}/${Number.isFinite(season) && season > 0 ? season : 1}/${Number.isFinite(episode) && episode > 0 ? episode : 1}${SERVER3_BRAND_LOGO}`;
        }
        return `${SERVER3_EMBED_BASE}/movie/${id}${SERVER3_BRAND_LOGO}`;
    }
    return resolveWatchEmbedUrl(box.getAttribute('data-link'));
}
function buildWatchServerBarHTML(box, active) {
    if (!boxHasServer2(box)) return '';
    const btn = (n, label) => `<button type="button" class="watch-server-btn${active === n ? ' active' : ''}" data-server="${n}" onclick="switchWatchServer(this)"><span class="watch-server-dot"></span>${label}</button>`;
    return `<div class="watch-server-bar"><span class="watch-server-label">Server</span>${btn(1, 'Server 01')}${btn(2, 'Server 02')}${btn(3, 'Server 03')}<span class="watch-server-hint">Video not working? Try another server.</span></div>`;
}
// Player-er ভেতরের HTML. Server 03 (vidrift) -er jonno official snippet use kora hoy
// (credentialless/referrerpolicy chara, 16:9 wrapper-e). Server 01/02 ager moto-i.
// Server 03 (vidrift) site-er COEP setting-er karone iframe-e chalano jay na - tai alada tab-e khola hoy.
function buildWatchPlayerInner(url, server, poster) {
    if (server === 3) {
        const bg = poster ? ` style="background-image:url('${escapeAttr(poster)}')"` : '';
        return `<div class="watch-server3-panel"${bg}>
            <a class="watch-server3-open" href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">▶ Watch</a>
        </div>`;
    }
    const frameAttrs = `src="${url}" width="100%" height="100%" frameborder="0" allow="autoplay; encrypted-media; picture-in-picture" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen credentialless`;
    // Server 02: plain player, no loading panel
    if (server === 2) return `<iframe ${frameAttrs}></iframe>`;
    // Server 01: loading panel until the frame loads (ignores the early about:blank load within 1.5s)
    return `<div class="watch-frame-wrap" data-started="${Date.now()}"><div class="watch-frame-loader" aria-live="polite"><span class="watch-loading-spinner"></span><span class="watch-frame-text">Loading player...</span><a class="watch-frame-slow watch-frame-open" href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">Open in new tab</a></div><iframe ${frameAttrs} onload="var w=this.parentNode;setTimeout(function(){w.classList.add('is-loaded')},Math.max(0,1500-(Date.now()-Number(w.dataset.started))))"></iframe></div>`;
}
function switchWatchServer(btnEl) {
    const box = btnEl.closest('.watch-box');
    if (!box) return;
    const rawServer = parseInt(btnEl.getAttribute('data-server'), 10);
    const server = (rawServer === 2 || rawServer === 3) ? rawServer : 1;
    const wrap = box.querySelector('.trailer-video-wrap');
    if (!wrap || !wrap.querySelector('iframe, .watch-server3-panel')) return;
    box.querySelectorAll('.watch-server-btn').forEach(b => b.classList.toggle('active', b === btnEl));
    wrap.innerHTML = buildWatchPlayerInner(getWatchServerUrl(box, server), server, box.getAttribute('data-poster') || '');
}

// "Watch Now" box-e click korle - thik trailer-er moto-i - thumbnail-er jaygay
// ekta embedded video iframe show kore dey. Admin panel-e "Watch Button" On kore
// TMDB ID diye rakhle eta vidly.pro-er "movie/{tmdbId}" URL diye iframe
// generate kore (jemon: <iframe src="https://vidly.pro/movie/1726" ...>),
// r Custom Watch Link deya thakle (YouTube link hole) shei link auto video ID
// ber kore youtube-nocookie embed banay, na hole shei link-i shorashori iframe-e
// boshay.
function playModalWatch(el) {
    const box = el.closest('.watch-box');
    if (!box) return;
    const bodyEl = box.querySelector('#watchBoxBody');
    if (!bodyEl) return;
    const rawLink = box.getAttribute('data-link');
    if (!rawLink) return;

    pauseModalTrailer(); // trailer chalu thakle pause hoye jabe

    showAdblockNotice();

    const activeServer = getBoxDefaultServer(box); // set per title in Admin > Watch Button (Server 01 if not set)
    const embedUrl = getWatchServerUrl(box, activeServer);
    const serverBarHTML = buildWatchServerBarHTML(box, activeServer);

    // Note: referrerpolicy + credentialless attribute-dui-ta vidly.pro-er official
    // embed snippet-e thake na, kintu ei site-e COOP/COEP header active thaka-r
    // karone segula chara third-party iframe (vidly.pro/YouTube shobar jonno-i)
    // browser default-e block kore dite pare - tai trailer iframe-er moto ekhaneo
    // rakha hoyeche, jate embed shob browser-e reliably load hoy.
    // Close button ekhon video-r (iframe-er) BAIRE, upore alada ekta slim bar-e
    // thake - age eta iframe-er upore (top-right) bhaseto, fole player-er nijer
    // panel (jemon Audio/Subtitle menu)-er close button-er thik upore chole
    // jeto, ar user panel bondho korte giye bhul kore pura video-i close kore
    // felto.
    bodyEl.innerHTML = `${serverBarHTML}
    <div class="watch-player-toolbar">
        <button type="button" class="watch-close-btn" aria-label="Close video" title="Close video" onclick="closeModalWatch(this)"><svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg></button>
    </div>
    <div class="trailer-video-wrap">
        ${buildWatchPlayerInner(embedUrl, activeServer, box.getAttribute('data-poster') || '')}
    </div>`;

    incrementMovieViews(currentModalMovie);
}

// Watch box-e video play hocche emon obosthay upore-r ✖ button-e click korle -
// iframe remove kore abar age-r thumbnail card (transparent play button shoho)
// ferot niye ashe, jate Watch button show/hide dutoi (toggle) hishebe kaj kore -
// shudhu ekbar show hoye chirokal video-i na theke.
function closeModalWatch(el) {
    const box = el.closest('.watch-box');
    resetWatchBoxToThumbnail(box);
}

// "Online Watch" box-er Season dropdown-e (jekhon admin 1-er beshi season-er
// jonno manual watch link diyeche) onno season select korle - Trailer-er
// season dropdown-er ulto, ekhane kono API call/fetch lage na, karon Watch
// link-gula shorashori admin-er nijer deya (movie.watchSeasonLinks-e already
// client-side-e ache). Notun season-e shei season-er nijer DEFAULT episode-o
// (thakle) thik kore neya hoy, ar Episode dropdown-take-o (jodi shei season-e
// alada-alada episode-specific link thake) notun kore rebuild kora hoy -
// age-r season-er episode-list r prashongik thake na. Video already chalu
// thakle seta bondho kore abar (notun link-er jonno taja) thumbnail card
// dekhano hoy - user abar ▶ chaplei notun episode-er video load hobe.
function changeModalWatchSeason(selectEl) {
    const box = selectEl.closest('.watch-box');
    if (!box) return;
    const seasonNumber = parseInt(selectEl.value, 10);
    if (Number.isNaN(seasonNumber)) return;

    const defaultEpisode = resolveDefaultEpisodeForSeason(currentModalMovie, seasonNumber);
    const newLink = getManualSeasonWatchLink(currentModalMovie, seasonNumber, defaultEpisode);
    if (!newLink) return;

    box.setAttribute('data-link', newLink);
    box.setAttribute('data-season', seasonNumber);
    box.setAttribute('data-episode', defaultEpisode != null ? defaultEpisode : '');

    // Ei season+episode-er Watch Link row-e nijer kono manual thumbnail deya
    // thakle seta-i priority pabe, na hole shuru-te resolve kora "fallback"
    // thumbnail (global Custom watch thumbnail / TMDB backdrop / poster -
    // data-fallback-thumb-e save kora ache) byabohar hobe - notun kore
    // backdrop fetch korar dorkar nei.
    const seasonThumb = getManualSeasonWatchThumb(currentModalMovie, seasonNumber, defaultEpisode);
    const fallbackThumb = box.getAttribute('data-fallback-thumb') || box.getAttribute('data-poster') || '';
    box.setAttribute('data-poster', seasonThumb || fallbackThumb);

    // Episode dropdown-take (thakle) notun season-er upojukto option diye
    // rebuild kora hoy - Season dropdown-er nijer notun selection-o thik
    // bhabe "selected" thake, tai user-er dropdown click-e kono jump/reset
    // dekha jay na.
    const selectorArea = box.querySelector('#watchSelectorArea');
    if (selectorArea) {
        const manualWatchSeasons = getManualWatchSeasonsList(currentModalMovie);
        const { html } = buildWatchSelectorsHTML(currentModalMovie, manualWatchSeasons, seasonNumber);
        selectorArea.innerHTML = html;
    }

    resetWatchBoxToThumbnail(box);
}

// "Online Watch" box-er Episode dropdown-e (jekhon shei season-e 1-er beshi
// alada episode-specific manual watch link thake) onno episode select korle -
// Season-i ekই thake (box-er "data-season" attribute theke poRa hoy), shudhu
// oi season-er bhitorer NOTUN episode-er link/thumbnail-e switch kora hoy.
function changeModalWatchEpisode(selectEl) {
    const box = selectEl.closest('.watch-box');
    if (!box) return;
    const episodeNumber = parseInt(selectEl.value, 10);
    if (Number.isNaN(episodeNumber)) return;
    const seasonNumber = parseInt(box.getAttribute('data-season'), 10);
    if (Number.isNaN(seasonNumber)) return;

    const newLink = getManualSeasonWatchLink(currentModalMovie, seasonNumber, episodeNumber);
    if (!newLink) return;

    box.setAttribute('data-link', newLink);
    box.setAttribute('data-episode', episodeNumber);

    const episodeThumb = getManualSeasonWatchThumb(currentModalMovie, seasonNumber, episodeNumber);
    const fallbackThumb = box.getAttribute('data-fallback-thumb') || box.getAttribute('data-poster') || '';
    box.setAttribute('data-poster', episodeThumb || fallbackThumb);

    resetWatchBoxToThumbnail(box);
}

// ==================== "1M+ Movies & TV Shows" homepage search-and-watch
// section ====================
// Admin panel-e database-e add kora na thakleও - je kono movie/TV series
// nam diye search korle, TMDB theke shei content-er ID ber kore, "Online
// Watch"-e byabohar hoya shei ekই vidly.pro iframe pattern use kore
// shathe shathe watch kora jay. Eta ekTA shudhu-i "kono nirdishto movie-r
// object" na thaka obosthay-o kaj kore, tai movie-grid/admin database-er
// baire, homepage-e nijer alada, shwotontro (self-contained) code.

let massiveWatchDebounceTimer = null;
let massiveWatchRequestId = 0;

function initMassiveWatchSection() {
    const input = document.getElementById('massiveWatchInput');
    const clearBtn = document.getElementById('massiveWatchClearBtn');
    const resultsEl = document.getElementById('massiveWatchResults');
    const wrap = input ? input.closest('.massive-watch-search-wrap') : null;
    if (!input || !resultsEl) return;

    const hideSuggestions = () => { resultsEl.innerHTML = ''; };

    input.addEventListener('input', () => {
        clearTimeout(massiveWatchDebounceTimer);
        const q = input.value.trim();
        const playerEl = document.getElementById('massiveWatchPlayer');
        massiveWatchRequestId++; // age-r kono pending search/player update thakle seta bad
        if (playerEl) playerEl.innerHTML = '';
        // Search bar-e kichu likhle-i clear ("✕") button dekha jay, khali thakle
        // hidden thake.
        if (clearBtn) clearBtn.style.display = q ? 'flex' : 'none';
        if (!q) {
            hideSuggestions();
            return;
        }
        massiveWatchDebounceTimer = setTimeout(() => runMassiveWatchSearch(q), 350);
    });

    // Clear ("✕") button-e click korle - search bar khali kore, suggestion
    // dropdown ar (jodi thake) player-o bondho kore dey, tarpor abar
    // search bar-e focus kore dey (jate user shathe shathe notun kore
    // likhte pare).
    if (clearBtn) {
        clearBtn.addEventListener('click', () => {
            input.value = '';
            clearBtn.style.display = 'none';
            hideSuggestions();
            const playerEl = document.getElementById('massiveWatchPlayer');
            if (playerEl) playerEl.innerHTML = '';
            massiveWatchRequestId++;
            input.focus();
        });
    }

    // Search bar-er baire kono jaygay click korle suggestion dropdown-ta
    // bondho hoye jabe (shadharon autocomplete UX pattern-er moto-i).
    document.addEventListener('click', (e) => {
        if (wrap && !wrap.contains(e.target)) hideSuggestions();
    });
}

async function runMassiveWatchSearch(query) {
    const myRequestId = ++massiveWatchRequestId;
    const resultsEl = document.getElementById('massiveWatchResults');
    if (!resultsEl) return;
    resultsEl.innerHTML = '<div class="massive-watch-status">Searching...</div>';
    if (!TMDB_API_KEY) {
        resultsEl.innerHTML = '<div class="massive-watch-status">Search is unavailable right now.</div>';
        return;
    }
    try {
        const pq = parseWatchQuery(query);
        const url = `${TMDB_BASE_URL}/search/multi?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(pq.name || query)}&include_adult=false`;
        const res = await fetch(url);
        if (myRequestId !== massiveWatchRequestId) return; // ei shomoy-e user aro likhe felle, ei purono result-ta ar dorkar nei
        if (!res.ok) throw new Error('TMDB search failed: ' + res.status);
        const data = await res.json();
        if (myRequestId !== massiveWatchRequestId) return;

        const items = sortWatchResultsByYear(data.results || [], pq.year)
            .filter(r => (r.media_type === 'movie' || r.media_type === 'tv') && r.poster_path)
            .slice(0, 8);

        if (!items.length) {
            resultsEl.innerHTML = '<div class="massive-watch-status">No results found. Try a different name.</div>';
            return;
        }

        // Autocomplete dropdown-er moto compact list - proti row-e ekta choto
        // (poster-shape) thumbnail + naam + year/type, click korleই niche
        // watch box khule jay. Dropdown-er choto thumbnail-e poster-i thik
        // ache (portrait shape-er shathe manay), kintu niche-r "watch box"-e
        // (16:9 shape) fit korার jonno alada-bhabe "backdrop_path"-o
        // (TMDB search result-e already thake, notun kore fetch korte hoy
        // na) save kore rakha hoy - "Online Watch"-e Hero banner-er backdrop
        // byabohar korar ekই cause-e, jate portrait poster দিয়ে 16:9 box-e
        // crop/letterbox na hoy.
        resultsEl.innerHTML = items.map(item => {
            const rawTitle = item.title || item.name || 'Untitled';
            const year = ((item.release_date || item.first_air_date || '').slice(0, 4)) || '';
            const poster = `https://image.tmdb.org/t/p/w92${item.poster_path}`;
            const fullPoster = `https://image.tmdb.org/t/p/w342${item.poster_path}`;
            const backdrop = item.backdrop_path ? `https://image.tmdb.org/t/p/w780${item.backdrop_path}` : '';
            const typeLabel = item.media_type === 'tv' ? 'TV Series' : 'Movie';
            return `
                <div class="massive-watch-suggestion-item" data-id="${item.id}" data-type="${item.media_type}" data-title="${escapeAttr(rawTitle)}" data-poster="${escapeAttr(fullPoster)}" data-backdrop="${escapeAttr(backdrop)}" data-release="${escapeAttr(item.release_date || item.first_air_date || '')}" onclick="selectMassiveWatchResult(this)">
                    <img src="${poster}" alt="${escapeAttr(rawTitle)}" loading="lazy">
                    <div class="massive-watch-suggestion-info">
                        <div class="massive-watch-suggestion-title">${escapeHtml(rawTitle)}</div>
                        <div class="massive-watch-suggestion-meta">${typeLabel}${year ? ' • ' + year : ''}</div>
                    </div>
                </div>
            `;
        }).join('');
    } catch (err) {
        if (myRequestId !== massiveWatchRequestId) return;
        console.error('Massive watch search error:', err);
        resultsEl.innerHTML = '<div class="massive-watch-status">Search failed, please try again.</div>';
    }
}

function selectMassiveWatchResult(itemEl) {
    const id = itemEl.getAttribute('data-id');
    const type = itemEl.getAttribute('data-type');
    const title = itemEl.getAttribute('data-title');
    const poster = itemEl.getAttribute('data-poster');
    const backdrop = itemEl.getAttribute('data-backdrop');
    const releaseDate = itemEl.getAttribute('data-release') || '';

    // Selection kora matro-i suggestion dropdown bondho hoye jay ar search
    // bar-e select kora naam-ta boshe jay (shadharon autocomplete UX-er moto-i),
    // tarpor "Online Watch"-er moto-i box-e content-ta watch kora jay.
    const input = document.getElementById('massiveWatchInput');
    const resultsEl = document.getElementById('massiveWatchResults');
    if (input) input.value = title;
    // Programmatic value set input event trigger kore na, tai ✕ (clear) button-ta ekhane nijer hate dekhate hobe
    const clearBtn = document.getElementById('massiveWatchClearBtn');
    if (clearBtn) clearBtn.style.display = title ? 'flex' : 'none';
    if (resultsEl) resultsEl.innerHTML = '';

    // Player box-ta 16:9 shape-er, tai portrait "poster"-er bodole TMDB-r
    // "backdrop" (16:9 landscape screenshot-moto image) thakle seta-i
    // priority pabe - eta box-er shape-er shathe onek beshi manay, tai kono
    // crop/letterbox chara-i clear bhabe dekhte lage. Backdrop na thakle
    // (kichu title-er backdrop nao thakte pare) - poster-i fallback hishebe
    // byabohar hoy.
    const thumb = (backdrop && backdrop.trim()) || poster;
    renderMassiveWatchPlayer(id, type, title, thumb, releaseDate);
    const playerEl = document.getElementById('massiveWatchPlayer');
    if (playerEl) playerEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function renderMassiveWatchPlayer(tmdbId, mediaType, title, poster, releaseDate) {
    const playerEl = document.getElementById('massiveWatchPlayer');
    if (!playerEl) return;
    const requestId = ++massiveWatchRequestId;

    // "Online Watch"-e byabohar hoya shei ekই vidly.pro URL pattern -
    // movie hole "movie/{tmdbId}", series hole "tv/{tmdbId}/1/1" (Season 1,
    // Episode 1 default - shei ekই limitation "Online Watch"-erও ache).
    const link = mediaType === 'tv'
        ? `https://vidly.pro/tv/${encodeURIComponent(tmdbId)}/1/1`
        : `https://vidly.pro/movie/${encodeURIComponent(tmdbId)}`;

    playerEl.innerHTML = `
        <div class="season-box-item watch-box massive-watch-box" data-link="${escapeAttr(link)}" data-poster="${escapeAttr(poster)}" data-title="${escapeAttr(title)}">
            <div class="season-box-header" style="cursor:default;">
                <span>⚡ ${escapeHtml(title)}</span>
                <span class="watch-loading-spinner" aria-hidden="true"></span>
            </div>
        </div>
    `;

    // Player ekhoni dekhano hobe; reachability check background-e cole (2.5 minute retry hote pare, tar jonno UI atke thakbe na).
    // Check fail korle Server 01 "down" hisebe mark hobe, user Server 02 e switch korte parbe.
    const ok = true;
    warmWatchOrigin(link);
    if (requestId !== massiveWatchRequestId) return; // ei shomoy-e user notun kichu select/search kore fellে, ei result-ta ar dorkar nei
    checkWatchLinkReachable(link, () => requestId === massiveWatchRequestId).then(reachable => {
        if (reachable || requestId !== massiveWatchRequestId) return;
        const box = document.querySelector('#massiveWatchPlayer .massive-watch-box');
        if (box) box.setAttribute('data-server1-down', '1');
    });

    // Server 01 unreachable hole-o player dekhano hoy (default Server 01 thake),
    // user chaile Server 02 (nxsha) te switch korte pare.
    const serverDownAttr = ok ? '' : ' data-server1-down="1"';

    playerEl.innerHTML = `
        <div class="season-box-item watch-box massive-watch-box" data-link="${escapeAttr(link)}" data-poster="${escapeAttr(poster)}" data-title="${escapeAttr(title)}" data-tmdb-id="${escapeAttr(tmdbId)}" data-tmdb-type="${mediaType === 'tv' ? 'tv' : 'movie'}" data-release="${escapeAttr(releaseDate || '')}"${serverDownAttr}>
            <div class="season-box-header" style="cursor:default;">
                <span>⚡ ${escapeHtml(title)}</span>
            </div>
            <div class="season-download-body open">
                ${isUnreleasedDate(releaseDate) ? `
                <div class="trailer-thumb-wrap upcoming-thumb" style="cursor:default;" aria-label="Coming soon">
                    <img class="trailer-thumb-img" src="${poster}" alt="${escapeAttr(title)} Trailer" loading="lazy" onerror="handlePosterImgError(this)">
                    <div class="upcoming-info">
                        <span class="upcoming-badge">Coming Soon</span>
                        <div class="upcoming-date">Release: ${escapeHtml(formatReleaseDateLabel(releaseDate))}</div>
                        <div class="upcoming-trailer-label" style="display:none;">▶ Trailer</div>
                    </div>
                </div>` : `
                <div class="trailer-thumb-wrap" onclick="playMassiveWatch(this)">
                    <img class="trailer-thumb-img" src="${poster}" alt="${escapeAttr(title)} Watch" loading="lazy" onerror="handlePosterImgError(this)">
                    <button type="button" class="trailer-play-btn watch-play-btn" aria-label="Play watch">▶</button>
                </div>`}
            </div>
        </div>
    `;
    if (isUnreleasedDate(releaseDate)) revealUpcomingTrailerIfAvailable(playerEl);
}

// Coming Soon content-er trailer release hole-i "▶ Trailer" button dekhabe.
// Shudhu TMDB-r videos check kora hoy (YouTube search-er quota kharoch hoy na).
async function revealUpcomingTrailerIfAvailable(rootEl) {
    const box = rootEl && rootEl.querySelector('.massive-watch-box');
    const thumb = rootEl && rootEl.querySelector('.upcoming-thumb');
    if (!box || !thumb || !TMDB_API_KEY) return;
    const tmdbId = box.getAttribute('data-tmdb-id') || '';
    if (!tmdbId) return;
    const type = box.getAttribute('data-tmdb-type') === 'tv' ? 'tv' : 'movie';
    let key = null;
    try {
        const res = await fetchWithTimeout(`${TMDB_BASE_URL}/${type}/${tmdbId}/videos?api_key=${TMDB_API_KEY}&${TMDB_VIDEO_LANG_PARAM}`, {}, 6000);
        if (res.ok) {
            const data = await res.json();
            key = pickBestTrailerFromResults(data.results || []);
        }
    } catch (e) { key = null; }
    if (!key || !thumb.isConnected) return;
    thumb.setAttribute('onclick', 'openUpcomingTrailer(this.closest(".massive-watch-box"))');
    thumb.style.cursor = '';
    const label = thumb.querySelector('.upcoming-trailer-label');
    if (label) label.style.display = '';
}

// Trailer/Online-Watch box-er playModalWatch()-er ekdom ekই pattern - shudhu
// modal-er bhitorer .watch-box na, homepage-er standalone .massive-watch-box
// niye kaj kore. View count এখানে barano hoy na, karon eta admin database-e
// thaka kono movie/series na - shudhu TMDB theke shorashori search kore paoa
// arbitrary content.
// Release date (YYYY-MM-DD) ekhono asheni hole null. Aj-er theke porer date hole
// "Coming Soon" dekhano hobe.
function isUnreleasedDate(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
    if (!m) return false;
    const now = new Date();
    const today = now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + now.getDate();
    const release = Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
    return release > today;
}

function formatReleaseDateLabel(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
    if (!m) return '';
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return d.toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric' });
}

// Ekhono release hoy nai emon content-er Trailer - pop-up-e YouTube trailer chole
let upcomingTrailerRequestId = 0;
function openUpcomingTrailer(box) {
    const tmdbId = box.getAttribute('data-tmdb-id') || '';
    const type = box.getAttribute('data-tmdb-type') === 'tv' ? 'tv' : 'movie';
    const title = box.getAttribute('data-title') || '';
    const releaseYear = (box.getAttribute('data-release') || '').slice(0, 4);
    const reqId = ++upcomingTrailerRequestId;

    let overlay = document.getElementById('upcomingTrailerOverlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'upcomingTrailerOverlay';
        overlay.className = 'upcoming-trailer-overlay';
        overlay.innerHTML = `
            <div class="upcoming-trailer-dialog" role="dialog" aria-modal="true">
                <button type="button" class="upcoming-trailer-close" aria-label="Close trailer">✕</button>
                <div class="upcoming-trailer-title"></div>
                <div class="upcoming-trailer-body"></div>
            </div>`;
        document.body.appendChild(overlay);
        overlay.addEventListener('click', (e) => { if (e.target === overlay) closeUpcomingTrailer(); });
        overlay.querySelector('.upcoming-trailer-close').addEventListener('click', closeUpcomingTrailer);
    }
    overlay.querySelector('.upcoming-trailer-title').textContent = title + (releaseYear ? ` (${releaseYear})` : '');
    const bodyEl = overlay.querySelector('.upcoming-trailer-body');
    bodyEl.innerHTML = '<div class="upcoming-trailer-msg">Loading trailer...</div>';
    overlay.classList.add('open');
    document.body.classList.add('upcoming-trailer-open');

    (async () => {
        let key = null;
        try {
            if (tmdbId && TMDB_API_KEY) {
                const res = await fetchWithTimeout(`${TMDB_BASE_URL}/${type}/${tmdbId}/videos?api_key=${TMDB_API_KEY}&${TMDB_VIDEO_LANG_PARAM}`, {}, 6000);
                if (res.ok) {
                    const data = await res.json();
                    key = pickBestTrailerFromResults(data.results || []);
                }
            }
            if (!key && title) key = await searchYoutubeTrailer(stripYearSuffix(title), releaseYear || null);
        } catch (e) { key = null; }
        if (reqId !== upcomingTrailerRequestId) return;
        if (!key) {
            bodyEl.innerHTML = '<div class="upcoming-trailer-msg">Trailer is not available yet.</div>';
            return;
        }
        const embedUrl = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(key)}?autoplay=1&rel=0`;
        bodyEl.innerHTML = `<iframe src="${embedUrl}" title="Trailer" frameborder="0" referrerpolicy="strict-origin-when-cross-origin" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen credentialless></iframe>`;
    })();
}

function closeUpcomingTrailer() {
    upcomingTrailerRequestId++;
    const overlay = document.getElementById('upcomingTrailerOverlay');
    if (overlay) {
        overlay.classList.remove('open');
        const bodyEl = overlay.querySelector('.upcoming-trailer-body');
        if (bodyEl) bodyEl.innerHTML = ''; // iframe bondho hoye video thame
    }
    document.body.classList.remove('upcoming-trailer-open');
}

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeUpcomingTrailer();
});

function playMassiveWatch(el) {
    const box = el.closest('.massive-watch-box');
    if (!box) return;
    const link = box.getAttribute('data-link');
    const bodyEl = box.querySelector('.season-download-body');
    if (!bodyEl || !link) return;

    // Ekhono release hoy nai - player / server button chhara, shudhu trailer popup
    if (isUnreleasedDate(box.getAttribute('data-release'))) {
        openUpcomingTrailer(box);
        return;
    }

    showAdblockNotice();

    const activeServer = getBoxDefaultServer(box); // Server 01 unless the admin chose Server 02 for this title
    const embedUrl = getWatchServerUrl(box, activeServer);
    const serverBarHTML = buildWatchServerBarHTML(box, activeServer);

    // Modal-er Online Watch-er moto-i: close button iframe-er baire (upore
    // alada bar-e) - jate player-er nijer Audio/Subtitle panel-er close
    // button-er upore na pore.
    bodyEl.innerHTML = `
        ${serverBarHTML}
        <div class="watch-player-toolbar">
            <button type="button" class="watch-close-btn" aria-label="Close video" title="Close video" onclick="closeMassiveWatch(this)"><svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg></button>
        </div>
        <div class="trailer-video-wrap">
            ${buildWatchPlayerInner(embedUrl, activeServer, box.getAttribute('data-poster') || '')}
        </div>
    `;
}

// Massive-watch box-e video (iframe) thakle seta remove kore abar age-r
// thumbnail card (play button shoho) ferot boshiye dey - "✖" close button ar
// pauseMassiveWatchIfPlaying() (nicher-i dekho) duijaygay-i lage.
function resetMassiveWatchBoxToThumbnail(box) {
    if (!box) return;
    const bodyEl = box.querySelector('.season-download-body');
    if (!bodyEl) return;
    const title = box.getAttribute('data-title') || '';
    const poster = box.getAttribute('data-poster') || '';
    bodyEl.innerHTML = `
        <div class="trailer-thumb-wrap" onclick="playMassiveWatch(this)">
            <img class="trailer-thumb-img" src="${poster}" alt="${escapeAttr(title)} Watch" loading="lazy" onerror="handlePosterImgError(this)">
            <button type="button" class="trailer-play-btn watch-play-btn" aria-label="Play watch">▶</button>
        </div>
    `;
}

function closeMassiveWatch(el) {
    resetMassiveWatchBoxToThumbnail(el.closest('.massive-watch-box'));
}

// Homepage-er "1M+ Movies & TV Shows" search player-e video chalu thakte
// thakte user onno kono movie/series-er details page (modal) khulle - shei
// video-take pause/stop kore deya hoy (background-e chalu thaka video
// atkate), kintu shompurno massive-watch section-take hide/collapse kora hoy
// na - eta jekhaneই thakuk (page-e), shobshomoy dekha jabe, shudhu video-ta
// abar (age-r) thumbnail-e ferot jabe.
function pauseMassiveWatchIfPlaying() {
    const playerEl = document.getElementById('massiveWatchPlayer');
    if (!playerEl) return;
    const box = playerEl.querySelector('.massive-watch-box');
    if (!box) return;
    if (!box.querySelector('.trailer-video-wrap')) return; // video chalu na thakle kichu korar dorkar nei
    resetMassiveWatchBoxToThumbnail(box);
}

document.addEventListener('DOMContentLoaded', initMassiveWatchSection);

// Season dropdown-e onno season select korle shei season-er trailer fetch kore
// thumbnail/play button-take update kore dey (already play hocche emon video thakle
// seta-o notun thumbnail diye replace hoye jay - abar click korle notun season-er
// trailer-i play hobe).
async function changeModalTrailerSeason(selectEl, isRecovery = false) {
    const box = selectEl.closest('.trailer-box');
    const bodyEl = box ? box.querySelector('#trailerBoxBody') : null;
    if (!box || !bodyEl) return;
    if (!isRecovery) box.dataset.recovered = '';

    const tvId = selectEl.getAttribute('data-tvid');
    const seasonNumber = parseInt(selectEl.value, 10);
    if (!tvId || Number.isNaN(seasonNumber)) return;

    selectEl.disabled = true;
    bodyEl.innerHTML = `<div class="trailer-empty-msg trailer-loading-msg">Loading Season ${seasonNumber} trailer...</div>`;

    // Admin panel theke ei season-er jonno manually trailer link deya thakle,
    // seta-i shobar age use kora hoy - TMDB-e API call korar dorkar-i pore na.
    const manualSeasonTrailer = getManualSeasonTrailer(currentModalMovie, seasonNumber);
    if (manualSeasonTrailer && manualSeasonTrailer.key) {
        box.setAttribute('data-ytid', manualSeasonTrailer.key);
        box.setAttribute('data-thumb', manualSeasonTrailer.thumb);
        bodyEl.innerHTML = `
            <div class="trailer-thumb-wrap" onclick="playModalTrailer(this)">
                <img class="trailer-thumb-img" src="${manualSeasonTrailer.thumb}" data-ytid="${manualSeasonTrailer.key || ''}" data-thumb-tier="maxres" alt="Season ${seasonNumber} Trailer" loading="lazy" onload="handleTrailerThumbLoad(this)" onerror="handleTrailerThumbError(this)">
                <button type="button" class="trailer-play-btn" aria-label="Play trailer">▶</button>
            </div>
            <div class="trailer-label">Watch Trailer</div>
        `;
        selectEl.disabled = false;
        return;
    }

    try {
        let newKey = await getLatestSeasonTrailerKey(tvId, seasonNumber);

        // TMDB-r per-season video endpoint-e (upore) ONNO season-er (latest
        // season chara) trailer prai kokhono thake na - age ekhane shudhu
        // eta-i try kore "Coming Soon" dekhiye dito, tai beshirbhag multi-
        // season content-e trailer load hoto na. Ekhon "Coming Soon"
        // dekhanor age aro duita fallback try kora hoy - (1) show-er
        // overall TMDB trailer, (2) YouTube search (title + season number
        // diye) - initial modal-load-e je 3-tier fallback hoy, ekhane
        // season switch korar shomoy-o thik shei-i consistency rakha hocche.
        // Show-level trailer shudhu latest season-er jonno (overall show trailer shadharonoto
        // latest season-er). Onno season-e select korle show-level trailer dekhale Season 1/2
        // - Season 3-er trailer-i dekhay, tai sheta skip kora hoy.
        const latestOptionValue = Math.max(...[...selectEl.options].map(o => parseInt(o.value, 10)).filter(n => !Number.isNaN(n)));
        // Show-er overall trailer series-e use kora hoy na (seta purono season-er hote pare)
        const maxOption = Math.max(...[...selectEl.options].map(o => parseInt(o.value, 10)).filter(n => !Number.isNaN(n)));
        if (!newKey) newKey = await getSeasonTrailerKeyWithYoutube(currentModalMovie, tvId, seasonNumber, seasonNumber === maxOption);

        if (!newKey) {
            box.setAttribute('data-ytid', '');
            bodyEl.innerHTML = buildTrailerComingSoonHTML(`Season ${seasonNumber} trailer not added yet`, buildSeasonTrailerSearchQuery(currentModalMovie && currentModalMovie.title, seasonNumber));
            return;
        }
        // Admin YouTube link na diyeও shudhu Thumbnail-i deya thakle (manualSeasonTrailer.thumb) -
        // video-r jonno upore-r auto (per-season) key-i use hobe, kintu
        // thumbnail-e admin-er deya custom-ta-i priority pabe.
        const thumbUrl = (manualSeasonTrailer && manualSeasonTrailer.thumb) || `https://img.youtube.com/vi/${encodeURIComponent(newKey)}/maxresdefault.jpg`;
        box.setAttribute('data-ytid', newKey);
        box.setAttribute('data-thumb', thumbUrl);
        bodyEl.innerHTML = `
            <div class="trailer-thumb-wrap" onclick="playModalTrailer(this)">
                <img class="trailer-thumb-img" src="${thumbUrl}" data-ytid="${newKey}" data-thumb-tier="maxres" alt="Season ${seasonNumber} Trailer" loading="lazy" onload="handleTrailerThumbLoad(this)" onerror="handleTrailerThumbError(this)">
                <button type="button" class="trailer-play-btn" aria-label="Play trailer">▶</button>
            </div>
            <div class="trailer-label">Watch Trailer</div>
        `;
    } catch (e) {
        console.error('changeModalTrailerSeason error:', e);
        bodyEl.innerHTML = buildTrailerComingSoonHTML('Could not load trailer, please try again later');
    } finally {
        selectEl.disabled = false;
    }
}

// ==================== SEARCH & FUZZY MATCH ====================

function levenshteinDistance(a, b) {
    const al = a.length, bl = b.length;
    if (al === 0) return bl;
    if (bl === 0) return al;
    const row = new Array(al + 1);
    for (let j = 0; j <= al; j++) row[j] = j;
    for (let i = 1; i <= bl; i++) {
        let prev = row[0];
        row[0] = i;
        for (let j = 1; j <= al; j++) {
            const temp = row[j];
            row[j] = (a.charAt(j - 1) === b.charAt(i - 1)) ? prev : Math.min(prev + 1, row[j] + 1, row[j - 1] + 1);
            prev = temp;
        }
    }
    return row[al];
}

function normalizeSearchText(str) {
    return (str || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function wordSimilarity(qWord, tWord) {
    if (!qWord || !tWord) return 0;
    if (tWord === qWord) return 1;
    const longEnough = Math.min(qWord.length, tWord.length) >= 3;
    if (longEnough && (tWord.startsWith(qWord) || tWord.includes(qWord) || qWord.includes(tWord))) return 0.9;
    const dist = levenshteinDistance(qWord, tWord);
    const maxLen = Math.max(qWord.length, tWord.length);
    const threshold = Math.max(1, Math.ceil(maxLen * 0.4));
    if (dist <= threshold) return 1 - (dist / maxLen);
    return 0;
}

function fuzzyMatchScore(query, target) {
    const q = normalizeSearchText(query);
    const t = normalizeSearchText(target);
    if (!q || !t) return 0;
    if (t.includes(q)) return 1;
    const qWords = q.split(' ');
    const tWords = t.split(' ');
    let totalScore = 0;
    qWords.forEach(qw => {
        let best = 0;
        tWords.forEach(tw => {
            const s = wordSimilarity(qw, tw);
            if (s > best) best = s;
        });
        totalScore += best;
    });
    return totalScore / qWords.length;
}

// Search suggestion-e title-er moddhe user-er query-r shobdo gulo highlight kore dekhay
function highlightSuggestionText(title, query) {
    const raw = String(title || '');
    // Punctuation (jemon "Daredevil:" er colon) bad diye shudhu shobdo gulo highlight hoy
    const words = String(query || '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    if (!words.length) return escapeHtml(raw);
    const pattern = words
        .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .sort((a, b) => b.length - a.length)
        .join('|');
    const re = new RegExp('(' + pattern + ')', 'gi');
    let out = '', last = 0, m;
    while ((m = re.exec(raw)) !== null) {
        if (m[0].length === 0) { re.lastIndex++; continue; }
        out += escapeHtml(raw.slice(last, m.index)) + '<mark class="suggestion-hl">' + escapeHtml(m[0]) + '</mark>';
        last = m.index + m[0].length;
    }
    return out + escapeHtml(raw.slice(last));
}

// Search/TMDB query clean: "Succession (2023) S04 E01" -> "Succession 2023"
// Year (2023 / 2023-24) ALADA rakhe, SxxExx / "Season N" er pore-er sob ongsho ar bracket bad dey
function cleanSearchQuery(query) {
    let q = String(query || '');
    const years = [...q.matchAll(/\(\s*((?:19|20)\d{2})(?:\s*[-–]\s*\d{2,4})?\s*\)/g)].map(m => m[1]);
    q = q.replace(/\([^)]*\)/g, ' ');
    q = q.replace(/\s+S\d{1,2}\s*E\d{1,3}.*$/i, '').replace(/\s+season\s*\d{1,2}.*$/i, '');
    q = q.replace(/\s+/g, ' ').trim();
    if (years.length) q = (q + ' ' + years[0]).trim();
    return q;
}

// Query-r kotogulo shobder poora shobd (whole word) title/search name/original title-e ache
function countQueryWordHits(query, movie) {
    const qWords = [...new Set(normalizeSearchText(cleanSearchQuery(query)).split(' ').filter(Boolean))];
    if (!qWords.length) return 0;
    const tWords = new Set([movie.title, movie.searchName, movie.originalTitle]
        .map(x => normalizeSearchText(x || '')).join(' ').split(' ').filter(Boolean));
    return qWords.filter(w => tWords.has(w)).length;
}

// Title theke year/bracket bad diye normal nam (ex: "MobLand (2025-26)" -> "mobland")
function titleWithoutYearNorm(str) {
    return normalizeSearchText(String(str || '').replace(/\(\s*(19|20)\d{2}[^)]*\)/g, ' ').replace(/\b(19|20)\d{2}\b/g, ' '));
}

// Nam-er shobder mil: shudhu poro shobd ba choto bhul (levenshtein) - "includes" dhora hoy na,
// jate "mobland"-er sathe "and" ba "moana" vul kore mil na
function nameWordSimilarity(qWord, tWord) {
    if (!qWord || !tWord) return 0;
    if (qWord === tWord) return 1;
    const maxLen = Math.max(qWord.length, tWord.length);
    if (maxLen < 4) return 0;
    const dist = levenshteinDistance(qWord, tWord);
    if (dist <= Math.floor(maxLen * 0.3)) return 1 - dist / maxLen;
    return 0;
}

function getSmartMatches(query) {
    const qWordsAll = normalizeSearchText(cleanSearchQuery(query)).split(' ').filter(Boolean);
    const isYear = w => /^(19|20)\d{2}$/.test(w);
    const qYears = qWordsAll.filter(isYear);
    const qName = qWordsAll.filter(w => !isYear(w));
    const qNameText = qName.join(' ');
    return moviesList
        .map(movie => {
            const score = Math.max(
                fuzzyMatchScore(query, movie.title),
                fuzzyMatchScore(query, movie.searchName),
                fuzzyMatchScore(query, movie.languages),
                // Original title (jemon "Money Heist"-er "La casa de papel", ba
                // "Guardian"-er "Sseulsseulhago Chanranhasin: Dokkaebi") diye search
                // korleo eikhane match hoye jabe - eta admin save korar shomoy TMDB
                // (primary) ba IMDb/OMDb (fallback) theke fetch kore database-e
                // (originalTitle column) rakha thake.
                fuzzyMatchScore(query, movie.originalTitle)
            );
            // Nam-er shobdo (year chara) kotogulo match hoyeche
            const tWords = [...new Set([movie.title, movie.searchName, movie.originalTitle]
                .map(x => titleWithoutYearNorm(x || '')).join(' ').split(' ').filter(Boolean))];
            // Proti nam-shobder sheraa match (choto bhul/typo-o dhora hoy)
            const nameRatio = qName.length
                ? qName.reduce((sum, qw) => sum + tWords.reduce((best, tw) => Math.max(best, nameWordSimilarity(qw, tw)), 0), 0) / qName.length
                : 0;
            // Nam hubohu query-r moto kina (year chara)
            const exact = qNameText && (titleWithoutYearNorm(movie.title) === qNameText || titleWithoutYearNorm(movie.searchName) === qNameText) ? 1 : 0;
            // Year mille ektu boshe (secondary)
            const hay = (String(movie.title || '') + ' ' + String(movie.searchName || ''));
            const yearHit = qYears.length && qYears.some(y => hay.includes(y)) ? 1 : 0;
            return { movie, score, exact, nameRatio, yearHit };
        })
        // Nam diye search korle shudhu nam-er sathe mil-gula; shudhu year mile gele bad
        .filter(entry => (qName.length ? entry.nameRatio >= 0.5 : entry.score >= 0.55))
        .sort((a, b) =>
            (b.exact - a.exact) ||
            (b.nameRatio - a.nameRatio) ||
            (b.yearHit - a.yearHit) ||
            (b.score - a.score)
        )
        .map(entry => entry.movie);
}

function searchMovies() {
    const input = document.getElementById('searchInput');
    const query = input.value.trim();
    const searchSuggestions = document.getElementById('searchSuggestions');
    if (searchSuggestions) searchSuggestions.style.display = 'none';

    updateHeroVisibilityForSearch(!!query);

    if (!query) {
        currentFilteredMovies = [...moviesList];
        renderMoviesByPage(currentFilteredMovies, 1);
        return;
    }

    currentFilteredMovies = getSmartMatches(query);
    renderMoviesByPage(currentFilteredMovies, 1);

    if (currentFilteredMovies.length === 0) {
        sendMissingMovieEmail(query);
        showWatchFallbackForQuery(query);
    }
}

// Website-e naam na thakle: grid-e note dekhay ar niche "1M+ Movies & TV Shows" search-e
// same query boshiye nam-gulo dekhay; nam-e click korle oi section-er player-e play hoy
// "1899 (2022)" / "Inception 2010" -> { name: "1899", year: "2022" } (TMDB-te naam diye khunjar jonno)
function parseWatchQuery(query) {
    // "Succession (2023) S04 E01" -> "Succession 2023" (season/episode ar bracket bad jabe, year thakbe)
    const raw = cleanSearchQuery(String(query || '')).trim();
    const m = raw.match(/^(.*?)[\s(]*((?:19|20)\d{2})\)?\s*$/);
    if (m && m[1].trim()) return { name: m[1].replace(/[()\s]+$/, '').trim(), year: m[2] };
    return { name: raw, year: '' };
}
function tmdbResultYear(r) {
    return String((r && (r.release_date || r.first_air_date)) || '').slice(0, 4);
}
// TMDB result-er moddhe jei year-er sathe query-r year mil, shegulo age
function sortWatchResultsByYear(results, year) {
    if (!year) return results;
    return [...results].sort((a, b) => (tmdbResultYear(b) === year) - (tmdbResultYear(a) === year));
}

let watchDropdownRequestId = 0;

// Search dropdown-er "Only Watch" section-er jonno TMDB theke naam (choto list)
async function fetchWatchSuggestionItems(query) {
    if (!TMDB_API_KEY || !query) return [];
    try {
        const pq = parseWatchQuery(query);
        const url = `${TMDB_BASE_URL}/search/multi?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(pq.name || query)}&include_adult=false`;
        const res = await fetch(url);
        if (!res.ok) return [];
        const data = await res.json();
        return sortWatchResultsByYear(data.results || [], pq.year)
            .filter(r => (r.media_type === 'movie' || r.media_type === 'tv') && r.poster_path)
            .slice(0, 6)
            .map(r => ({
                id: r.id,
                type: r.media_type,
                title: r.title || r.name || 'Untitled',
                year: ((r.release_date || r.first_air_date || '').slice(0, 4)) || '',
                release: r.release_date || r.first_air_date || '',
                poster: `https://image.tmdb.org/t/p/w342${r.poster_path}`,
                backdrop: r.backdrop_path ? `https://image.tmdb.org/t/p/w780${r.backdrop_path}` : ''
            }));
    } catch (e) {
        return [];
    }
}

function showWatchFallbackForQuery(query) {
    const grid = document.getElementById('movieGrid');
    if (grid) {
        const safe = escapeHtml(query);
        grid.innerHTML = `<div style="grid-column: 1/-1; text-align: center; color: #94a3b8; padding: 30px 10px; line-height: 1.6;">
            <div style="font-size: 14px; color: #e2e8f0; margin-bottom: 4px;">"${safe}" is not available on the website</div>
            <div style="font-size: 12.5px;">Check the "1M+ Movies &amp; TV Shows" section below. Click a title to play it there.</div>
        </div>`;
    }
    const mInput = document.getElementById('massiveWatchInput');
    if (!mInput) return;
    if (mInput.value.trim() !== query) {
        mInput.value = query;
        const clearBtn = document.getElementById('massiveWatchClearBtn');
        if (clearBtn) clearBtn.style.display = 'flex';
        clearTimeout(massiveWatchDebounceTimer);
        massiveWatchDebounceTimer = setTimeout(() => runMassiveWatchSearch(query), 350);
    }
}

// ==================== NAVIGATION & CATEGORY SWITCH ====================

// noticeBanner-e কোন লেখা দেখাবে সেটা এক জায়গা থেকে ঠিক করা হয়, যাতে
// admin panel-e banner label save korar sathe sathe (page switch na kore-o)
// currently open category-r banner text update kora jay
const DEFAULT_NOTICE_TEXT = "We have Changed our Official Domain to BOTTMOVIES.Bookmarks Now";

// nav-link-er data-target (jemon "dc") r categories table-e save howa slug
// (jemon "DC") case-e mile na-o pare — tai exact match na paile case-insensitive
// vabe khuje dekha hoy, na hole thik thakleo sotti label-ta miss hoye jay
function getCategoryBannerLabel(category) {
    if (!categoryBannerLabels || !category) return null;
    if (categoryBannerLabels[category]) return categoryBannerLabels[category];
    const lower = String(category).toLowerCase();
    for (const key in categoryBannerLabels) {
        if (key.toLowerCase() === lower) return categoryBannerLabels[key];
    }
    return null;
}

function updateNoticeBannerText(category, targetLink) {
    const noticeText = document.getElementById('noticeBannerText');
    const noticeBanner = document.getElementById('noticeBanner');
    if (!targetLink) {
        targetLink = document.querySelector(`.nav-link[data-target="${category}"]`);
    }

    // Home page (category 'all')-e kono notice banner dekhano hobe na
    if (category === 'all') {
        if (noticeBanner) noticeBanner.style.display = 'none';
        return;
    }

    if (noticeText) {
        const customLabel = getCategoryBannerLabel(category);
        if (customLabel) {
            noticeText.innerText = customLabel;
        } else if (targetLink) {
            const customBanner = targetLink.getAttribute('data-banner');
            noticeText.innerText = customBanner || targetLink.innerText.trim();
        } else {
            noticeText.innerText = category;
        }
    }
    if (noticeBanner) noticeBanner.style.display = 'flex';
}

// Colours every parent of the active nav item: top-level button (MOVIES) and any
// intermediate dropdown item (English Movies) together with its arrow button.
function markActiveNavTrail(link) {
    if (!link) return;
    const ownLi = link.closest('li');
    // an item that itself has a sub menu: colour its own arrow button too
    const ownCaret = ownLi ? ownLi.querySelector(':scope > .sub-dropdown-toggle') : null;
    if (ownCaret) ownCaret.classList.add('active');

    let parentLi = ownLi && ownLi.parentElement ? ownLi.parentElement.closest('li.has-dropdown') : null;
    while (parentLi) {
        const parentAnchor = parentLi.querySelector(':scope > a');            // MOVIES toggle / English Movies link
        if (parentAnchor) parentAnchor.classList.add('active');
        const parentCaret = parentLi.querySelector(':scope > .sub-dropdown-toggle');
        if (parentCaret) parentCaret.classList.add('active');
        parentLi = parentLi.parentElement ? parentLi.parentElement.closest('li.has-dropdown') : null;
    }
}

// "Browse by genre / OTT" sudhu home page-e (category 'all') dekhabe; "1M+ Movies & TV Shows" search box sob page-e dekhabe
function updateBrowseSectionVisibility(category) {
    const isHome = category === 'all';
    const visible = { browseTmdbSection: isHome, massiveWatchSection: true };
    Object.keys(visible).forEach(id => {
        const sec = document.getElementById(id);
        if (sec) sec.style.display = visible[id] ? '' : 'none';
    });
}

function switchCategory(category, initialPage) {
    if (!category) return;

    const targetLink = document.querySelector(`.nav-link[data-target="${category}"]`);

    // Active state:
    //  - Home page  -> HOME button active (HOME, not the header logo which shares data-target="all")
    //  - a sub item -> the whole chain stays coloured: main button (MOVIES) + every parent
    //                  dropdown item (English Movies + its arrow) + the item itself (German Movies)
    document.querySelectorAll('.nav-link, .dropdown-toggle, .sub-dropdown-toggle, #mainNav li.has-dropdown > a')
        .forEach(el => el.classList.remove('active'));
    document.querySelectorAll(`.nav-link[data-target="${category}"]`).forEach(link => {
        link.classList.add('active');
        markActiveNavTrail(link);
    });

    document.body.setAttribute('data-category', category);
    updateBrowseSectionVisibility(category);

    updateNoticeBannerText(category, targetLink);

    // URL: home = "/", baki category = "/<category>" (kono # tag nei). Movie details page-e thakle URL bodlano hoy na.
    if (!isMoviePathname(window.location.pathname)) {
        const targetPath = categoryBasePath(category);
        if (window.location.pathname !== targetPath) {
            safeSetUrl('pushState', targetPath);
        }
    }

    if (typeof allMovies !== 'undefined' && Array.isArray(allMovies)) {
        if (category === 'all') {
            moviesList = [...allMovies];
        } else {
            moviesList = allMovies.filter(movie => {
                if (!movie.category) return false;
                if (Array.isArray(movie.category)) {
                    return movie.category.includes(category);
                }
                return String(movie.category).includes(category);
            });
        }
        currentFilteredMovies = [...moviesList];

        const searchInput = document.getElementById('searchInput');
        const searchSuggestions = document.getElementById('searchSuggestions');
        if (searchInput) searchInput.value = '';
        if (searchSuggestions) searchSuggestions.style.display = 'none';

        renderMoviesByPage(currentFilteredMovies, initialPage || 1);
    }

    updateHeroVisibilityForCategory(category);
}

// ============================================================
// ডাইনামিক নেভিগেশন মেনু (Admin -> Navigation ট্যাব থেকে যোগ করা items)
// ============================================================
// index.html-এ যেসব dropdown/sub-dropdown item আগে থেকেই আছে (Movies, Web Series, OTT Shows
// এবং তাদের ভেতরের সব লিংক), সেগুলোর প্রতিটার একটা স্থায়ী "manifest id" এখানে রাখা আছে।
// Admin প্যানেল থেকে নতুন item যোগ করার সময় এই id-গুলোর যেকোনো একটাকে "parent" হিসেবে বেছে
// নেওয়া যায় - এতে নতুন item ঠিক জায়গায় (সঠিক dropdown/sub-dropdown-এর ভেতরে) বসে যায়।
const STATIC_NAV_MANIFEST = [
    { id: 'movies', label: 'Movies (top menu)', kind: 'top' },
    { id: 'movies__english', label: '— English Movies', parent: 'movies' },
    { id: 'movies__hindi', label: '— Hindi Movies', parent: 'movies' },
    { id: 'movies__bangla', label: '— Bangla Movies', parent: 'movies' },
    { id: 'movies__korean', label: '— Korean Movies', parent: 'movies' },
    { id: 'movies__german', label: '—— German Movies', parent: 'movies__english' },
    { id: 'movies__spanish', label: '—— Spanish Movies', parent: 'movies__english' },

    { id: 'webseries', label: 'Web Series (top menu)', kind: 'top' },
    { id: 'webseries__english', label: '— English Series', parent: 'webseries' },
    { id: 'webseries__hindi', label: '— Hindi Series', parent: 'webseries' },
    { id: 'webseries__bangla', label: '— Bangla Series', parent: 'webseries' },
    { id: 'webseries__korean', label: '— Korean Series', parent: 'webseries' },
    { id: 'webseries__german', label: '—— German Series', parent: 'webseries__english' },
    { id: 'webseries__spanish', label: '—— Spanish Series', parent: 'webseries__english' },

    { id: 'ott', label: 'OTT Shows (top menu)', kind: 'top' },
    { id: 'ott__netflix', label: '— Netflix', parent: 'ott' },
    { id: 'ott__prime', label: '— Prime Video', parent: 'ott' },
    { id: 'ott__hbomax', label: '— HBO MAX', parent: 'ott' },
    { id: 'ott__disney', label: '— Disney+ Hotstar', parent: 'ott' },
    { id: 'ott__marvel', label: '—— Marvel', parent: 'ott__disney' },
    { id: 'ott__dc', label: '—— DC', parent: 'ott__disney' },
    { id: 'ott__crunchyroll', label: '— Crunchyroll', parent: 'ott' },
    { id: 'ott__hoichoi', label: '— Hoichoi', parent: 'ott' },
    { id: 'ott__chorki', label: '— Chorki', parent: 'ott' }
];

// manifest id -> ওই <li> খুঁজে বের করার জন্য CSS selector (data-target ভিত্তিক)
function resolveManifestNode(manifestId) {
    const map = {
        'movies': '#navMoviesToggle',
        'webseries': '#navWebSeriesToggle',
        'ott': '#navOttToggle',
        'movies__english': '.nav-link[data-target="english"]',
        'movies__hindi': '.nav-link[data-target="hindi"]',
        'movies__bangla': '.nav-link[data-target="bangla"]',
        'movies__korean': '.nav-link[data-target="korean"]',
        'movies__german': '.nav-link[data-target="german"]',
        'movies__spanish': '.nav-link[data-target="spanish"]',
        'webseries__english': '.nav-link[data-target="english-series"]',
        'webseries__hindi': '.nav-link[data-target="hindi-series"]',
        'webseries__bangla': '.nav-link[data-target="bangla-series"]',
        'webseries__korean': '.nav-link[data-target="korean-series"]',
        'webseries__german': '.nav-link[data-target="german-series"]',
        'webseries__spanish': '.nav-link[data-target="spanish-series"]',
        'ott__netflix': '.nav-link[data-target="netflix"]',
        'ott__prime': '.nav-link[data-target="prime-video"]',
        'ott__hbomax': '.nav-link[data-target="hbo-max"]',
        'ott__disney': '.nav-link[data-target="disney"]',
        'ott__marvel': '.nav-link[data-target="marvel"]',
        'ott__dc': '.nav-link[data-target="dc"]',
        'ott__crunchyroll': '.nav-link[data-target="crunchyroll"]',
        'ott__hoichoi': '.nav-link[data-target="hoichoi"]',
        'ott__chorki': '.nav-link[data-target="chorki"]'
    };
    const selector = map[manifestId];
    if (!selector) return null;
    const el = document.querySelector(selector);
    if (!el) return null;
    // টপ-লেভেল toggle হলে সরাসরি ওর পাশের <ul class="dropdown-menu"> রিটার্ন করি
    if (el.tagName === 'A' && el.classList.contains('dropdown-toggle')) {
        return el.parentElement.querySelector(':scope > .dropdown-menu');
    }
    // নাহলে এটা একটা .nav-link — এর প্যারেন্ট <li>-টাকে যদি ইতিমধ্যে sub-dropdown বানানো
    // না থাকে, বানিয়ে দিই (যাতে নতুন child বসানোর জায়গা তৈরি হয়)
    return ensureSubDropdownContainer(el.closest('li'));
}

// একটা সাধারণ <li> (যার এখনো নিজের কোনো নেস্টেড dropdown নেই) -কে dynamic ভাবে
// sub-dropdown বানিয়ে দেয় (arrow + খালি <ul class="dropdown-menu sub-menu"> যোগ করে)
function ensureSubDropdownContainer(li) {
    if (!li) return null;
    let subMenu = li.querySelector(':scope > .dropdown-menu.sub-menu');
    if (subMenu) return subMenu;

    li.classList.add('has-dropdown', 'sub-dropdown');
    const caret = document.createElement('span');
    caret.className = 'sub-dropdown-toggle';
    caret.setAttribute('role', 'button');
    caret.setAttribute('aria-label', 'More options');
    caret.textContent = '▾';
    li.appendChild(caret);

    subMenu = document.createElement('ul');
    subMenu.className = 'dropdown-menu sub-menu';
    li.appendChild(subMenu);
    return subMenu;
}

// অ্যাডমিন প্যানেল থেকে যোগ করা সব custom nav item লোড করে ঠিক জায়গায় বসিয়ে দেয়।
// আগে ইনজেক্ট করা custom item থাকলে সেগুলো আগে সরিয়ে (duplicate এড়াতে) আবার নতুন করে বসানো হয়।
async function renderCustomNavItems() {
    document.querySelectorAll('.custom-nav-item').forEach(el => el.remove());
    document.querySelectorAll('.custom-nav-toplevel').forEach(el => el.remove());

    if (typeof supabaseClient === 'undefined' || !supabaseClient) return;

    try {
        const { data, error } = await supabaseClient
            .from('nav_items')
            .select('*')
            .order('order_index', { ascending: true });
        if (error) throw error;

        window.__customNavItems = data || [];
        if (!data || data.length === 0) return;

        const byParent = {};
        data.forEach(item => {
            const key = item.parent_id == null ? (item.parent_manifest_id || 'ROOT') : ('db:' + item.parent_id);
            if (!byParent[key]) byParent[key] = [];
            byParent[key].push(item);
        });

        function renderInto(container, items) {
            items.forEach(item => {
                const li = document.createElement('li');
                li.className = 'custom-nav-item';
                li.setAttribute('data-nav-id', item.id);
                const a = document.createElement('a');
                a.href = '#';
                a.className = 'nav-link';
                if (item.category_slug) a.setAttribute('data-target', item.category_slug);
                if (item.data_banner) a.setAttribute('data-banner', item.data_banner);
                a.textContent = item.label;
                li.appendChild(a);
                container.appendChild(li);

                const children = byParent['db:' + item.id];
                if (children && children.length) {
                    const subMenu = ensureSubDropdownContainer(li);
                    if (subMenu) renderInto(subMenu, children);
                }
            });
        }

        // ROOT / নতুন টপ-লেভেল মেনু আইটেম (parent_manifest_id null এবং parent_id null)
        const rootItems = (byParent['ROOT'] || []).filter(it => !it.parent_manifest_id);
        const mainUl = document.querySelector('.main-nav > ul');
        const sportsLi = document.getElementById('sportsMenuLink')?.closest('li');
        rootItems.forEach(item => {
            const li = document.createElement('li');
            li.className = 'has-dropdown custom-nav-toplevel';
            li.setAttribute('data-nav-id', item.id);
            const a = document.createElement('a');
            a.href = '#';
            a.className = 'nav-link dropdown-toggle';
            if (item.category_slug) a.setAttribute('data-target', item.category_slug);
            a.textContent = item.label + ' ▾';
            const subUl = document.createElement('ul');
            subUl.className = 'dropdown-menu';
            li.appendChild(a);
            li.appendChild(subUl);
            if (mainUl) {
                if (sportsLi) mainUl.insertBefore(li, sportsLi);
                else mainUl.appendChild(li);
            }
            const children = byParent['db:' + item.id];
            if (children && children.length) renderInto(subUl, children);
        });

        // manifest-এর কোনো নির্দিষ্ট node-কে parent হিসেবে বেছে নেওয়া item গুলো
        Object.keys(byParent).forEach(key => {
            if (key === 'ROOT' || key.startsWith('db:')) return;
            const container = resolveManifestNode(key);
            if (container) renderInto(container, byParent[key]);
        });
    } catch (err) {
        console.error('renderCustomNavItems error:', err);
    }
}

function setupNavigation() {
    // ইভেন্ট ডেলিগেশন — document-এ একবারই লিসেনার বসানো থাকে (শুধু #mainNav-এ না, কারণ
    // logo আর "Bangla Dubbed"/"Anime-Flix" বাটনও .nav-link কিন্তু header-এ, #mainNav-এর বাইরে),
    // তাই অ্যাডমিন প্যানেল থেকে ডাইনামিকভাবে নতুন item যোগ হলেও আলাদা করে বাইন্ড করা লাগে না
    const mainNavEl = document.getElementById('mainNav');
    document.addEventListener('click', function(e) {
        const subCaret = e.target.closest('.sub-dropdown-toggle');
        if (subCaret) {
            e.preventDefault();
            e.stopPropagation();
            const parentLi = subCaret.closest('li.has-dropdown');
            if (!parentLi) return;
            const isOpen = parentLi.classList.contains('open');
            const siblingList = parentLi.parentElement;
            if (siblingList) {
                Array.from(siblingList.children).forEach(li => {
                    if (li !== parentLi) li.classList.remove('open');
                });
            }
            parentLi.classList.toggle('open', !isOpen);
            return;
        }

        const toggle = e.target.closest('.dropdown-toggle');
        if (toggle) {
            e.preventDefault();
            e.stopPropagation();
            const parentLi = toggle.parentElement;
            const isOpen = parentLi.classList.contains('open');
            document.querySelectorAll('.has-dropdown').forEach(li => li.classList.remove('open'));
            if (!isOpen) parentLi.classList.add('open');
            return;
        }

        const link = e.target.closest('.nav-link');
        if (link) {
            e.preventDefault();
            const category = link.getAttribute('data-target');
            if (!category) return;

            switchCategory(category);

            document.querySelectorAll('.has-dropdown').forEach(li => li.classList.remove('open'));
            if (document.activeElement) document.activeElement.blur();

            if (mainNavEl) mainNavEl.classList.remove('show-menu');
            document.body.classList.remove('menu-open');

            window.scrollTo({ top: 0, behavior: 'smooth' });
        }
    });

    window.addEventListener('popstate', function() {
        // URL path (/anime) ar ?page=N theke back/forward-e category ferot ana hoy
        const route = readCategoryFromLocation();
        if (!route) return;
        switchCategory(route.category || 'all', route.page);
    });
}

function initApp() {

    loadAdminExtraCategories();

    initAuth();
    setupNavigation();
    renderCustomNavItems();
    setupHeroBannerControls();

    fetchMoviesFromSupabase();

    const modalOverlay = document.getElementById('movieModalOverlay');
    if (modalOverlay) {
        modalOverlay.addEventListener('click', (e) => {
            if (e.target === modalOverlay) closeMovieModal();
        });
    }

    // Details page-er image (poster) right-click ar drag block: browser-er "Open image in new tab" menu ashbe na
    const blockModalImageMenu = function(e) {
        const t = e.target;
        if (t && t.closest && t.closest('#movieModalOverlay img')) e.preventDefault();
    };
    document.addEventListener('contextmenu', blockModalImageMenu);
    document.addEventListener('dragstart', blockModalImageMenu);

    document.addEventListener('click', function(e) {
        if (!e.target.closest('.has-dropdown')) {
            document.querySelectorAll('.has-dropdown').forEach(li => li.classList.remove('open'));
        }
        if (!e.target.closest('.search-container')) {
            const suggestions = document.getElementById('searchSuggestions');
            if (suggestions) suggestions.style.display = 'none';
        }
    });

    const searchBtn = document.getElementById('searchBtn');
    const searchInput = document.getElementById('searchInput');
    const searchSuggestions = document.getElementById('searchSuggestions');
    const searchClearBtn = document.getElementById('searchClearBtn');

    if (searchBtn) searchBtn.addEventListener('click', searchMovies);
    if (searchInput) {
        searchInput.addEventListener('keyup', (e) => { if (e.key === 'Enter') searchMovies(); });

        // প্রতি keystroke-এ সাথে সাথে (debounce ছাড়াই) clear (✕) বাটন আর hero banner টগল হবে,
        // যাতে টাইপ করা মাত্রই responsive লাগে - ভারী filtering কাজটা নিচের debounced ফাংশনে থাকে
        searchInput.addEventListener('input', function() {
            const hasQuery = !!searchInput.value.trim();
            if (searchClearBtn) searchClearBtn.style.display = hasQuery ? 'flex' : 'none';
            updateHeroVisibilityForSearch(hasQuery);
        });

        if (searchClearBtn) {
            searchClearBtn.addEventListener('click', function() {
                searchInput.value = '';
                searchClearBtn.style.display = 'none';
                if (searchSuggestions) { searchSuggestions.innerHTML = ''; searchSuggestions.style.display = 'none'; }
                currentFilteredMovies = [...moviesList];
                renderMoviesByPage(currentFilteredMovies, 1);
                updateHeroVisibilityForSearch(false);
                searchInput.focus();
            });
        }

        const handleSearchInput = debounce(function() {
            const query = searchInput.value.trim();

            searchSuggestions.innerHTML = '';
            if (!query) {
                searchSuggestions.style.display = 'none';
                currentFilteredMovies = [...moviesList];
                renderMoviesByPage(currentFilteredMovies, 1);
                return;
            }
            const matches = getSmartMatches(query);
            currentFilteredMovies = matches;
            renderMoviesByPage(currentFilteredMovies, 1);
            const watchReqId = ++watchDropdownRequestId;
            if (matches.length === 0) {
                searchSuggestions.style.display = 'none';
            }
            if (matches.length) {
                // Website-e ache emon naam-er section-er heading
                const dlHead = document.createElement('div');
                dlHead.className = 'watch-suggest-head';
                dlHead.textContent = 'Download and Watch';
                searchSuggestions.appendChild(dlHead);
            }
            matches.forEach(movie => {
                const item = document.createElement('div');
                item.className = 'suggestion-item';
                const suggestionYear = getCardYearLabel(movie);
                // Title + year duitai highlight hobe (jemon "2018" likhle year-o green hobe)
                const fullLabel = stripYearSuffix(movie.title) + (suggestionYear ? ` (${suggestionYear})` : '');
                const siteTypeLabel = movie.tmdbType === 'tv' ? 'TV Series' : 'Movie';
                const sitePosterUrl = movie.poster ? upgradePosterQuality(movie.poster) : '';
                const siteThumb = `<img class="sugg-thumb" ${sitePosterUrl ? `src="${escapeAttr(sitePosterUrl)}"` : ''} alt="" loading="lazy" referrerpolicy="no-referrer">`;
                item.innerHTML = `${siteThumb}<div class="sugg-info"><div class="sugg-title">${highlightSuggestionText(stripYearSuffix(movie.title), query)}</div><div class="sugg-meta">${siteTypeLabel}${suggestionYear ? ' • ' + suggestionYear : ''}</div></div>`;
                // Database-e poster na thakle TMDB theke poster nie ashe
                if (!sitePosterUrl) {
                    const thumbEl = item.querySelector('img.sugg-thumb');
                    fetchFreshTmdbPoster({ imdbId: movie.imdbId, tmdbId: movie.tmdbId, tmdbType: movie.tmdbType, title: movie.title, searchName: movie.searchName })
                        .then(url => { if (url && thumbEl && thumbEl.isConnected) thumbEl.src = upgradePosterQuality(url); })
                        .catch(() => {});
                }
                item.addEventListener('click', function() {
                    // Suggestion-e click korle sorasori oi content-er details page khule jabe
                    searchSuggestions.style.display = 'none';
                    openMovieModal(movie);
                });
                searchSuggestions.appendChild(item);
            });
            if (matches.length) searchSuggestions.style.display = 'block';

            // Website-er naam-er niche "Only Watch" section: TMDB theke naam (je content site-e nei)
            fetchWatchSuggestionItems(query).then(items => {
                if (watchReqId !== watchDropdownRequestId) return;
                const matchKeys = new Set(matches.map(m => titleWithoutYearNorm(m.title)));
                const fresh = items.filter(it => !matchKeys.has(titleWithoutYearNorm(it.title)));
                if (!fresh.length) return;
                const header = document.createElement('div');
                header.className = 'watch-suggest-head';
                header.textContent = 'Only Watch';
                searchSuggestions.appendChild(header);
                fresh.forEach(it => {
                    const el = document.createElement('div');
                    el.className = 'suggestion-item watch-suggest-item';
                    const label = it.title + (it.year ? ` (${it.year})` : '');
                    const wTypeLabel = it.type === 'tv' ? 'TV Series' : 'Movie';
                    el.innerHTML = `<img class="sugg-thumb" src="${escapeAttr(it.poster)}" alt="" loading="lazy" referrerpolicy="no-referrer"><div class="sugg-info"><div class="sugg-title">${highlightSuggestionText(it.title, query)}</div><div class="sugg-meta">${wTypeLabel}${it.year ? ' • ' + it.year : ''}</div></div>`;
                    el.addEventListener('click', function() {
                        searchSuggestions.style.display = 'none';
                        const fake = document.createElement('div');
                        fake.setAttribute('data-id', it.id);
                        fake.setAttribute('data-type', it.type);
                        fake.setAttribute('data-title', it.title);
                        fake.setAttribute('data-poster', it.poster);
                        fake.setAttribute('data-backdrop', it.backdrop);
                        fake.setAttribute('data-release', it.release);
                        selectMassiveWatchResult(fake);
                        const sec = document.getElementById('massiveWatchSection');
                        if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    });
                    searchSuggestions.appendChild(el);
                });
                searchSuggestions.style.display = 'block';
            });
        }, 350);
        searchInput.addEventListener('input', handleSearchInput);

        // Content-e click kore details page bondho korar pore search bar-e kichu lekha thakle
        // bar-e click/focus korle abar suggestion dekhabe
        const reopenSuggestions = () => {
            const q = searchInput.value.trim();
            if (!q) return;
            if (searchSuggestions.childElementCount) searchSuggestions.style.display = 'block';
            else handleSearchInput();
        };
        searchInput.addEventListener('focus', reopenSuggestions);
        searchInput.addEventListener('click', reopenSuggestions);
    }

    const menuToggleBtn = document.getElementById('menuToggleBtn');
    if (menuToggleBtn) {
        // Mobile menu-r height screen-er bhitore thakbe, jate neeche-r item (Sony LIV ইত্যাদি) scroll kore dekha jay
        const fitMobileNavHeight = function () {
            const nav = document.getElementById('mainNav');
            if (!nav) return;
            if (!nav.classList.contains('show-menu')) { nav.style.maxHeight = ''; return; }
            const top = nav.getBoundingClientRect().top;
            const vh = window.innerHeight || document.documentElement.clientHeight;
            nav.style.maxHeight = Math.max(160, vh - top - 8) + 'px';
        };
        menuToggleBtn.addEventListener('click', function(e) {
            e.stopPropagation();
            document.getElementById('mainNav').classList.toggle('show-menu');
            document.body.classList.toggle('menu-open');
            fitMobileNavHeight();
        });
        window.addEventListener('resize', fitMobileNavHeight);
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
} else {
    initApp();
}

// ==================== CHAT WIDGET & REQUEST ====================

function generateYearOptions() {
    let options = `<option value="" disabled selected>Select Year</option>`;
    for (let y = 2026; y >= 1900; y--) {
        options += `<option value="${y}">${y}</option>`;
    }
    return options;
}


let chatActiveTab = 'request';

function switchChatTab(tab) {
    chatActiveTab = tab;
    const titleEl = document.getElementById('chatWidgetTitle');
    const statusEl = document.getElementById('chatWidgetStatus');
    const composeBar = document.getElementById('chatComposeBar');
    const supportBtn = document.getElementById('chatTabSupportBtn');
    const requestBtn = document.getElementById('chatTabRequestBtn');

    if (tab === 'support') {
        if (titleEl) titleEl.textContent = 'Chat with support';
        if (statusEl) statusEl.innerHTML = '🕐 Last active an hour ago.';
        if (composeBar) composeBar.style.display = 'flex';
        if (supportBtn) supportBtn.style.zIndex = 2;
        if (requestBtn) requestBtn.style.zIndex = 1;
        renderSupportChat();
    } else {
        if (titleEl) titleEl.textContent = 'Request Here';
        if (statusEl) statusEl.innerHTML = '';
        if (composeBar) composeBar.style.display = 'none';
        if (supportBtn) supportBtn.style.zIndex = 1;
        if (requestBtn) requestBtn.style.zIndex = 2;
        resetChatWidget();
    }
}

function renderSupportChat() {
    const body = document.getElementById('chatWidgetBody');
    if (!body) return;
    body.innerHTML = `
        <div class="chat-msg-row">
            <div class="chat-msg-icon"><svg viewBox="0 0 24 24"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z"/></svg></div>
            <div class="chat-msg-bubble">How can we help with BottMovies?</div>
        </div>
    `;
}

function sendSupportMessage() {
    const input = document.getElementById('chatComposeInput');
    if (!input) return;
    const message = input.value.trim();
    if (!message) return;

    const body = document.getElementById('chatWidgetBody');
    if (body) {
        const row = document.createElement('div');
        row.className = 'chat-msg-row chat-msg-outgoing';
        row.innerHTML = `<div class="chat-msg-bubble">${escapeAttr(message)}</div>`;
        body.appendChild(row);
        body.scrollTop = body.scrollHeight;
    }
    input.value = '';

    supabaseClient.from('support_messages').insert([{ message: message, sender: 'visitor' }])
        .then(({ error }) => {
            if (error) {
                console.error('Support message save error:', error);
                alert('⚠️ Message could not be saved: ' + error.message);
            }
        });
}

function chatWidgetFormHTML() {
    return `
        <div class="chat-msg-row">
            <div class="chat-msg-icon">
                <svg viewBox="0 0 24 24"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z"/></svg>
            </div>
            <div class="chat-msg-bubble">
                Hello! Which movie or series would you like to request?
            </div>
        </div>
        <div class="chat-card-container">
            <div class="chat-input-wrapper">
                <input type="text" id="chatMovieName" placeholder="Movie / Series Name (e.g. Inception)" autocomplete="off">
            </div>
            <div class="chat-input-wrapper">
                <input type="text" id="chatMovieLink" placeholder="TMDB / IMDb Link (Optional)" autocomplete="off">
            </div>
            <div class="chat-input-wrapper select-wrapper">
                <select id="chatMovieYear">
                    ${generateYearOptions()}
                </select>
            </div>
            <button class="chat-submit-btn" onclick="submitChatRequest()">Submit</button>
        </div>
        <div class="chat-branding">
            We run on <strong>BottMovies</strong>
        </div>
    `;
}

// ==================== LIGHT / DARK THEME TOGGLE ====================

const THEME_STORAGE_KEY = 'bottmovies_theme';

const THEME_ICON_SUN = `
<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
    <circle cx="12" cy="12" r="5" fill="#fbbf24"/>
    <g stroke="#fbbf24" stroke-width="1.8" stroke-linecap="round">
        <line x1="12" y1="1" x2="12" y2="3.3"/>
        <line x1="12" y1="20.7" x2="12" y2="23"/>
        <line x1="1" y1="12" x2="3.3" y2="12"/>
        <line x1="20.7" y1="12" x2="23" y2="12"/>
        <line x1="4.22" y1="4.22" x2="5.87" y2="5.87"/>
        <line x1="18.13" y1="18.13" x2="19.78" y2="19.78"/>
        <line x1="4.22" y1="19.78" x2="5.87" y2="18.13"/>
        <line x1="18.13" y1="5.87" x2="19.78" y2="4.22"/>
    </g>
</svg>`;

const THEME_ICON_MOON = `
<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
    <path d="M20.5 13.6A8.5 8.5 0 1 1 10.4 3.5a6.8 6.8 0 0 0 10.1 10.1z" fill="#14161c"/>
</svg>`;

function getCurrentThemeMode() {
    return document.documentElement.classList.contains('light-mode') ? 'light' : 'dark';
}

function applyThemeToggleIcon() {
    const iconWrap = document.getElementById('themeToggleIcon');
    if (!iconWrap) return;
    iconWrap.innerHTML = getCurrentThemeMode() === 'light' ? THEME_ICON_MOON : THEME_ICON_SUN;
}

function setThemeMode(mode) {
    const isLight = mode === 'light';
    document.documentElement.classList.toggle('light-mode', isLight);
    try { localStorage.setItem(THEME_STORAGE_KEY, isLight ? 'light' : 'dark'); } catch (e) {}
    applyThemeToggleIcon();
}

function toggleThemeMode() {
    setThemeMode(getCurrentThemeMode() === 'light' ? 'dark' : 'light');
}

document.addEventListener('DOMContentLoaded', () => {
    // index.html এর head script এ localStorage চেক করে 'light-mode' ক্লাস আগেই বসিয়ে দেয় (flash এড়াতে),
    // এখানে শুধু বাটনের আইকনটা সেই অনুযায়ী সেট করে দেওয়া হচ্ছে
    applyThemeToggleIcon();
});

function resetChatWidget() {
    const body = document.getElementById('chatWidgetBody');
    if (body) body.innerHTML = chatWidgetFormHTML();
}

function toggleChatWidget() {
    const box = document.getElementById('chatWidgetBox');
    const btn = document.getElementById('chatWidgetBtn');
    if (!box) return;
    if (box.style.display === 'flex') {
        closeChatWidget();
    } else {
        switchChatTab('request');
        box.style.display = 'flex';
        btn.style.display = 'none';
    }
}

function closeChatWidget() {
    const box = document.getElementById('chatWidgetBox');
    const btn = document.getElementById('chatWidgetBtn');
    if (box) box.style.display = 'none';
    if (btn) btn.style.display = 'flex';
    switchChatTab('request');
}

function submitChatRequest() {
    const nameInput = document.getElementById('chatMovieName');
    const linkInput = document.getElementById('chatMovieLink');
    const yearSelect = document.getElementById('chatMovieYear');
    
    const name = nameInput ? nameInput.value.trim() : '';
    const link = linkInput ? linkInput.value.trim() : '';
    const year = yearSelect ? yearSelect.value : '';

    if (!name) {
        if (nameInput) nameInput.style.borderColor = '#ff3366';
        return;
    }

    let requestMsg = name;
    if (year) requestMsg += ` (${year})`;
    if (link) requestMsg += ` - Link: ${link}`;

    const templateParams = {
        movie_title: requestMsg,
        status: "Movie / Series Request"
    };

    supabaseClient.from('requests').insert([{ movie_title: name, reference_link: link || null, release_year: year || null, user_id: currentAuthSession?.user?.id || null }])
        .then(({ error }) => {
            if (error) {
                console.error('Request save error:', error);
                alert('⚠️ Request could not be saved to database: ' + error.message);
            }
        });

    emailjs.send(EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID, templateParams)
        .then(() => {
            const body = document.getElementById('chatWidgetBody');
            if (body) {
                body.innerHTML = `
                    <div class="chat-msg-row">
                        <div class="chat-msg-icon"><svg viewBox="0 0 24 24"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z"/></svg></div>
                        <div class="chat-msg-bubble">🎉 Thank you! Your request for <strong>${name}</strong> has been sent successfully. We will upload it soon!</div>
                    </div>
                    <div class="chat-branding" style="margin-top:20px;">We run on <strong>BottMovies</strong></div>
                `;
            }
        })
        .catch((error) => {
            console.error("EmailJS Error:", error);
            alert("Failed to send request. Please try again later.");
        });
}
// পাসওয়ার্ড "strong" কিনা চেক করে — কমপক্ষে ৮ ক্যারেক্টার, অন্তত একটা বড় হাতের অক্ষর,
// একটা ছোট হাতের অক্ষর, এবং একটা সংখ্যা থাকতে হবে (Sign Up, Forgot Password, Change Password — সব জায়গায় একই নিয়ম)
function isStrongPassword(pw) {
    return typeof pw === 'string' && pw.length >= 8 && /[A-Z]/.test(pw) && /[a-z]/.test(pw) && /[0-9]/.test(pw);
}
const STRONG_PASSWORD_MSG = 'Password must be at least 8 characters and include an uppercase letter, a lowercase letter, and a number.';

// ==================== AUTHENTICATION (Sign In / Sign Up / Dashboard) ====================
// Supabase Auth ব্যবহার করা হয়েছে — session ডিফল্টভাবেই localStorage-এ persist হয়,
// তাই page refresh করলে বা site-এর অন্য পেজে গেলেও login state হারায় না।

let currentAuthSession = null;

function isCurrentUserAdmin(session) {
    const email = session?.user?.email;
    return !!email && email.toLowerCase() === ADMIN_TRIGGER_EMAIL.toLowerCase();
}

// user_metadata তে সাইনআপের সময় username সেভ করা থাকে - সেখান থেকেই দেখানো হয়,
// (পুরনো account যেগুলোর username নেই, যেমন Admin - সেগুলোর জন্য email এর @ এর আগের অংশ দেখানো হয়)
function getDisplayUsername(session) {
    const uname = session?.user?.user_metadata?.username;
    if (uname) return uname;
    const email = session?.user?.email || '';
    return email.split('@')[0] || email;
}

// Login/Forgot-Password ফিল্ডে username বা email - যা দেওয়া হয়েছে সেটা থেকে আসল email বের করে
async function resolveLoginEmail(identifier) {
    if (!identifier) return null;
    if (identifier.includes('@')) return identifier; // সরাসরি email দেওয়া হয়েছে
    try {
        const { data, error } = await supabaseClient.rpc('get_email_for_username', { uname: identifier });
        if (error) { console.error('Username lookup error:', error); return null; }
        return data || null;
    } catch (e) {
        console.error('Username lookup error:', e);
        return null;
    }
}

function updateAuthUI(session) {
    currentAuthSession = session;
    // Admin login kora device-e visit track hobe na (traffic-e admin-er nijer visit dhukbe na)
    if (isCurrentUserAdmin(session)) { try { localStorage.setItem('bm_admin_device', '1'); } catch (e) {} }
    const loggedOutBox = document.getElementById('authActionsLoggedOut');
    const loggedInBox = document.getElementById('authActionsLoggedIn');
    const emailLabel = document.getElementById('authUserEmail');
    const mobileLabel = document.getElementById('authIconMobileLabel');
    const dashboardBtn = document.getElementById('btnAuthDashboard');
    if (!loggedOutBox || !loggedInBox) return;

    if (session && session.user) {
        loggedOutBox.style.display = 'none';
        loggedInBox.style.display = 'flex';
        if (emailLabel) {
            const uname = getDisplayUsername(session);
            emailLabel.textContent = isCurrentUserAdmin(session) ? `👑 ${uname}` : `👤 ${uname}`;
        }
        // Admin এর জন্য "Dashboard" (Admin Panel), সাধারণ ইউজারের জন্য "My Dashboard" — যাতে দুটো আলাদা বোঝা যায়
        const dashboardLabel = isCurrentUserAdmin(session) ? 'Dashboard' : 'My Dashboard';
        if (dashboardBtn) dashboardBtn.textContent = dashboardLabel;
        if (mobileLabel) mobileLabel.textContent = 'Dashboard'; // mobile-e choto rakhar jonno shobar jonno ek-i label
        const mobileAuthBtn = document.getElementById('authIconMobile');
        if (mobileAuthBtn) mobileAuthBtn.classList.add('is-logged-in');
        loadUserFavoriteIds(); // heart আইকনগুলো ঠিকমতো দেখানোর জন্য সাইনইন করার সাথে সাথেই favorites লোড করে নাও
    } else {
        loggedOutBox.style.display = 'flex';
        loggedInBox.style.display = 'none';
        if (emailLabel) emailLabel.textContent = '';
        if (mobileLabel) mobileLabel.textContent = 'Login';
        const mobileAuthBtnOut = document.getElementById('authIconMobile');
        if (mobileAuthBtnOut) mobileAuthBtnOut.classList.remove('is-logged-in');
        // sign out হয়ে গেলে dashboard/admin panel খোলা থাকলে বন্ধ করে দাও
        closeAdminPanel();
        closeUserDashboard();
        userFavoriteIds = new Set(); // sign out করলে favorites cache খালি করে দাও
    }
    myCommentIdentityCache = null; // login/logout হলে পুরনো identity cache বাতিল
    // comment box খোলা থাকলে login/logout এর সাথে সাথেই সেখানে avatar+নাম বা "please login" আপডেট হয়ে যাবে
    if (commentsCurrentMovieId !== null && commentsCurrentMovieId !== undefined) renderCommentComposer();
}

async function initAuth() {
    try {
        const { data: { session } } = await supabaseClient.auth.getSession();
        updateAuthUI(session);
        logSiteVisit();
        syncGoogleAvatarIfNeeded(session); // পুরনো Google ইউজার (যাদের avatar_url এখনো ফাঁকা) পেজ লোড হওয়ার সময়ও sync হয়ে যাবে

        const params = new URLSearchParams(window.location.search);
        // dmca.html / report-broken-links.html ইত্যাদি পেজ থেকে "Dashboard" এ ক্লিক করলে
        // ?dashboard=1 নিয়ে index.html-এ ফেরত আসে — সাথে সাথেই dashboard খুলে যায়
        // (page refresh করলেও এই একই লজিকে Dashboard/Admin panel খোলা অবস্থাতেই থাকে, home এ ফিরে যায় না)
        if (session && params.get('dashboard') === '1') {
            openDashboard();
        } else if (!session && params.has('dashboard')) {
            clearDashboardUrlParam(); // session না থাকলে পুরনো ?dashboard=1 URL থেকে সরিয়ে দাও
        }
        // ?auth=signin বা ?auth=signup (পুরনো লিংকে ?auth=1 থাকলে সেটাও signin ধরে নেওয়া হয়) —
        // page refresh দিলেও Login/Register পেজেই থাকবে, home এ চলে যাবে না
        const authParam = params.get('auth');
        if (!session && authParam) {
            openAuthModal(authParam === 'signup' ? 'signup' : 'signin');
        }
    } catch (e) {
        console.error('Auth init error:', e);
    }

    supabaseClient.auth.onAuthStateChange((_event, newSession) => {
        updateAuthUI(newSession);
        if (_event === 'SIGNED_IN') syncGoogleAvatarIfNeeded(newSession); // নতুন করে Google দিয়ে সাইন-ইন করলে
    });
}

// Google দিয়ে sign in করলে Google account-এর profile picture-টা নিজে থেকেই
// Dashboard-এর avatar হিসেবে বসিয়ে দেয় — কিন্তু শুধু তখনই, যখন ইউজার আগে থেকে
// নিজের কোনো avatar আপলোড/সেট করেনি। ইউজার পরে নিজে থেকে avatar বদলে ফেললে,
// সেটাই থেকে যাবে, পরের বার লগইন করলেও আর Google ছবি দিয়ে override হবে না।
async function syncGoogleAvatarIfNeeded(session) {
    try {
        const user = session?.user;
        if (!user) return;

        const isGoogleUser = (user.app_metadata?.provider === 'google') ||
            (Array.isArray(user.identities) && user.identities.some(i => i.provider === 'google'));
        if (!isGoogleUser) return;

        // Supabase সাধারণত Google প্রোফাইল ছবিটা user_metadata.avatar_url অথবা .picture হিসেবে রাখে
        const googlePic = user.user_metadata?.avatar_url || user.user_metadata?.picture;
        if (!googlePic) return;

        const { data: profile, error } = await supabaseClient
            .from('profiles')
            .select('avatar_url')
            .eq('id', user.id)
            .maybeSingle();
        if (error) { console.error('Google avatar sync check error:', error); return; }

        if (!profile || !profile.avatar_url) {
            const { error: updateError } = await supabaseClient
                .from('profiles')
                .update({ avatar_url: googlePic })
                .eq('id', user.id);
            if (updateError) { console.error('Google avatar sync update error:', updateError); return; }

            // Dashboard খোলা থাকলে সাথে সাথেই নতুন ছবি দেখাও (রিফ্রেশ করা ছাড়াই)
            const avatarEl = document.getElementById('userDashAvatarPreview');
            if (avatarEl) avatarEl.src = googlePic;
            myCommentIdentityCache = null;
            if (commentsCurrentMovieId !== null && commentsCurrentMovieId !== undefined) renderCommentComposer();
        }
    } catch (e) {
        console.error('Unexpected error syncing Google avatar:', e);
    }
}

function openAuthModal(tab) {
    const overlay = document.getElementById('authOverlay');
    if (!overlay) return;
    overlay.style.display = 'block';
    document.body.classList.add('modal-open');
    switchAuthTab(tab || 'signin'); // এটাই URL সিঙ্ক করে দেয়, যাতে refresh এ এই পেজেই থাকে
}
function closeAuthModal() {
    const overlay = document.getElementById('authOverlay');
    if (overlay) overlay.style.display = 'none';
    document.body.classList.remove('modal-open');
    cancelPendingRecoverySessionIfAny(); // ভুল করে/মাঝপথে মোডাল বন্ধ করে দিলে temporary recovery session sign-out করে দাও
    resetAuthForm(); // পেজ বন্ধ করার পর ফর্মে টাইপ করা কোনো লেখা যেন থেকে না যায়
    // URL থেকে ?auth সরিয়ে দাও, নাহলে পরের বার refresh দিলে আবার এই পেজ খুলে যাবে
    const params = new URLSearchParams(window.location.search);
    if (params.has('auth')) {
        params.delete('auth');
        const newSearch = params.toString();
        const newUrl = window.location.pathname + (newSearch ? '?' + newSearch : '');
        history.replaceState(null, '', newUrl);
    }
}

// Login/Register মোডাল বন্ধ করলে দুটো ফর্মেরই সব input/message খালি করে দেয়,
// যাতে আবার খুললে আগের টাইপ করা ইমেইল/পাসওয়ার্ড/এরর মেসেজ দেখা না যায়
function resetAuthForm() {
    ['signinEmail', 'signinPassword', 'signupUsername', 'signupEmail', 'signupPassword', 'signupPasswordConfirm', 'signupCaptchaInput', 'fpIdentifier', 'fpOtpInput', 'fpNewPassword', 'fpConfirmPassword'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });
    ['authSigninMsg', 'authSignupMsg', 'signupUsernameMsg', 'fpEmailMsg', 'fpOtpMsg', 'fpNewPasswordMsg'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = '';
    });
    updateAuthPasswordStrength('');
    clearInterval(fpResendTimer);
    fpResolvedEmail = null;
    const forgotTab = document.getElementById('authTabForgot');
    if (forgotTab) forgotTab.style.display = 'none';
    const tabsBar = document.querySelector('.auth-tabs');
    if (tabsBar) tabsBar.style.display = 'flex';
}
function switchAuthTab(tab) {
    const signinTab = document.getElementById('authTabSignin');
    const signupTab = document.getElementById('authTabSignup');
    if (!signinTab || !signupTab) return;
    const isSignup = tab === 'signup';
    signinTab.style.display = isSignup ? 'none' : 'block';
    signupTab.style.display = isSignup ? 'block' : 'none';

    // উপরের Login/Register tab বাটন দুটোর active state সিঙ্ক করা
    const signinBtn = document.getElementById('authTabBtnSignin');
    const signupBtn = document.getElementById('authTabBtnSignup');
    if (signinBtn && signupBtn) {
        signinBtn.classList.toggle('active', !isSignup);
        signupBtn.classList.toggle('active', isSignup);
    }

    if (isSignup) generateAuthCaptcha(); // Register পেজে গেলেই নতুন captcha code বসিয়ে দাও

    // Auth পেজ এখন খোলা থাকলে URL এ ?auth=signin/signup বসিয়ে রাখো — page refresh এর পরও
    // এই পেজেই থাকবে, home এ চলে যাবে না
    const overlay = document.getElementById('authOverlay');
    if (overlay && overlay.style.display !== 'none') {
        const params = new URLSearchParams(window.location.search);
        params.set('auth', isSignup ? 'signup' : 'signin');
        params.delete('dashboard'); // auth আর dashboard একসাথে URL এ থাকবে না
        const newUrl = window.location.pathname + '?' + params.toString();
        history.replaceState(null, '', newUrl);
    }
}

// ছোট device-এ header-এ শুধু account icon দেখা যায় (img2 এর মতো) - সেটাতে ক্লিক করলে
// লগইন থাকলে Dashboard, না থাকলে Login page খুলে যায়
function handleMobileAuthIconClick() {
    if (currentAuthSession && currentAuthSession.user) {
        openDashboard();
    } else {
        openAuthModal('signin');
    }
}

// পাসওয়ার্ড ফিল্ডের চোখ আইকনে ক্লিক করলে টেক্সট show/hide হয়
const AUTH_EYE_ICON_OPEN = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7Z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
const AUTH_EYE_ICON_CLOSED = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-7 0-11-7-11-7a20.6 20.6 0 0 1 4.22-5.06M9.9 4.24A10.94 10.94 0 0 1 12 4c7 0 11 7 11 7a20.6 20.6 0 0 1-2.16 3.19M14.12 14.12a3 3 0 1 1-4.24-4.24"></path><path d="M1 1l22 22"></path></svg>';
function toggleAuthPasswordVisibility(fieldId, btn) {
    const input = document.getElementById(fieldId);
    if (!input) return;
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    btn.classList.toggle('is-visible', !showing);
    btn.innerHTML = showing ? AUTH_EYE_ICON_OPEN : AUTH_EYE_ICON_CLOSED;
}

// ==================== FORGOT PASSWORD (OTP based, no email link) ====================
// আগে magic-link পাঠানো হতো, কিন্তু সেই লিংকে ক্লিক করলে সরাসরি হোমপেজে চলে যেত (কোনো
// "set new password" পেজ ছিল না)। তাই পুরো ফ্লো-টা এখন OTP-ভিত্তিক করে দেওয়া হয়েছে:
//   ধাপ ১: Username/Email দিলে Supabase একটা 6-digit code মেইল করে
//   ধাপ ২: সেই code বসালে verifyOtp() দিয়ে যাচাই হয় (type: 'recovery')
//   ধাপ ৩: verify সফল হলে নতুন password + repeat password ফিল্ড আসে, updateUser() দিয়ে
//          আসল account password টাই সেট হয়ে যায় (Supabase auth এ)
//
// ⚠️ গুরুত্বপূর্ণ (কোডে করা যায় না, Supabase Dashboard থেকে করতে হবে):
// Supabase Dashboard → Authentication → Email Templates → "Reset Password" টেমপ্লেটে
// অবশ্যই {{ .Token }} ভেরিয়েবলটা বসাতে হবে (যেমন: "Your code is: {{ .Token }}"),
// তা না হলে মেইলে কোনো OTP code-ই আসবে না — শুধু আগের মতো লিংক আসবে।

let fpResolvedEmail = null;       // OTP পাঠানোর সময় resolve হওয়া আসল email
let fpRecoverySessionActive = false; // verifyOtp সফল হওয়ার পর থেকে password update না হওয়া পর্যন্ত true
let fpResendTimer = null;
let fpResendSecondsLeft = 0;

// পাসওয়ার্ড রিসেট মাঝপথে রেখে মোডাল বন্ধ করে দিলে/back করলে, verifyOtp দিয়ে খোলা
// temporary session টা sign out করে দেয় (নিরাপত্তার জন্য - পাবলিক/শেয়ার করা ডিভাইসে যেন
// অচেনা কেউ password change না করে সেই recovery session ব্যবহার করে থাকতে না পারে)
async function cancelPendingRecoverySessionIfAny() {
    if (fpRecoverySessionActive) {
        fpRecoverySessionActive = false;
        try { await supabaseClient.auth.signOut(); } catch (e) { /* ignore */ }
    }
}

function showForgotStep(step) {
    const stepIds = { email: 'fpStepEmail', otp: 'fpStepOtp', newpass: 'fpStepNewPassword', done: 'fpStepDone' };
    Object.entries(stepIds).forEach(([key, id]) => {
        const el = document.getElementById(id);
        if (el) el.style.display = (key === step) ? 'flex' : 'none';
    });
    if (step === 'otp') {
        const otpInput = document.getElementById('fpOtpInput');
        if (otpInput) { otpInput.value = ''; setTimeout(() => otpInput.focus(), 50); }
    }
}

// "Forgot password?" লিংকে ক্লিক করলে Login ফর্ম থেকে এই ৩-ধাপের ফ্লো-তে চলে আসে
function openForgotPasswordFlow() {
    const signinEmailVal = (document.getElementById('signinEmail')?.value || '').trim();
    const fpIdentifier = document.getElementById('fpIdentifier');
    if (fpIdentifier) fpIdentifier.value = signinEmailVal;

    fpResolvedEmail = null;
    fpRecoverySessionActive = false;
    clearInterval(fpResendTimer);

    ['fpEmailMsg', 'fpOtpMsg', 'fpNewPasswordMsg'].forEach(id => {
        const el = document.getElementById(id);
        if (el) { el.textContent = ''; el.className = 'admin-form-msg'; }
    });
    ['fpOtpInput', 'fpNewPassword', 'fpConfirmPassword'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });
    const resendLink = document.getElementById('fpResendLink');
    if (resendLink) { resendLink.textContent = 'Resend code'; resendLink.classList.remove('disabled'); }

    const tabsBar = document.querySelector('.auth-tabs');
    if (tabsBar) tabsBar.style.display = 'none';
    const signinTab = document.getElementById('authTabSignin');
    const signupTab = document.getElementById('authTabSignup');
    if (signinTab) signinTab.style.display = 'none';
    if (signupTab) signupTab.style.display = 'none';
    const forgotTab = document.getElementById('authTabForgot');
    if (forgotTab) forgotTab.style.display = 'flex';
    showForgotStep('email');
}

// "← Back to Login" - forgot flow থেকে বেরিয়ে আবার Login ট্যাবে ফিরে যায়
async function closeForgotPasswordFlow() {
    await cancelPendingRecoverySessionIfAny();
    clearInterval(fpResendTimer);
    const forgotTab = document.getElementById('authTabForgot');
    if (forgotTab) forgotTab.style.display = 'none';
    const tabsBar = document.querySelector('.auth-tabs');
    if (tabsBar) tabsBar.style.display = 'flex';
    switchAuthTab('signin');
}

// Resend লিংকে ৪৫ সেকেন্ডের cooldown - বারবার ক্লিক করে স্প্যাম পাঠানো ঠেকানোর জন্য
function startResendCooldown(seconds) {
    const link = document.getElementById('fpResendLink');
    if (!link) return;
    fpResendSecondsLeft = seconds || 45;
    clearInterval(fpResendTimer);
    function tick() {
        if (fpResendSecondsLeft <= 0) {
            link.textContent = 'Resend code';
            link.classList.remove('disabled');
            clearInterval(fpResendTimer);
            return;
        }
        link.textContent = `Resend code (${fpResendSecondsLeft}s)`;
        link.classList.add('disabled');
        fpResendSecondsLeft--;
    }
    tick();
    fpResendTimer = setInterval(tick, 1000);
}

// ধাপ ১ → Username/Email দিয়ে Supabase কে OTP code মেইল করতে বলে
// (isResend=true হলে ধাপ ২ থেকে "Resend code" চাপার ফলে আবার একই email এ নতুন code পাঠাবে)
async function handleSendResetOtp(isResend) {
    if (isResend && document.getElementById('fpResendLink')?.classList.contains('disabled')) return;

    const identifierInput = document.getElementById('fpIdentifier');
    const identifier = (identifierInput?.value || '').trim();
    const msgEl = document.getElementById(isResend ? 'fpOtpMsg' : 'fpEmailMsg');

    if (!identifier) {
        if (msgEl) { msgEl.textContent = 'Please enter your Username/Email first.'; msgEl.className = 'admin-form-msg error'; }
        identifierInput?.focus();
        return;
    }
    if (msgEl) { msgEl.textContent = 'Sending code...'; msgEl.className = 'admin-form-msg'; }
    try {
        const email = await resolveLoginEmail(identifier);
        if (!email) {
            if (msgEl) { msgEl.textContent = 'Incorrect Username or Password'; msgEl.className = 'admin-form-msg error'; }
            return;
        }

        // এই email দিয়ে আদৌ কোনো account আছে কিনা চেক করা হচ্ছে
        // (Supabase ডিফল্টভাবে না থাকলেও silently "success" দেখায়, নিরাপত্তার জন্য —
        // কিন্তু এই সাইটে আমরা ইউজারকে স্পষ্ট warning দেখাতে চাই)
        const { data: emailExists, error: checkError } = await supabaseClient.rpc('check_email_exists', { check_email: email });
        if (checkError) {
            console.error('Email existence check error:', checkError);
            // চেক ব্যর্থ হলে নিরাপত্তার স্বার্থে আগের মতোই এগিয়ে যাওয়া হচ্ছে (fail-open),
            // যাতে এই RPC ফাংশনটা এখনো সেটআপ করা না থাকলে পুরো ফ্লো ভেঙে না যায়
        } else if (emailExists === false) {
            if (msgEl) { msgEl.textContent = 'No account found with this email/username.'; msgEl.className = 'admin-form-msg error'; }
            return;
        }

        const { error } = await supabaseClient.auth.resetPasswordForEmail(email);
        if (error) {
            if (msgEl) { msgEl.textContent = error.message; msgEl.className = 'admin-form-msg error'; }
            return;
        }
        fpResolvedEmail = email;
        const emailLabel = document.getElementById('fpOtpEmailLabel');
        if (emailLabel) emailLabel.textContent = email;

        if (msgEl) { msgEl.textContent = (isResend ? 'A new code has been sent ✅' : 'Code sent ✅'); msgEl.className = 'admin-form-msg success'; }
        if (!isResend) showForgotStep('otp');
        startResendCooldown(45);
    } catch (e) {
        if (msgEl) { msgEl.textContent = 'Something went wrong, please try again.'; msgEl.className = 'admin-form-msg error'; }
    }
}

// ধাপ ২ → ইউজারের বসানো 6-digit code Supabase এর সাথে verify করে (type: 'recovery')
// সফল হলে সাময়িক একটা session তৈরি হয়ে যায়, যেটা দিয়ে পরের ধাপে updateUser() কল করা যাবে
async function handleVerifyResetOtp() {
    const otpInput = document.getElementById('fpOtpInput');
    const code = (otpInput?.value || '').trim();
    const msgEl = document.getElementById('fpOtpMsg');

    if (!fpResolvedEmail) { showForgotStep('email'); return; }
    if (!/^\d{6}$/.test(code)) {
        if (msgEl) { msgEl.textContent = 'Please enter the 6-digit code from your email.'; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    if (msgEl) { msgEl.textContent = 'Verifying...'; msgEl.className = 'admin-form-msg'; }
    try {
        const { error } = await supabaseClient.auth.verifyOtp({ email: fpResolvedEmail, token: code, type: 'recovery' });
        if (error) {
            if (msgEl) { msgEl.textContent = '❌ ' + (error.message || 'Invalid or expired code.'); msgEl.className = 'admin-form-msg error'; }
            return;
        }
        fpRecoverySessionActive = true;
        clearInterval(fpResendTimer);
        showForgotStep('newpass');
    } catch (e) {
        if (msgEl) { msgEl.textContent = 'Something went wrong, please try again.'; msgEl.className = 'admin-form-msg error'; }
    }
}

// ধাপ ৩ → নতুন password + repeat password যাচাই করে আসল account password আপডেট করে
async function handleSubmitNewPassword() {
    const msgEl = document.getElementById('fpNewPasswordMsg');
    const newPass = document.getElementById('fpNewPassword')?.value || '';
    const confirmPass = document.getElementById('fpConfirmPassword')?.value || '';

    if (!isStrongPassword(newPass)) {
        if (msgEl) { msgEl.textContent = STRONG_PASSWORD_MSG; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    if (newPass !== confirmPass) {
        if (msgEl) { msgEl.textContent = 'New passwords do not match.'; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    if (msgEl) { msgEl.textContent = 'Updating...'; msgEl.className = 'admin-form-msg'; }
    try {
        const { error } = await supabaseClient.auth.updateUser({ password: newPass });
        if (error) throw error;
        fpRecoverySessionActive = false; // password change হয়ে গেছে - এখন এটা normal logged-in session
        showForgotStep('done');
    } catch (err) {
        if (msgEl) { msgEl.textContent = '❌ ' + (err?.message || 'Could not update password'); msgEl.className = 'admin-form-msg error'; }
    }
}

// ==================== REGISTER CAPTCHA ====================
// প্রতিবার Register ট্যাব খুললে বা রিফ্রেশ আইকনে ক্লিক করলে নতুন র‍্যান্ডম সংখ্যা দেখায়।
let currentAuthCaptcha = '';
function generateAuthCaptcha() {
    let code = '';
    for (let i = 0; i < 4; i++) code += Math.floor(Math.random() * 10);
    currentAuthCaptcha = code;
    const codeEl = document.getElementById('authCaptchaCode');
    if (codeEl) codeEl.textContent = code.split('').join('  ');
    const captchaInput = document.getElementById('signupCaptchaInput');
    if (captchaInput) captchaInput.value = '';
}

// ==================== USERNAME LIVE AVAILABILITY CHECK ====================
// টাইপ করার সাথে সাথে (debounce করে) চেক করে এই username অন্য কেউ আগে থেকেই নিয়ে রেখেছে কিনা
const usernameCheckTimers = {};
async function checkUsernameLive(inputEl, msgElId, isDashboard) {
    const msgEl = document.getElementById(msgElId);
    if (!inputEl || !msgEl) return;
    const value = (inputEl.value || '').trim();
    clearTimeout(usernameCheckTimers[msgElId]);

    if (!value) { msgEl.textContent = ''; msgEl.className = 'auth-field-msg'; return; }
    if (!/^[a-z0-9_]{3,20}$/.test(value)) {
        msgEl.textContent = 'Username: 3-20 chars, lowercase letters/numbers/_ only.';
        msgEl.className = 'auth-field-msg taken';
        return;
    }

    msgEl.textContent = 'Checking availability...';
    msgEl.className = 'auth-field-msg checking';

    usernameCheckTimers[msgElId] = setTimeout(async () => {
        try {
            let query = supabaseClient.from('profiles').select('id').ilike('username', value);
            if (isDashboard && currentAuthSession?.user?.id) query = query.neq('id', currentAuthSession.user.id);
            const { data, error } = await query.maybeSingle();
            if (inputEl.value.trim() !== value) return; // ততক্ষণে ইউজার আরও টাইপ করেছে, পুরনো ফলাফল বাতিল
            if (error) { msgEl.textContent = ''; msgEl.className = 'auth-field-msg'; return; }
            if (data) {
                msgEl.textContent = '✖ This username is already taken.';
                msgEl.className = 'auth-field-msg taken';
            } else {
                msgEl.textContent = '✓ This username is available.';
                msgEl.className = 'auth-field-msg available';
            }
        } catch (e) {
            msgEl.textContent = '';
            msgEl.className = 'auth-field-msg';
        }
    }, 450);
}

// ---------- Username suggestions (refresh icon, img6-style regenerate) ----------
// শুধু lowercase letter/number রেখে বাকি সব বাদ দিয়ে একটা slug বানায়। খালি string ফেরত
// দিতে পারে (fallback 'user' দেওয়া হয় না) যাতে caller বুঝতে পারে input আসলে খালি ছিল।
function slugifyForUsername(name) {
    return (name || '')
        .toLowerCase()
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '') // accent বাদ দাও
        .replace(/[^a-z0-9]+/g, '')
        .slice(0, 14);
}

// Full Name আর Email এর মধ্যে মিল রেখে username এর বেস (mool অংশ) বানানো হয়:
// - Full Name দেওয়া থাকলে সেটাই ব্যবহার হয়, যেমন "The Rain" -> "therain"
// - Full Name খালি থাকলে Email এর @ চিহ্নের আগের অংশ ব্যবহার হয়, যেমন "john.doe@gmail.com" -> "johndoe"
// - দুটোই খালি থাকলে খালি string ফেরত দেওয়া হয় (আর "user" এর মতো random fallback বসানো হয় না,
//   যাতে Full Name/Email কিছু না দিলে username auto আসবে না)
function getUsernameBase(fullName, email) {
    const nameBase = slugifyForUsername(fullName);
    if (nameBase) return nameBase;
    const emailLocalPart = (email || '').split('@')[0];
    return slugifyForUsername(emailLocalPart);
}

// বেস username (যেমন "therain") থেকে শুরু করে ক্রমান্বয়ে সংখ্যা যোগ করে (therain, therain1,
// therain2, ...) প্রথম যেটা available পাওয়া যায় সেটা সাজেস্ট করে - এলোমেলো random সংখ্যার
// বদলে predictable, নাম/ইমেইলের সাথে মিলযুক্ত username দেখানোর জন্য।
// Full Name এবং Email দুটোই খালি থাকলে খালি string ('') ফেরত দেয় - অর্থাৎ কোনো suggestion দেয় না।
async function generateAvailableUsername(fullName, excludeUserId, email) {
    const base = getUsernameBase(fullName, email);
    if (!base) return ''; // Full Name/Email কিছুই নেই - suggest করার মতো কিছু নেই
    for (let suffix = 0; suffix <= 50; suffix++) {
        let candidate = suffix === 0 ? base : (base + suffix);
        candidate = candidate.slice(0, 20);
        if (candidate.length < 3) candidate = (candidate + '000').slice(0, 3); // মিনিমাম ৩ ক্যারেক্টার
        try {
            let query = supabaseClient.from('profiles').select('id').ilike('username', candidate);
            if (excludeUserId) query = query.neq('id', excludeUserId);
            const { data } = await query.maybeSingle();
            if (!data) return candidate;
        } catch (e) {
            return candidate; // চেক ব্যর্থ হলেও একটা সাজেশন দিয়ে দাও, সাবমিটের সময় আবার যাচাই হবেই
        }
    }
    return (base + Date.now().toString().slice(-4)).slice(0, 20);
}

function suggestUsernameFromNameIfEmpty() {
    const usernameInput = document.getElementById('signupUsername');
    if (!usernameInput || usernameInput.value.trim()) return; // ইউজার নিজে কিছু লিখলে ওভাররাইট করবে না
    const nameInput = document.getElementById('signupName');
    const emailInput = document.getElementById('signupEmail');
    // Full Name আর Email দুটোই খালি থাকলে auto-suggest করার কিছু নেই, চুপচাপ ফিরে যাও
    if (!(nameInput?.value || '').trim() && !(emailInput?.value || '').trim()) return;
    regenerateSignupUsername(null);
}

async function regenerateSignupUsername(btn) {
    const nameInput = document.getElementById('signupName');
    const emailInput = document.getElementById('signupEmail');
    const usernameInput = document.getElementById('signupUsername');
    const msgEl = document.getElementById('signupUsernameMsg');
    if (!usernameInput) return;
    // Full Name আর Email দুটোই খালি থাকলে suggest করার মতো কিছু নেই - "user123" এর মতো
    // ভিত্তিহীন random নাম না বসিয়ে ইউজারকে জানিয়ে দাও
    if (!(nameInput?.value || '').trim() && !(emailInput?.value || '').trim()) {
        if (msgEl) { msgEl.textContent = 'Please enter your Full Name or Email first to suggest a username.'; msgEl.className = 'auth-field-msg'; }
        return;
    }
    if (btn) btn.classList.add('spinning');
    const suggestion = await generateAvailableUsername(nameInput?.value || '', null, emailInput?.value || '');
    if (suggestion) {
        usernameInput.value = suggestion;
        checkUsernameLive(usernameInput, 'signupUsernameMsg');
    }
    if (btn) setTimeout(() => btn.classList.remove('spinning'), 300);
}

async function regenerateDashboardUsername(btn) {
    const nameInput = document.getElementById('userDashFullNameInput');
    const emailInput = document.getElementById('userDashEmail');
    const usernameInput = document.getElementById('userDashUsernameInput');
    const msgEl = document.getElementById('userDashUsernameMsg');
    if (!usernameInput) return;
    if (!(nameInput?.value || '').trim() && !(emailInput?.value || '').trim()) {
        if (msgEl) { msgEl.textContent = 'Please enter your Full Name or Email first to suggest a username.'; msgEl.className = 'auth-field-msg'; }
        return;
    }
    if (btn) btn.classList.add('spinning');
    const suggestion = await generateAvailableUsername(nameInput?.value || '', currentAuthSession?.user?.id, emailInput?.value || '');
    if (suggestion) {
        usernameInput.value = suggestion;
        checkUsernameLive(usernameInput, 'userDashUsernameMsg', true);
    }
    if (btn) setTimeout(() => btn.classList.remove('spinning'), 300);
}

// ---------- Password strength meter (Register form, img3-style) ----------
function computePasswordStrength(pw) {
    if (!pw) return 0;
    let score = 0;
    if (pw.length >= 6) score++;
    if (pw.length >= 10) score++;
    if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) score++;
    if (/[0-9]/.test(pw) && /[^A-Za-z0-9]/.test(pw)) score++;
    return Math.min(score, 4);
}
const PW_STRENGTH_LABELS = ['Enter a password to check strength', 'Weak', 'Fair', 'Good', 'Strong'];
const PW_STRENGTH_CLASSES = ['', 'on-weak', 'on-fair', 'on-good', 'on-strong'];
function updateAuthPasswordStrength(pw) {
    const track = document.getElementById('authPwStrengthTrack');
    const label = document.getElementById('authPwStrengthLabel');
    if (!track || !label) return;
    const score = computePasswordStrength(pw);
    const segs = track.querySelectorAll('.auth-pw-strength-seg');
    segs.forEach((seg, i) => {
        seg.className = 'auth-pw-strength-seg' + (i < score ? ' ' + PW_STRENGTH_CLASSES[score] : '');
    });
    label.textContent = pw ? PW_STRENGTH_LABELS[score] : PW_STRENGTH_LABELS[0];
}

async function handleSignIn() {
    const identifier = (document.getElementById('signinEmail')?.value || '').trim();
    const password = document.getElementById('signinPassword')?.value || '';
    const msgEl = document.getElementById('authSigninMsg');
    const btn = document.getElementById('signinSubmitBtn');
    if (msgEl) { msgEl.textContent = ''; msgEl.className = 'admin-form-msg'; }

    if (!identifier || !password) {
        if (msgEl) { msgEl.textContent = 'Please enter both Username/Email and Password.'; msgEl.className = 'admin-form-msg error'; }
        return;
    }

    if (btn) { btn.disabled = true; btn.textContent = 'Signing in...'; }
    try {
        const email = await resolveLoginEmail(identifier);
        if (!email) {
            if (msgEl) { msgEl.textContent = 'Incorrect Username or Password'; msgEl.className = 'admin-form-msg error'; }
            return;
        }
        const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
        if (error) {
            // Supabase নিরাপত্তার কারণে email/password এর মধ্যে কোনটা ভুল বলে না —
            // তাই "Invalid login credentials" কে সহজ বাংলায় দেখানো হচ্ছে
            const isBadCredentials = /invalid login credentials/i.test(error.message || '');
            if (msgEl) {
                msgEl.textContent = isBadCredentials ? 'Incorrect Username or Password' : error.message;
                msgEl.className = 'admin-form-msg error';
            }
            return;
        }
        document.getElementById('signinEmail').value = '';
        document.getElementById('signinPassword').value = '';
        closeAuthModal(); // মোডাল বন্ধ হলে নিচের Home পেজ দেখা যাবে - Dashboard আর auto-open হবে না
    } catch (e) {
        if (msgEl) { msgEl.textContent = 'Something went wrong, please try again.'; msgEl.className = 'admin-form-msg error'; }
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Login'; }
    }
}

// Google দিয়ে Sign In/Sign Up - দুটো ফর্মের বাটনই এই একই ফাংশন কল করে।
// Supabase নিজে থেকেই ঠিক করে: একই Google account দিয়ে আগে sign up করা থাকলে সরাসরি sign in হয়ে যাবে,
// আগে না থাকলে নতুন account তৈরি করে সাথে সাথেই sign in করে দেবে।
async function handleGoogleAuth() {
    const activeTab = document.getElementById('authTabSignup') && document.getElementById('authTabSignup').style.display !== 'none' ? 'signup' : 'signin';
    const msgEl = document.getElementById(activeTab === 'signup' ? 'authSignupMsg' : 'authSigninMsg');
    const btn = document.getElementById(activeTab === 'signup' ? 'signupGoogleBtn' : 'signinGoogleBtn');
    if (msgEl) { msgEl.textContent = ''; msgEl.className = 'admin-form-msg'; }
    if (btn) btn.disabled = true;
    try {
        const { error } = await supabaseClient.auth.signInWithOAuth({
            provider: 'google',
            options: { redirectTo: window.location.origin + window.location.pathname }
        });
        if (error) {
            if (msgEl) { msgEl.textContent = error.message || 'Google sign-in failed. Please try again.'; msgEl.className = 'admin-form-msg error'; }
            if (btn) btn.disabled = false;
        }
        // ভুল না হলে ব্রাউজার Google-এর পেজে redirect হয়ে যাবে, তাই এখানে আর কিছু করার দরকার নেই।
    } catch (e) {
        if (msgEl) { msgEl.textContent = 'Something went wrong, please try again.'; msgEl.className = 'admin-form-msg error'; }
        if (btn) btn.disabled = false;
    }
}

async function handleSignUp() {
    const fullName = (document.getElementById('signupName')?.value || '').trim();
    const username = (document.getElementById('signupUsername')?.value || '').trim().toLowerCase().replace(/\s+/g, '');
    const email = (document.getElementById('signupEmail')?.value || '').trim();
    const password = document.getElementById('signupPassword')?.value || '';
    const confirmPassword = document.getElementById('signupPasswordConfirm')?.value || '';
    const captchaInput = (document.getElementById('signupCaptchaInput')?.value || '').trim();
    const msgEl = document.getElementById('authSignupMsg');
    const btn = document.getElementById('signupSubmitBtn');
    if (msgEl) { msgEl.textContent = ''; msgEl.className = 'admin-form-msg'; }

    if (!fullName || !username || !email || !password) {
        if (msgEl) { msgEl.textContent = 'Please fill in Full Name, Username, Email and Password.'; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    if (fullName.length < 2 || fullName.length > 60 || !/^[a-zA-Z\u0980-\u09FF .'-]+$/.test(fullName)) {
        if (msgEl) { msgEl.textContent = 'Please enter a valid Full Name.'; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    // Username এ শুধু lowercase অক্ষর, সংখ্যা আর আন্ডারস্কোর থাকতে পারবে — স্পেস বা বড় হাতের অক্ষর নয়
    if (!/^[a-z0-9_]{3,20}$/.test(username)) {
        if (msgEl) { msgEl.textContent = 'Username must be 3-20 characters: lowercase letters, numbers, and _ only (no spaces or capital letters).'; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    // Email শুধুমাত্র পরিচিত provider (gmail, yahoo, outlook ইত্যাদি) থেকেই নেওয়া হবে —
    // ভুয়া/এলোমেলো domain দিয়ে account খোলা আটকানোর জন্য
    const ALLOWED_EMAIL_DOMAINS = [
        'gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'live.com',
        'icloud.com', 'protonmail.com', 'proton.me', 'aol.com', 'msn.com', 'yandex.com'
    ];
    const emailDomain = email.toLowerCase().split('@')[1] || '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !ALLOWED_EMAIL_DOMAINS.includes(emailDomain)) {
        if (msgEl) { msgEl.textContent = 'Please use a valid email from Gmail, Yahoo, Outlook, or another major provider.'; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    if (!isStrongPassword(password)) {
        if (msgEl) { msgEl.textContent = STRONG_PASSWORD_MSG; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    if (password !== confirmPassword) {
        if (msgEl) { msgEl.textContent = 'Passwords do not match.'; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    // Captcha check - উপরে দেখানো সংখ্যার সাথে হুবহু মিলতে হবে
    if (!captchaInput || captchaInput !== currentAuthCaptcha) {
        if (msgEl) { msgEl.textContent = 'Please enter the code shown above correctly.'; msgEl.className = 'admin-form-msg error'; }
        generateAuthCaptcha(); // ভুল হলে নতুন code দেখাও
        return;
    }

    if (btn) { btn.disabled = true; btn.textContent = 'Creating account...'; }
    try {
        // একই username আগে থেকে কেউ নিয়ে থাকলে আটকে দাও (case-insensitive)
        const { data: existingUser, error: checkErr } = await supabaseClient
            .from('profiles')
            .select('id')
            .ilike('username', username)
            .maybeSingle();
        if (checkErr) console.error('Username check error:', checkErr);
        if (existingUser) {
            if (msgEl) { msgEl.textContent = 'This Username is already taken, please choose another.'; msgEl.className = 'admin-form-msg error'; }
            generateAuthCaptcha();
            return;
        }

        const { data, error } = await supabaseClient.auth.signUp({
            email,
            password,
            options: { data: { username, full_name: fullName } }
        });
        if (error) {
            const isUsernameConflict = /username_taken|Database error/i.test(error.message || '');
            if (msgEl) {
                msgEl.textContent = isUsernameConflict
                    ? 'This Username is already taken, please choose another.'
                    : error.message;
                msgEl.className = 'admin-form-msg error';
            }
            generateAuthCaptcha();
            return;
        }

        document.getElementById('signupName').value = '';
        document.getElementById('signupUsername').value = '';
        document.getElementById('signupEmail').value = '';
        document.getElementById('signupPassword').value = '';
        document.getElementById('signupPasswordConfirm').value = '';
        generateAuthCaptcha();

        if (data.session) {
            // Supabase project-এ "Confirm email" বন্ধ থাকলে সাইনআপের সাথে সাথেই লগইন হয়ে যায়।
            // Dashboard auto-open না করে Home পেজেই থাকতে দেওয়া হচ্ছে (মোডাল বন্ধ করলেই হয়)।
            closeAuthModal();
        } else {
            if (msgEl) {
                msgEl.textContent = 'Account created ✅ — please Sign In now.';
                msgEl.className = 'admin-form-msg success';
            }
            switchAuthTab('signin');
        }
    } catch (e) {
        if (msgEl) { msgEl.textContent = 'Something went wrong, please try again.'; msgEl.className = 'admin-form-msg error'; }
        generateAuthCaptcha();
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Sign Up'; }
    }
}

async function signOutUser() {
    try {
        await supabaseClient.auth.signOut();
    } catch (e) {
        console.error('Sign out error:', e);
    }
    // onAuthStateChange updateAuthUI(null) কল করবে, যেটা dashboard/admin panel বন্ধ করে দেবে
}

// Header-এর "Dashboard" বাটন — role অনুযায়ী Admin Panel বা সাধারণ User Dashboard খোলে
function openDashboard() {
    if (!currentAuthSession || !currentAuthSession.user) {
        openAuthModal('signin');
        return;
    }
    if (isCurrentUserAdmin(currentAuthSession)) {
        openAdminPanel();
    } else {
        openUserDashboard();
    }
}

function openUserDashboard() {
    const overlay = document.getElementById('userDashboardOverlay');
    if (!overlay || !currentAuthSession?.user) return;

    const usernameInput = document.getElementById('userDashUsernameInput');
    const emailEl = document.getElementById('userDashEmail');
    const joinedEl = document.getElementById('userDashJoined');
    const avatarEl = document.getElementById('userDashAvatarPreview');
    const fullNameInput = document.getElementById('userDashFullNameInput');
    if (usernameInput) usernameInput.value = getDisplayUsername(currentAuthSession);
    if (emailEl) emailEl.value = currentAuthSession.user.email;
    if (fullNameInput) fullNameInput.value = currentAuthSession.user.user_metadata?.full_name || '';
    const usernameMsgEl = document.getElementById('userDashUsernameMsg');
    if (usernameMsgEl) { usernameMsgEl.textContent = ''; usernameMsgEl.className = 'auth-field-msg'; }
    if (joinedEl) {
        const created = currentAuthSession.user.created_at ? new Date(currentAuthSession.user.created_at) : null;
        joinedEl.textContent = created ? created.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
    }
    if (avatarEl) avatarEl.src = DEFAULT_AVATAR_PLACEHOLDER;
    overlay.style.display = 'flex';
    document.body.classList.add('modal-open');
    setDashboardUrlParam(); // page refresh দিলেও এই ড্যাশবোর্ডেই থাকবে, home এ চলে যাবে না

    switchUserTab('profile');
    loadUserProfileExtras(); // avatar_url নিয়ে আসে (profiles টেবিল থেকে)
    ['userProfileMsg', 'userAvatarMsg', 'userPasswordMsg'].forEach(id => {
        const el = document.getElementById(id);
        if (el) { el.textContent = ''; el.className = 'admin-form-msg'; }
    });
    const oldPassEl = document.getElementById('userOldPasswordInput');
    const newPassEl = document.getElementById('userNewPasswordInput');
    const confirmPassEl = document.getElementById('userConfirmPasswordInput');
    if (oldPassEl) oldPassEl.value = '';
    if (newPassEl) newPassEl.value = '';
    if (confirmPassEl) confirmPassEl.value = '';
}
function closeUserDashboard() {
    const overlay = document.getElementById('userDashboardOverlay');
    if (overlay) overlay.style.display = 'none';
    document.body.classList.remove('modal-open');
    clearDashboardUrlParam();
}

// ---------- User Dashboard: tab switching (Profile / Favorites / My Requests / Security) ----------

const USER_TAB_TITLES = { profile: 'Profile', favorites: 'Favorites', requests: 'My Requests', downloads: 'Download History' };

function switchUserTab(tab) {
    const tabs = ['profile', 'favorites', 'requests', 'downloads'];
    const validTab = tabs.includes(tab) ? tab : 'profile';

    tabs.forEach(function (t) {
        const content = document.getElementById('userTab' + t.charAt(0).toUpperCase() + t.slice(1));
        const navBtn = document.getElementById('userNavBtn' + t.charAt(0).toUpperCase() + t.slice(1));
        if (content) content.style.display = (t === validTab) ? 'block' : 'none';
        if (navBtn) navBtn.classList.toggle('active', t === validTab);
    });

    const titleEl = document.getElementById('userDashTopbarTitle');
    if (titleEl) titleEl.textContent = USER_TAB_TITLES[validTab] || 'Profile';

    if (validTab === 'favorites') {
        fetchUserFavorites().then(() => {
            const searchInput = document.getElementById('userFavoriteSearchInput');
            renderUserFavoritesList(searchInput ? searchInput.value.trim() : '');
        });
    } else if (validTab === 'requests') {
        fetchUserRequests().then(() => {
            const searchInput = document.getElementById('userRequestSearchInput');
            renderUserRequestsList(searchInput ? searchInput.value.trim() : '');
        });
    } else if (validTab === 'downloads') {
        fetchUserDownloadHistory().then(() => {
            const searchInput = document.getElementById('userDownloadSearchInput');
            renderUserDownloadsList(searchInput ? searchInput.value.trim() : '');
        });
    }
}

// ---------- Profile tab: load avatar_url + keep username input in sync with profiles table ----------

async function loadUserProfileExtras() {
    if (!currentAuthSession?.user) return;
    try {
        const { data, error } = await supabaseClient
            .from('profiles')
            .select('username, avatar_url, full_name')
            .eq('id', currentAuthSession.user.id)
            .maybeSingle();

        if (error) { console.error('Error loading profile:', error.message); return; }

        const avatarEl = document.getElementById('userDashAvatarPreview');
        if (avatarEl) avatarEl.src = (data && data.avatar_url) ? data.avatar_url : DEFAULT_AVATAR_PLACEHOLDER;

        const usernameInput = document.getElementById('userDashUsernameInput');
        if (usernameInput && data && data.username) usernameInput.value = data.username;

        const fullNameInput = document.getElementById('userDashFullNameInput');
        if (fullNameInput && data && data.full_name) fullNameInput.value = data.full_name;

        myCommentIdentityCache = null; // ফ্রেশ ডেটা এলো, comment composer এর cache invalidate করে দাও
    } catch (e) {
        console.error('Unexpected error loading profile:', e);
    }
}

// ---------- Profile edit/update (full name + username + profiles table sync) ----------

async function handleUpdateProfile() {
    const msgEl = document.getElementById('userProfileMsg');
    const usernameInput = document.getElementById('userDashUsernameInput');
    const fullNameInput = document.getElementById('userDashFullNameInput');
    const newUsername = (usernameInput?.value || '').trim().toLowerCase().replace(/\s+/g, '');
    const newFullName = (fullNameInput?.value || '').trim();
    if (usernameInput) usernameInput.value = newUsername;

    if (!currentAuthSession?.user) return;
    if (!newFullName || newFullName.length < 2 || newFullName.length > 60 || !/^[a-zA-Z\u0980-\u09FF .'-]+$/.test(newFullName)) {
        if (msgEl) { msgEl.textContent = 'Please enter a valid Full Name.'; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    if (!newUsername) {
        if (msgEl) { msgEl.textContent = 'Username cannot be empty.'; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    // Username এ শুধু lowercase অক্ষর, সংখ্যা আর আন্ডারস্কোর থাকতে পারবে — স্পেস বা বড় হাতের অক্ষর নয়
    if (!/^[a-z0-9_]{3,20}$/.test(newUsername)) {
        if (msgEl) { msgEl.textContent = 'Username must be 3-20 characters: lowercase letters, numbers, and _ only (no spaces or capital letters).'; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    if (msgEl) { msgEl.textContent = 'Saving...'; msgEl.className = 'admin-form-msg'; }

    try {
        // একই username (case-insensitive) অন্য কেউ আগে থেকে নিয়ে রেখেছে কিনা চেক করে নাও
        const { data: existing, error: checkError } = await supabaseClient
            .from('profiles')
            .select('id')
            .ilike('username', newUsername)
            .neq('id', currentAuthSession.user.id)
            .maybeSingle();

        if (checkError) throw checkError;
        if (existing) {
            if (msgEl) { msgEl.textContent = 'This username is already taken.'; msgEl.className = 'admin-form-msg error'; }
            return;
        }

        const { error: profileError } = await supabaseClient
            .from('profiles')
            .update({ username: newUsername, full_name: newFullName })
            .eq('id', currentAuthSession.user.id);
        if (profileError) throw profileError;

        const { data: updatedUser, error: authError } = await supabaseClient.auth.updateUser({ data: { username: newUsername, full_name: newFullName } });
        if (authError) throw authError;

        if (updatedUser?.user) {
            currentAuthSession = { ...currentAuthSession, user: updatedUser.user };
            updateAuthUI(currentAuthSession);
        }

        const usernameMsgEl = document.getElementById('userDashUsernameMsg');
        if (usernameMsgEl) { usernameMsgEl.textContent = ''; usernameMsgEl.className = 'auth-field-msg'; }

        if (msgEl) { msgEl.textContent = 'Profile updated successfully ✅'; msgEl.className = 'admin-form-msg success'; }
    } catch (err) {
        console.error('Update profile error:', err);
        if (msgEl) { msgEl.textContent = '❌ Could not update profile: ' + (err?.message || 'Unknown error'); msgEl.className = 'admin-form-msg error'; }
    }
}

// ---------- Profile picture upload (Supabase Storage: "avatars" bucket) ----------

document.addEventListener('DOMContentLoaded', function () {
    const avatarInput = document.getElementById('userAvatarFileInput');
    if (avatarInput) {
        avatarInput.addEventListener('change', function () {
            const file = this.files && this.files[0];
            this.value = ''; // একই ফাইল আবার সিলেক্ট করলেও change event যেন আবার ফায়ার হয়
            if (file) openAvatarCropper(file);
        });
    }
});

async function uploadAvatarFile(file) {
    const ext = (file.name.split('.').pop() || 'jpg').toLowerCase();
    const fileName = `avatar_${currentAuthSession.user.id}_${Date.now()}.${ext}`;

    const { error } = await supabaseClient.storage.from(AVATAR_BUCKET).upload(fileName, file, {
        cacheControl: '3600',
        upsert: false,
        contentType: file.type || undefined
    });

    if (error) {
        const msg = (error.message || '').toLowerCase();
        if (msg.includes('bucket not found')) {
            throw new Error(`Storage bucket "${AVATAR_BUCKET}" does not exist in Supabase. See user-dashboard-schema.sql for setup steps.`);
        }
        if (msg.includes('row-level security') || msg.includes('policy') || msg.includes('permission') || msg.includes('unauthorized')) {
            throw new Error(`Upload blocked by Supabase Storage policy. See user-dashboard-schema.sql for the required policies.`);
        }
        throw error;
    }

    const { data } = supabaseClient.storage.from(AVATAR_BUCKET).getPublicUrl(fileName);
    if (!data || !data.publicUrl) {
        throw new Error('Upload succeeded but no public URL was returned. Check that the "avatars" bucket is set to Public.');
    }
    return data.publicUrl;
}

async function handleAvatarChange(file) {
    const msgEl = document.getElementById('userAvatarMsg');
    const avatarEl = document.getElementById('userDashAvatarPreview');
    if (!currentAuthSession?.user) return;

    if (!file.type || !file.type.startsWith('image/')) {
        if (msgEl) { msgEl.textContent = 'Please choose an image file.'; msgEl.className = 'admin-form-msg error'; }
        return;
    }

    if (msgEl) { msgEl.textContent = 'Uploading...'; msgEl.className = 'admin-form-msg'; }

    try {
        const publicUrl = await uploadAvatarFile(file);

        const { error } = await supabaseClient
            .from('profiles')
            .update({ avatar_url: publicUrl })
            .eq('id', currentAuthSession.user.id);
        if (error) throw error;

        if (avatarEl) avatarEl.src = publicUrl;
        myCommentIdentityCache = null; // নতুন ছবি সেভ হলো, comment identity cache বাতিল করো — যাতে পরের কমেন্টেই নতুন ছবি ব্যবহার হয়, লগআউট করা না লাগে
        if (commentsCurrentMovieId !== null && commentsCurrentMovieId !== undefined) renderCommentComposer(); // comment box খোলা থাকলে সাথে সাথেই নতুন ছবি বসিয়ে দাও
        if (msgEl) { msgEl.textContent = 'Profile picture updated ✅'; msgEl.className = 'admin-form-msg success'; }
    } catch (err) {
        console.error('Avatar upload error:', err);
        if (msgEl) { msgEl.textContent = '❌ ' + (err?.message || 'Could not upload profile picture'); msgEl.className = 'admin-form-msg error'; }
    }
}

// ---------- Facebook-style avatar cropper (zoom + drag, circular crop) ----------
// ফাইল সিলেক্ট করার সাথে সাথে সরাসরি আপলোড না করে আগে এই মোডালে zoom in/out আর drag করে
// পজিশন ঠিক করে নেওয়া যায়, তারপর Save চাপলে গোল আকারে crop হয়ে আপলোড হয়।
const avatarCrop = {
    naturalW: 0, naturalH: 0, coverScale: 1, stageSize: 0,
    panX: 0, panY: 0, zoom: 1,
    dragging: false, startClientX: 0, startClientY: 0, startPanX: 0, startPanY: 0
};

function openAvatarCropper(file) {
    if (!file.type || !file.type.startsWith('image/')) {
        const msgEl = document.getElementById('userAvatarMsg');
        if (msgEl) { msgEl.textContent = 'Please choose an image file.'; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    const reader = new FileReader();
    reader.onload = function (e) {
        const img = document.getElementById('avatarCropImg');
        const overlay = document.getElementById('avatarCropOverlay');
        const zoomSlider = document.getElementById('avatarCropZoomSlider');
        if (!img || !overlay) return;
        img.onload = function () {
            const stage = document.getElementById('avatarCropStage');
            avatarCrop.naturalW = img.naturalWidth;
            avatarCrop.naturalH = img.naturalHeight;
            avatarCrop.stageSize = stage.clientWidth || 300;
            avatarCrop.coverScale = Math.max(avatarCrop.stageSize / avatarCrop.naturalW, avatarCrop.stageSize / avatarCrop.naturalH);
            avatarCrop.zoom = 1;
            avatarCrop.panX = (avatarCrop.stageSize - avatarCrop.naturalW * avatarCrop.coverScale) / 2;
            avatarCrop.panY = (avatarCrop.stageSize - avatarCrop.naturalH * avatarCrop.coverScale) / 2;
            if (zoomSlider) zoomSlider.value = 100;
            applyAvatarCropTransform();
        };
        img.src = e.target.result;
        avatarCrop._pendingFile = file;
        overlay.style.display = 'flex';
        document.body.classList.add('modal-open');
    };
    reader.readAsDataURL(file);
}

function closeAvatarCropper() {
    const overlay = document.getElementById('avatarCropOverlay');
    if (overlay) overlay.style.display = 'none';
    document.body.classList.remove('modal-open');
    avatarCrop._pendingFile = null;
}

function clampAvatarPan() {
    const w = avatarCrop.naturalW * avatarCrop.coverScale * avatarCrop.zoom;
    const h = avatarCrop.naturalH * avatarCrop.coverScale * avatarCrop.zoom;
    const minX = avatarCrop.stageSize - w, minY = avatarCrop.stageSize - h;
    avatarCrop.panX = Math.min(0, Math.max(minX, avatarCrop.panX));
    avatarCrop.panY = Math.min(0, Math.max(minY, avatarCrop.panY));
}

function applyAvatarCropTransform() {
    clampAvatarPan();
    const img = document.getElementById('avatarCropImg');
    if (!img) return;
    const w = avatarCrop.naturalW * avatarCrop.coverScale * avatarCrop.zoom;
    const h = avatarCrop.naturalH * avatarCrop.coverScale * avatarCrop.zoom;
    img.style.width = w + 'px';
    img.style.height = h + 'px';
    img.style.transform = `translate(${avatarCrop.panX}px, ${avatarCrop.panY}px)`;
}

// slider 100-300 => zoom 1x - 3x; zoom বদলালে center point ঠিক রাখতে pan সমানুপাতিক হারে adjust করা হয়
function setAvatarZoom(newZoom) {
    newZoom = Math.min(3, Math.max(1, newZoom));
    const oldZoom = avatarCrop.zoom;
    const cx = avatarCrop.stageSize / 2, cy = avatarCrop.stageSize / 2;
    avatarCrop.panX = cx - ((cx - avatarCrop.panX) / oldZoom) * newZoom;
    avatarCrop.panY = cy - ((cy - avatarCrop.panY) / oldZoom) * newZoom;
    avatarCrop.zoom = newZoom;
    const zoomSlider = document.getElementById('avatarCropZoomSlider');
    if (zoomSlider) zoomSlider.value = Math.round(newZoom * 100);
    applyAvatarCropTransform();
}

// − / + বাটনে ক্লিক করলে ধাপে ধাপে zoom in/out করে (slider drag না করেও)
function stepAvatarZoom(deltaPercent) {
    setAvatarZoom(avatarCrop.zoom + deltaPercent / 100);
}

document.addEventListener('DOMContentLoaded', function () {
    const zoomSlider = document.getElementById('avatarCropZoomSlider');
    const stage = document.getElementById('avatarCropStage');
    if (zoomSlider) {
        zoomSlider.addEventListener('input', function () {
            setAvatarZoom(Number(this.value) / 100);
        });
    }
    if (stage) {
        const startDrag = (clientX, clientY) => {
            avatarCrop.dragging = true;
            avatarCrop.startClientX = clientX;
            avatarCrop.startClientY = clientY;
            avatarCrop.startPanX = avatarCrop.panX;
            avatarCrop.startPanY = avatarCrop.panY;
            stage.classList.add('dragging');
        };
        const moveDrag = (clientX, clientY) => {
            if (!avatarCrop.dragging) return;
            avatarCrop.panX = avatarCrop.startPanX + (clientX - avatarCrop.startClientX);
            avatarCrop.panY = avatarCrop.startPanY + (clientY - avatarCrop.startClientY);
            applyAvatarCropTransform();
        };
        const endDrag = () => { avatarCrop.dragging = false; stage.classList.remove('dragging'); };

        stage.addEventListener('mousedown', e => { startDrag(e.clientX, e.clientY); e.preventDefault(); });
        window.addEventListener('mousemove', e => moveDrag(e.clientX, e.clientY));
        window.addEventListener('mouseup', endDrag);

        stage.addEventListener('touchstart', e => { const t = e.touches[0]; startDrag(t.clientX, t.clientY); }, { passive: true });
        stage.addEventListener('touchmove', e => { const t = e.touches[0]; moveDrag(t.clientX, t.clientY); }, { passive: true });
        stage.addEventListener('touchend', endDrag);
    }
});

async function saveAvatarCrop() {
    const file = avatarCrop._pendingFile;
    if (!file) return;
    const saveBtn = document.getElementById('avatarCropSaveBtn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving...'; }
    try {
        const img = document.getElementById('avatarCropImg');
        const OUT = 400; // আউটপুট গোল ছবির সাইজ (px)
        const canvas = document.createElement('canvas');
        canvas.width = OUT; canvas.height = OUT;
        const ctx = canvas.getContext('2d');
        ctx.beginPath();
        ctx.arc(OUT / 2, OUT / 2, OUT / 2, 0, Math.PI * 2);
        ctx.closePath();
        ctx.clip(); // গোল আকারে ক্লিপ করে রাখা, বাইরের অংশ transparent থাকবে

        const displayScale = avatarCrop.coverScale * avatarCrop.zoom;
        const sourceX = -avatarCrop.panX / displayScale;
        const sourceY = -avatarCrop.panY / displayScale;
        const sourceSize = avatarCrop.stageSize / displayScale;
        ctx.drawImage(img, sourceX, sourceY, sourceSize, sourceSize, 0, 0, OUT, OUT);

        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png', 0.92));
        if (!blob) throw new Error('Could not process the image, please try another photo.');
        const croppedFile = new File([blob], 'avatar.png', { type: 'image/png' });

        closeAvatarCropper();
        await handleAvatarChange(croppedFile);
    } catch (err) {
        console.error('Avatar crop error:', err);
        const msgEl = document.getElementById('userAvatarMsg');
        if (msgEl) { msgEl.textContent = '❌ ' + (err?.message || 'Could not process the image'); msgEl.className = 'admin-form-msg error'; }
        closeAvatarCropper();
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save'; }
    }
}

// ---------- Change Password ----------

async function handleChangePassword() {
    const msgEl = document.getElementById('userPasswordMsg');
    const oldPass = document.getElementById('userOldPasswordInput')?.value || '';
    const newPass = document.getElementById('userNewPasswordInput')?.value || '';
    const confirmPass = document.getElementById('userConfirmPasswordInput')?.value || '';

    if (!oldPass) {
        if (msgEl) { msgEl.textContent = 'Please enter your old password.'; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    if (!isStrongPassword(newPass)) {
        if (msgEl) { msgEl.textContent = STRONG_PASSWORD_MSG; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    if (newPass !== confirmPass) {
        if (msgEl) { msgEl.textContent = 'New passwords do not match.'; msgEl.className = 'admin-form-msg error'; }
        return;
    }
    if (!currentAuthSession?.user?.email) return;

    if (msgEl) { msgEl.textContent = 'Verifying old password...'; msgEl.className = 'admin-form-msg'; }
    try {
        // আগে old password টা ঠিক কিনা যাচাই করে নাও — ভুল হলে password change হবে না
        const { error: verifyError } = await supabaseClient.auth.signInWithPassword({
            email: currentAuthSession.user.email,
            password: oldPass
        });
        if (verifyError) {
            if (msgEl) { msgEl.textContent = '❌ Old password is incorrect.'; msgEl.className = 'admin-form-msg error'; }
            return;
        }

        if (msgEl) { msgEl.textContent = 'Updating...'; msgEl.className = 'admin-form-msg'; }
        const { error } = await supabaseClient.auth.updateUser({ password: newPass });
        if (error) throw error;

        if (msgEl) { msgEl.textContent = 'Password updated successfully ✅'; msgEl.className = 'admin-form-msg success'; }
        document.getElementById('userOldPasswordInput').value = '';
        document.getElementById('userNewPasswordInput').value = '';
        document.getElementById('userConfirmPasswordInput').value = '';
    } catch (err) {
        console.error('Change password error:', err);
        if (msgEl) { msgEl.textContent = '❌ ' + (err?.message || 'Could not update password'); msgEl.className = 'admin-form-msg error'; }
    }
}

// ==================== FAVORITES / WATCHLIST ====================

let userFavoriteIds = new Set();   // দ্রুত heart আইকন দেখানোর জন্য শুধু movie_id গুলো ক্যাশ করা থাকে
let userFavoritesFull = [];        // Favorites ট্যাবে পুরো লিস্ট দেখানোর জন্য (title/poster/type সহ)
let lastUserFavoritesFetchError = null;

function isMovieFavorited(movieId) {
    return movieId !== undefined && movieId !== null && userFavoriteIds.has(String(movieId));
}

// সাইন-ইন করার সাথে সাথেই শুধু id গুলো লোড করে নেয় (movie grid/modal এ heart আইকন ঠিকমতো দেখানোর জন্য)
async function loadUserFavoriteIds() {
    if (!currentAuthSession?.user) { userFavoriteIds = new Set(); return; }
    try {
        const { data, error } = await supabaseClient
            .from('favorites')
            .select('movie_id')
            .eq('user_id', currentAuthSession.user.id);
        if (error) { console.error('Error loading favorite ids:', error.message); return; }
        userFavoriteIds = new Set((data || []).map(row => String(row.movie_id)));
    } catch (e) {
        console.error('Unexpected error loading favorite ids:', e);
    }
}

async function fetchUserFavorites() {
    if (!currentAuthSession?.user) { userFavoritesFull = []; return; }
    try {
        const { data, error } = await supabaseClient
            .from('favorites')
            .select('*')
            .eq('user_id', currentAuthSession.user.id)
            .order('created_at', { ascending: false });

        if (error) {
            console.error('Error fetching favorites:', error.message);
            lastUserFavoritesFetchError = error.message;
            userFavoritesFull = [];
            return;
        }
        lastUserFavoritesFetchError = null;
        userFavoritesFull = data || [];
    } catch (err) {
        console.error('Unexpected error loading favorites:', err);
        lastUserFavoritesFetchError = err?.message || 'Unknown error';
        userFavoritesFull = [];
    }
}

// হার্ট বাটনে ক্লিক করলে (movie card বা modal থেকে) favorite যোগ/মুছে ফেলে
async function toggleFavoriteMovie(movie, btnEl) {
    if (!currentAuthSession?.user) {
        openAuthModal('signin');
        return;
    }
    if (!movie || movie.id === undefined || movie.id === null) return;

    const movieIdStr = String(movie.id);
    const alreadyFav = isMovieFavorited(movieIdStr);

    try {
        if (alreadyFav) {
            const { error } = await supabaseClient
                .from('favorites')
                .delete()
                .eq('user_id', currentAuthSession.user.id)
                .eq('movie_id', movieIdStr);
            if (error) throw error;
            userFavoriteIds.delete(movieIdStr);
        } else {
            const { error } = await supabaseClient
                .from('favorites')
                .insert([{
                    user_id: currentAuthSession.user.id,
                    movie_id: movieIdStr,
                    movie_title: movie.title || null,
                    movie_poster: movie.poster || null,
                    movie_type: movie.tmdbType || 'movie',
                    movie_year: movie.year || null
                }]);
            if (error) throw error;
            userFavoriteIds.add(movieIdStr);
        }

        // যেকোনো heart বাটন (card বা modal) এই মুভির জন্য থাকলে সাথে সাথেই আপডেট করে দাও
        const nowFav = isMovieFavorited(movieIdStr);
        if (btnEl) {
            btnEl.classList.toggle('active', nowFav);
            if (btnEl.id === 'modalFavoriteBtn') {
                btnEl.textContent = nowFav ? '❤️ In Favorites' : '🤍 Add to Favorites';
                btnEl.title = '';
            } else {
                btnEl.textContent = nowFav ? '❤️' : '🤍';
                btnEl.title = nowFav ? 'Remove from Favorites' : 'Add to Favorites';
            }
        }
    } catch (err) {
        console.error('Toggle favorite error:', err);
        showNoticeModal('❌ Could not update favorites: ' + (err?.message || 'Unknown error'));
    }
}

function renderUserFavoritesList(filter) {
    const container = document.getElementById('userFavoritesList');
    if (!container) return;
    container.innerHTML = '';

    if (lastUserFavoritesFetchError) {
        container.innerHTML = `<div class="admin-db-empty" style="color:#f87171;">⚠️ Could not load favorites (${escapeHtml(lastUserFavoritesFetchError)}).</div>`;
        return;
    }

    const q = (filter || '').trim().toLowerCase();
    const source = (Array.isArray(userFavoritesFull) ? userFavoritesFull : []).filter(f =>
        !q || (f.movie_title || '').toLowerCase().includes(q)
    );

    if (source.length === 0) {
        container.innerHTML = `<div class="admin-db-empty">${q ? 'No matching favorites found.' : 'You have not added any favorites yet. Tap the 🤍 icon on any title to save it here.'}</div>`;
        return;
    }

    source.forEach(fav => {
        const card = document.createElement('div');
        card.className = 'admin-db-card';
        const typeLabel = fav.movie_type === 'tv' ? 'TV Series' : 'Movie';
        card.innerHTML = `
            <img class="admin-db-thumb" src="${fav.movie_poster || ADMIN_POSTER_PLACEHOLDER}" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${ADMIN_POSTER_PLACEHOLDER}';">
            <div class="admin-db-info admin-db-info-clickable">
                <div class="admin-db-title">${escapeHtml(fav.movie_title || 'Untitled')}${fav.movie_year ? ` (${escapeHtml(String(fav.movie_year))})` : ''}</div>
                <div class="admin-db-meta">${typeLabel}</div>
            </div>
            <div class="admin-db-actions">
                <button type="button" class="admin-db-delete-btn">🗑 Remove</button>
            </div>
        `;
        const liveMovie = Array.isArray(allMovies) ? allMovies.find(m => String(m.id) === String(fav.movie_id)) : null;

        // যখন favorite করার সময় poster সেভ হয়নি (movie.poster খালি ছিল, TMDB থেকে live আসতো),
        // তখন এখানে সেই একই মুভির জন্য TMDB থেকে আবার poster টা এনে thumbnail বসিয়ে দাও
        if (!fav.movie_poster && liveMovie) {
            const imgEl = card.querySelector('.admin-db-thumb');
            if (liveMovie.poster) {
                if (imgEl) imgEl.src = liveMovie.poster;
            } else {
                fetchTmdbPosterQuick(liveMovie).then(url => {
                    if (url && imgEl && imgEl.isConnected) imgEl.src = url;
                });
            }
        }

        card.querySelector('.admin-db-info').addEventListener('click', () => {
            if (liveMovie) {
                closeUserDashboard();
                openMovieModal(liveMovie);
            } else {
                showNoticeModal('This title is no longer available on the site.');
            }
        });
        card.querySelector('.admin-db-delete-btn').addEventListener('click', async () => {
            try {
                const { error } = await supabaseClient
                    .from('favorites')
                    .delete()
                    .eq('user_id', currentAuthSession.user.id)
                    .eq('movie_id', fav.movie_id);
                if (error) throw error;
                userFavoriteIds.delete(String(fav.movie_id));
                userFavoritesFull = userFavoritesFull.filter(f => f.id !== fav.id);
                const searchInput = document.getElementById('userFavoriteSearchInput');
                renderUserFavoritesList(searchInput ? searchInput.value.trim() : '');
            } catch (err) {
                console.error('Remove favorite error:', err);
                showNoticeModal('❌ Could not remove favorite: ' + (err?.message || 'Unknown error'));
            }
        });
        container.appendChild(card);
    });
}

// ==================== MY REQUESTS (একজন ইউজারের নিজের করা movie/series request গুলো) ====================

let userRequestsFull = [];
let lastUserRequestsFetchError = null;

async function fetchUserRequests() {
    if (!currentAuthSession?.user) { userRequestsFull = []; return; }
    try {
        const { data, error } = await supabaseClient
            .from('requests')
            .select('*')
            .eq('user_id', currentAuthSession.user.id)
            .order('created_at', { ascending: false });

        if (error) {
            console.error('Error fetching my requests:', error.message);
            lastUserRequestsFetchError = error.message;
            userRequestsFull = [];
            return;
        }
        lastUserRequestsFetchError = null;
        userRequestsFull = data || [];
    } catch (err) {
        console.error('Unexpected error loading my requests:', err);
        lastUserRequestsFetchError = err?.message || 'Unknown error';
        userRequestsFull = [];
    }
}

function renderUserRequestsList(filter) {
    const container = document.getElementById('userRequestsList');
    if (!container) return;
    container.innerHTML = '';

    if (lastUserRequestsFetchError) {
        container.innerHTML = `<div class="admin-db-empty" style="color:#f87171;">⚠️ Could not load your requests (${escapeHtml(lastUserRequestsFetchError)}).</div>`;
        return;
    }

    const q = (filter || '').trim().toLowerCase();
    const source = (Array.isArray(userRequestsFull) ? userRequestsFull : []).filter(r =>
        !q || (r.movie_title || '').toLowerCase().includes(q)
    );

    if (source.length === 0) {
        container.innerHTML = `<div class="admin-db-empty">${q ? 'No matching requests found.' : 'You have not requested any movie/series yet. Use the "Request Here" widget to submit one.'}</div>`;
        return;
    }

    source.forEach(reqItem => {
        const card = document.createElement('div');
        card.className = 'admin-db-card';
        const timeAgo = formatTimeAgo(reqItem.created_at) || '';
        const yearPart = reqItem.release_year ? ` (${escapeHtml(String(reqItem.release_year))})` : '';
        const alreadyOnSite = !!findMatchingMovieForRequest(reqItem.movie_title);
        const liveMovie = alreadyOnSite ? allMovies.find(m => {
            const normalize = (s) => String(s || '').toLowerCase().replace(/\(\d{4}(-\d{2,4})?\)/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
            return normalize(m.title) === normalize(reqItem.movie_title);
        }) : null;
        card.innerHTML = `
            <div class="admin-db-info${alreadyOnSite ? ' admin-db-info-clickable' : ''}">
                <div class="admin-db-title">${escapeHtml(reqItem.movie_title || 'Untitled')}${yearPart}</div>
                <div class="admin-alert-meta-row">${alreadyOnSite ? '<span class="admin-alert-source-tag auto">✅ Already on Site</span>' : '<span class="admin-alert-source-tag">⏳ Pending</span>'}<span class="admin-alert-time">${timeAgo}</span></div>
            </div>
            <div class="admin-db-actions">
                <button type="button" class="admin-db-delete-btn">🗑 Remove</button>
            </div>
        `;
        // অ্যাডমিন যদি এই রিকোয়েস্ট করা মুভি/সিরিজটা ইতিমধ্যে সাইটে আপলোড করে দিয়ে থাকে, তাহলে ক্লিক করলেই সরাসরি সেটা ওপেন হয়ে যাবে
        if (alreadyOnSite && liveMovie) {
            card.querySelector('.admin-db-info').addEventListener('click', () => {
                closeUserDashboard();
                openMovieModal(liveMovie);
            });
        }
        card.querySelector('.admin-db-delete-btn').addEventListener('click', () => deleteUserRequest(reqItem));
        container.appendChild(card);
    });
}

// নিজের করা request নিজেই dashboard থেকে remove করতে পারে
async function deleteUserRequest(reqItem) {
    if (!reqItem || !reqItem.id || !currentAuthSession?.user) return;
    try {
        const { error } = await supabaseClient
            .from('requests')
            .delete()
            .eq('id', reqItem.id)
            .eq('user_id', currentAuthSession.user.id);
        if (error) throw error;
        userRequestsFull = userRequestsFull.filter(r => r.id !== reqItem.id);
        const searchInput = document.getElementById('userRequestSearchInput');
        renderUserRequestsList(searchInput ? searchInput.value.trim() : '');
    } catch (err) {
        console.error('Delete my request error:', err);
        showNoticeModal('❌ Could not remove request: ' + (err?.message || 'Unknown error'));
    }
}

// ==================== DOWNLOAD HISTORY (লগইন করা ইউজার যা যা ডাউনলোড করেছে তার লিস্ট) ====================
// প্রতিবার "Download ..." বাটনে ক্লিক করলে download_history টেবিলে একটা রো সেভ হয় (শুধু লগইন করা থাকলে)।
// ইউজার নিজের Dashboard > Download History ট্যাব থেকে পুরো লিস্ট দেখতে এবং যেকোনো এন্ট্রি নিজে মুছে ফেলতে পারবে।

let userDownloadsFull = [];
let lastUserDownloadsFetchError = null;

function logDownloadHistory(movie, linkLabel) {
    if (!currentAuthSession?.user || !movie || movie.id === undefined || movie.id === null) return;
    supabaseClient.from('download_history').insert([{
        user_id: currentAuthSession.user.id,
        movie_id: String(movie.id),
        movie_title: movie.title || null,
        movie_poster: movie.poster || null,
        movie_type: movie.tmdbType || 'movie',
        movie_year: movie.year || null,
        link_label: linkLabel || null
    }]).then(({ error }) => {
        if (error) console.error('Download history save error:', error.message);
    });
}

async function fetchUserDownloadHistory() {
    if (!currentAuthSession?.user) { userDownloadsFull = []; return; }
    try {
        const { data, error } = await supabaseClient
            .from('download_history')
            .select('*')
            .eq('user_id', currentAuthSession.user.id)
            .order('created_at', { ascending: false });

        if (error) {
            console.error('Error fetching download history:', error.message);
            lastUserDownloadsFetchError = error.message;
            userDownloadsFull = [];
            return;
        }
        lastUserDownloadsFetchError = null;
        userDownloadsFull = data || [];
    } catch (err) {
        console.error('Unexpected error loading download history:', err);
        lastUserDownloadsFetchError = err?.message || 'Unknown error';
        userDownloadsFull = [];
    }
}

function renderUserDownloadsList(filter) {
    const container = document.getElementById('userDownloadsList');
    if (!container) return;
    container.innerHTML = '';

    if (lastUserDownloadsFetchError) {
        container.innerHTML = `<div class="admin-db-empty" style="color:#f87171;">⚠️ Could not load download history (${escapeHtml(lastUserDownloadsFetchError)}).</div>`;
        return;
    }

    const q = (filter || '').trim().toLowerCase();
    const source = (Array.isArray(userDownloadsFull) ? userDownloadsFull : []).filter(d =>
        !q || (d.movie_title || '').toLowerCase().includes(q)
    );

    if (source.length === 0) {
        container.innerHTML = `<div class="admin-db-empty">${q ? 'No matching downloads found.' : 'You have not downloaded anything yet. Titles you download will show up here.'}</div>`;
        return;
    }

    source.forEach(dl => {
        const card = document.createElement('div');
        card.className = 'admin-db-card';
        const typeLabel = dl.movie_type === 'tv' ? 'TV Series' : 'Movie';
        const timeAgo = formatTimeAgo(dl.created_at) || '';
        card.innerHTML = `
            <img class="admin-db-thumb" src="${dl.movie_poster || ADMIN_POSTER_PLACEHOLDER}" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${ADMIN_POSTER_PLACEHOLDER}';">
            <div class="admin-db-info admin-db-info-clickable">
                <div class="admin-db-title">${escapeHtml(dl.movie_title || 'Untitled')}${dl.movie_year ? ` (${escapeHtml(String(dl.movie_year))})` : ''}</div>
                <div class="admin-db-meta">${typeLabel}${dl.link_label ? ' · ' + escapeHtml(dl.link_label) : ''}</div>
                <div class="admin-alert-meta-row"><span class="admin-alert-time">${timeAgo}</span></div>
            </div>
            <div class="admin-db-actions">
                <button type="button" class="admin-db-delete-btn">🗑 Remove</button>
            </div>
        `;
        const liveMovie = Array.isArray(allMovies) ? allMovies.find(m => String(m.id) === String(dl.movie_id)) : null;

        if (!dl.movie_poster && liveMovie) {
            const imgEl = card.querySelector('.admin-db-thumb');
            if (liveMovie.poster) {
                if (imgEl) imgEl.src = liveMovie.poster;
            } else {
                fetchTmdbPosterQuick(liveMovie).then(url => {
                    if (url && imgEl && imgEl.isConnected) imgEl.src = url;
                });
            }
        }

        card.querySelector('.admin-db-info').addEventListener('click', () => {
            if (liveMovie) {
                closeUserDashboard();
                openMovieModal(liveMovie);
            } else {
                showNoticeModal('This title is no longer available on the site.');
            }
        });
        card.querySelector('.admin-db-delete-btn').addEventListener('click', () => deleteUserDownloadHistory(dl));
        container.appendChild(card);
    });
}

// নিজের download history থেকে যেকোনো এন্ট্রি নিজেই remove করতে পারবে
async function deleteUserDownloadHistory(dl) {
    if (!dl || !dl.id || !currentAuthSession?.user) return;
    try {
        const { error } = await supabaseClient
            .from('download_history')
            .delete()
            .eq('id', dl.id)
            .eq('user_id', currentAuthSession.user.id);
        if (error) throw error;
        userDownloadsFull = userDownloadsFull.filter(d => d.id !== dl.id);
        const searchInput = document.getElementById('userDownloadSearchInput');
        renderUserDownloadsList(searchInput ? searchInput.value.trim() : '');
    } catch (err) {
        console.error('Delete download history error:', err);
        showNoticeModal('❌ Could not remove from download history: ' + (err?.message || 'Unknown error'));
    }
}

// URL এ ?dashboard=1 বসিয়ে রাখে (auth param থাকলে সরিয়ে) — refresh করলেও dashboard/admin
// panel খোলা অবস্থাতেই থাকবে, home পেজে ফিরে যাবে না
function setDashboardUrlParam() {
    const params = new URLSearchParams(window.location.search);
    if (params.get('dashboard') === '1' && !params.has('auth')) return; // ইতিমধ্যেই ঠিক আছে
    params.set('dashboard', '1');
    params.delete('auth');
    const newUrl = window.location.pathname + '?' + params.toString();
    history.replaceState(null, '', newUrl);
}
function clearDashboardUrlParam() {
    const params = new URLSearchParams(window.location.search);
    if (!params.has('dashboard') && !params.has('tab')) return;
    params.delete('dashboard');
    params.delete('tab'); // panel বন্ধ হলে কোন ট্যাব খোলা ছিল সেই তথ্যও মুছে দাও
    const newSearch = params.toString();
    const newUrl = window.location.pathname + (newSearch ? '?' + newSearch : '');
    history.replaceState(null, '', newUrl);
}

// বর্তমানে কোন admin ট্যাব খোলা আছে সেটা URL এ সংরক্ষণ করে রাখে (?tab=alerts ইত্যাদি) —
// page refresh করলে dashboard tab এ ফিরে না গিয়ে ঠিক এই একই ট্যাবেই থাকবে
function setAdminTabUrlParam(tab) {
    const params = new URLSearchParams(window.location.search);
    if (params.get('dashboard') !== '1') return; // admin panel URL এ খোলা অবস্থায় চিহ্নিত না থাকলে কিছু করার দরকার নেই
    if (tab === 'dashboard') {
        if (!params.has('tab')) return;
        params.delete('tab');
    } else {
        if (params.get('tab') === tab) return;
        params.set('tab', tab);
    }
    const newUrl = window.location.pathname + '?' + params.toString();
    history.replaceState(null, '', newUrl);
}

// ==================== ADMIN PANEL (Hidden Content Manager) ====================

let adminPanelInitialized = false;
let adminSelectedCategories = new Set();
let currentAdminTab = 'dashboard'; // movies data লোড হওয়ার পর dashboard খোলা থাকলে stats রিফ্রেশ করতে ব্যবহার হয়

let adminExtraCategories = new Set();
// slug -> custom banner text (category page-e gele notice banner-e ei lekha dekhabe)
let categoryBannerLabels = {};
let adminTmdbType = 'movie';
let adminPosterMode = 'link';
let adminOriginalPosterUrl = null; // Edit-er shomoy khali field-e save korleo ei poster-i use hobe
let adminOriginalPosterIsAuto = false; // Edit-er shomoy poster ta ki TMDB theke auto (true) na manual (false)
let adminOriginalImdbId = null; // Edit load-er shomoy-kar IMDb ID - submit-e compare kore bujhte je ID change hoyeche kina
let adminOriginalTmdbId = null; // Edit load-er shomoy-kar TMDB ID - upore-r moto-i use hoy
let adminCategoriesLoaded = false;

async function loadAdminExtraCategories() {
    try {
        let { data, error } = await supabaseClient
            .from('categories')
            .select('slug, banner_label');

        if (error) {
            // purono DB-te "banner_label" column na thakle (migration run kora hoyni), shudhu slug diye fallback kori
            const fallback = await supabaseClient.from('categories').select('slug');
            data = fallback.data;
            error = fallback.error;
        }

        if (error) {
            console.error('Error loading categories from Supabase:', error.message, error);
            return;
        }

        console.log('Categories loaded from Supabase:', data);

        adminExtraCategories = new Set((data || []).map(row => row.slug).filter(Boolean));
        categoryBannerLabels = {};
        (data || []).forEach(row => {
            if (row && row.slug && row.banner_label) categoryBannerLabels[row.slug] = row.banner_label;
        });
        adminCategoriesLoaded = true;
        renderAdminCategoryBox();

        // Ei fetch shesh hote hote page-e already ekta category open thakte pare
        // (jemon direct link/bookmark diye #category niye ashle) — sekhetre
        // banner_label ashar por notice banner-er lekha refresh kore newa
        const activeCategory = document.body.getAttribute('data-category');
        if (activeCategory) {
            updateNoticeBannerText(activeCategory);
        }
    } catch (e) {
        console.error('Unexpected error loading categories:', e);
    }
}

async function saveNewCategoryToDb(slug) {
    try {
        const { error } = await supabaseClient
            .from('categories')
            .insert([{ slug: slug }]);

        if (error && error.code !== '23505') { // ignore duplicate-slug errors
            console.error('Error saving category to Supabase:', error.message);
        }
    } catch (e) {
        console.error('Unexpected error saving category:', e);
    }
}

// ---------- Open / Close / Tabs ----------

function openAdminPanel() {
    if (!isCurrentUserAdmin(currentAuthSession)) {
        // admin না হলে (বা login-ই না থাকলে) admin panel খুলবে না — sign-in প্রম্পট দেখাও
        openAuthModal('signin');
        return;
    }

    if (!adminPanelInitialized) {
        setupAdminPanel();
        adminPanelInitialized = true;
    }
    const overlay = document.getElementById('adminOverlay');
    if (!overlay) return;
    overlay.style.display = 'flex';
    document.body.classList.add('modal-open');
    setDashboardUrlParam(); // page refresh দিলেও admin panel খোলা অবস্থাতেই থাকবে, home এ চলে যাবে না

    // refresh করার আগে যে ট্যাবে ছিলে (URL এর ?tab=...), সেই একই ট্যাবেই ফিরিয়ে আনো —
    // নাহলে প্রতিবার Dashboard ট্যাবে চলে যেত
    const savedTabParams = new URLSearchParams(window.location.search);
    const savedTab = savedTabParams.get('tab') || 'dashboard';
    switchAdminTab(savedTab);
    resetAdminForm();
    renderAdminDatabaseList('');
    fetchLinkAlerts().then(updateAdminAlertsBadge); // sidebar badge count রিফ্রেশ
    fetchAdminRequests().then(updateAdminRequestsBadge);
    fetchAdminMessages().then(updateAdminMessagesBadge);

    if (!adminCategoriesLoaded) {
        loadAdminExtraCategories();
    }
}

function closeAdminPanel() {
    const overlay = document.getElementById('adminOverlay');
    if (overlay) overlay.style.display = 'none';
    document.body.classList.remove('modal-open');
    clearDashboardUrlParam();
}

const ADMIN_TAB_TITLES = {
    dashboard: 'Dashboard',
    sections: 'Page Sections',
    add: 'Add / Edit Content',
    manage: 'Database',
    trailer: 'Trailer / Teaser',
    watch: 'Watch Button',
    server: 'Server',
    original: 'Original Title',
    posterlabel: 'Poster Label',
    ongoing: 'Ongoing',
    banner: 'Hero Banner',
    navigation: 'Navigation Menu',
    comments: 'Comments',
    requests: 'Request Here',
    messages: 'Messages',
    alerts: 'Broken Link Reports',
    trash: 'Recycle Bin'
};

function switchAdminTab(tab) {
    const tabs = ['dashboard', 'add', 'manage', 'trailer', 'watch', 'server', 'original', 'posterlabel', 'ongoing', 'banner', 'sections', 'navigation', 'comments', 'requests', 'messages', 'alerts', 'trash'];
    const validTab = tabs.includes(tab) ? tab : 'dashboard';
    currentAdminTab = validTab;
    setAdminTabUrlParam(validTab); // URL এ ট্যাব সেভ করে রাখো, refresh করলেও এই ট্যাবেই থাকবে

    tabs.forEach(function (t) {
        const content = document.getElementById('adminTab' + t.charAt(0).toUpperCase() + t.slice(1));
        const navBtn = document.getElementById('adminNavBtn' + t.charAt(0).toUpperCase() + t.slice(1));
        if (content) content.style.display = (t === validTab) ? 'block' : 'none';
        if (navBtn) navBtn.classList.toggle('active', t === validTab);
    });

    const titleEl = document.getElementById('adminTopbarTitle');
    if (titleEl) titleEl.textContent = ADMIN_TAB_TITLES[validTab] || 'Dashboard';
    if (validTab === 'sections') renderAdminSectionsTab();

    if (validTab === 'dashboard') {
        loadAdminDashboardStats();
    } else if (validTab === 'manage') {
        const searchInput = document.getElementById('adminSearchInput');
        renderAdminDatabaseList(searchInput ? searchInput.value.trim() : '');
    } else if (validTab === 'trailer') {
        const searchInput = document.getElementById('adminTrailerSearchInput');
        renderAdminTrailerList(searchInput ? searchInput.value.trim() : '');
    } else if (validTab === 'watch') {
        const searchInput = document.getElementById('adminWatchSearchInput');
        renderAdminWatchList(searchInput ? searchInput.value.trim() : '');
    } else if (validTab === 'server') {
        const searchInput = document.getElementById('adminServerSearchInput');
        renderAdminServerList(searchInput ? searchInput.value.trim() : '');
    } else if (validTab === 'posterlabel') {
        const searchInput = document.getElementById('adminPosterLabelSearchInput');
        renderAdminPosterLabelList(searchInput ? searchInput.value.trim() : '');
    } else if (validTab === 'original') {
        const searchInput = document.getElementById('adminOriginalSearchInput');
        renderAdminOriginalList(searchInput ? searchInput.value.trim() : '');
    } else if (validTab === 'ongoing') {
        const searchInput = document.getElementById('adminOngoingSearchInput');
        renderAdminOngoingList(searchInput ? searchInput.value.trim() : '');
    } else if (validTab === 'banner') {
        const searchInput = document.getElementById('adminBannerSearchInput');
        renderAdminBannerList(searchInput ? searchInput.value.trim() : '');
    } else if (validTab === 'navigation') {
        renderAdminNavList();
        const catBannerSearchInput = document.getElementById('adminCategoryBannerSearchInput');
        renderAdminCategoryBannerList(catBannerSearchInput ? catBannerSearchInput.value.trim() : '');
    } else if (validTab === 'comments') {
        const searchInput = document.getElementById('adminCommentSearchInput');
        renderAdminCommentsList(searchInput ? searchInput.value.trim() : '');
    } else if (validTab === 'requests') {
        fetchAdminRequests().then(() => {
            const searchInput = document.getElementById('adminRequestSearchInput');
            renderAdminRequestsList(searchInput ? searchInput.value.trim() : '');
        });
    } else if (validTab === 'messages') {
        fetchAdminMessages().then(renderAdminMessagesList);
    } else if (validTab === 'alerts') {
        fetchLinkAlerts().then(renderAdminAlertsList);
    } else if (validTab === 'trash') {
        renderAdminTrashList();
    }
}

// Admin-er dashboard khule TMDB ID-hin content gulor ID TMDB/IMDb theke auto bosiye database-e save kore.
// Shudhu admin panel-e chole, tai shadharon visitor-er browser theke DB-te lekha hoy na.
let tmdbAutoFillRunning = false;
async function autoFillMissingTmdbIds() {
    if (tmdbAutoFillRunning || !TMDB_API_KEY || !Array.isArray(allMovies)) return;
    const missing = allMovies.filter(m => m && !m.deleted_at && !m.tmdbId && (m.imdbId || m.title));
    if (!missing.length) return;
    tmdbAutoFillRunning = true;
    let filled = 0;
    try {
        for (const m of missing) {
            try {
                const r = await resolveTmdbMatch(m);
                if (r && r.matchId) {
                    const { error } = await supabaseClient.from('movies')
                        .update({ tmdbId: r.matchId, tmdbType: r.mediaType })
                        .eq('id', m.id);
                    if (!error) {
                        m.tmdbId = r.matchId;
                        m.tmdbType = r.mediaType;
                        filled++;
                    }
                }
            } catch (e) { /* ek-ta fail hole baaki gulo chalbe */ }
            await new Promise(res => setTimeout(res, 300));
        }
    } finally {
        tmdbAutoFillRunning = false;
    }
    if (filled > 0) {
        showToast('TMDB ID auto-filled for ' + filled + ' content');
        loadRecentEpisodeInfo();
    }
}

// ---------- Dashboard tab: real stats from the site's own database (no fake earning/premium numbers) ----------
async function loadAdminDashboardStats() {
    loadTrafficTotal();
    autoFillMissingTmdbIds();
    const movies = Array.isArray(allMovies) ? allMovies : [];
    const movieCount = movies.filter(m => m.tmdbType !== 'tv').length;
    const seriesCount = movies.filter(m => m.tmdbType === 'tv').length;

    const catSet = new Set();
    const catCounts = {};
    movies.forEach(m => {
        const cats = Array.isArray(m.category) ? m.category : (m.category ? String(m.category).split('|') : []);
        cats.forEach(c => {
            const name = (c || '').trim();
            if (!name || name.toLowerCase() === 'all') return;
            catSet.add(name);
            catCounts[name] = (catCounts[name] || 0) + 1;
        });
    });

    const totalViews = movies.reduce((sum, m) => sum + (Number(m.views) || 0), 0);

    setAdminStat('adminStatTotalContent', movies.length);
    setAdminStat('adminStatMovies', movieCount);
    setAdminStat('adminStatSeries', seriesCount);
    setAdminStat('adminStatTotalViews', totalViews.toLocaleString());
    setAdminStat('adminStatCategories', catSet.size);
    setAdminStat('adminStatTrash', Array.isArray(allDeletedMovies) ? allDeletedMovies.length : 0);
    setAdminStat('adminStatAlerts', Array.isArray(allLinkAlerts) ? allLinkAlerts.length : '…');
    setAdminStat('adminStatRequests', Array.isArray(allAdminRequests) ? allAdminRequests.length : '…');
    setAdminStat('adminStatMessages', Array.isArray(allAdminMessages) ? allAdminMessages.length : '…');

    // Recently Added (top 5 by created_at)
    const recentEl = document.getElementById('adminDashRecent');
    if (recentEl) {
        const sorted = [...movies].sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
        recentEl.innerHTML = sorted.length ? sorted.map(m => `
            <div class="admin-dash-row">
                <span class="admin-dash-row-title">${escapeHtml(m.title || 'Untitled')}</span>
                <span class="admin-dash-row-meta">${m.tmdbType === 'tv' ? 'TV' : 'Movie'} · ${formatTimeAgo(m.created_at) || ''}</span>
            </div>
        `).join('') : '<div class="admin-db-empty">No content yet.</div>';
    }

    // Top Views (top 5 by views, highest to lowest)
    const topViewsEl = document.getElementById('adminDashTopViews');
    if (topViewsEl) {
        const byViews = [...movies].sort((a, b) => (Number(b.views) || 0) - (Number(a.views) || 0));
        topViewsEl.innerHTML = byViews.length ? byViews.map(m => `
            <div class="admin-dash-row">
                <span class="admin-dash-row-title">${escapeHtml(m.title || 'Untitled')}</span>
                <span class="admin-dash-row-meta">${(Number(m.views) || 0).toLocaleString()} views</span>
            </div>
        `).join('') : '<div class="admin-db-empty">No content yet.</div>';
    }

    // Top Categories (top 5 by count)
    const catsEl = document.getElementById('adminDashCategories');
    if (catsEl) {
        const topCats = Object.entries(catCounts).sort((a, b) => b[1] - a[1]);
        const maxCount = topCats.length ? topCats[0][1] : 1;
        catsEl.innerHTML = topCats.length ? topCats.map(([name, count]) => `
            <div class="admin-dash-row admin-dash-cat-row">
                <span class="admin-dash-row-title">${escapeHtml(name)}</span>
                <span class="admin-dash-row-meta">${count}</span>
                <div class="admin-dash-bar-track"><div class="admin-dash-bar-fill" style="width:${Math.round((count / maxCount) * 100)}%;"></div></div>
            </div>
        `).join('') : '<div class="admin-db-empty">No categories yet.</div>';
    }

    // Comments count + Registered Users count (live DB counts, non-blocking)
    supabaseClient.from('comments').select('*', { count: 'exact', head: true })
        .then(({ count, error }) => { if (!error) setAdminStat('adminStatComments', count || 0); });
    supabaseClient.from('profiles').select('*', { count: 'exact', head: true })
        .then(({ count, error }) => { if (!error) setAdminStat('adminStatUsers', count || 0); });

    // Alerts / Requests / Messages counts need their own fetch (not loaded until now)
    fetchLinkAlerts().then(() => setAdminStat('adminStatAlerts', Array.isArray(allLinkAlerts) ? allLinkAlerts.length : 0));
    fetchAdminRequests().then(() => setAdminStat('adminStatRequests', Array.isArray(allAdminRequests) ? allAdminRequests.length : 0));
    fetchAdminMessages().then(() => setAdminStat('adminStatMessages', Array.isArray(allAdminMessages) ? allAdminMessages.length : 0));
}

// ---------- Traffic tracking ----------
// Proti browser-session (tab) e ekbar visit record hoy. Admin login kora device-e hoy na.
function todayDhaka() {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' });
}
function dhakaDayOffset(daysAgo) {
    return new Date(Date.now() - daysAgo * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' });
}
function logSiteVisit() {
    try {
        if (localStorage.getItem('bm_admin_device') === '1') return;
        if (sessionStorage.getItem('bm_visit_logged') === '1') return;
        sessionStorage.setItem('bm_visit_logged', '1');
        let vid = localStorage.getItem('bm_visitor_id');
        if (!vid) {
            vid = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : (Date.now() + '-' + Math.random().toString(36).slice(2));
            localStorage.setItem('bm_visitor_id', vid);
        }
        if (!supabaseClient) return;
        const send = (country) => {
            supabaseClient.from('site_visits')
                .insert({ visitor_id: vid, day: todayDhaka(), path: String(location.pathname || '/').slice(0, 200), country: country || null })
                .then(() => {}, () => {});
        };
        // Country ekhono na pele ektu opekkha kore (max 5s), na paile country-chara-i save hobe
        if (window.bmCountryCode) { send(window.bmCountryCode); return; }
        let sent = false;
        const onReady = () => { if (sent) return; sent = true; send(window.bmCountryCode); };
        window.addEventListener('bm-country-ready', onReady, { once: true });
        setTimeout(onReady, 5000);
    } catch (e) { /* traffic track na holeo site chalbe */ }
}
async function loadTrafficTotal() {
    try {
        const { count, error } = await supabaseClient.from('site_visits').select('*', { count: 'exact', head: true });
        if (!error) setAdminStat('adminStatTraffic', count || 0);
    } catch (e) { /* skip */ }
}
// Shob row (chunk kore) - day + visitor_id
async function fetchTrafficRowsSince(fromDay) {
    const PAGE = 1000;
    const all = [];
    for (let from = 0; from < 100000; from += PAGE) {
        const { data, error } = await supabaseClient
            .from('site_visits')
            .select('day, visitor_id, country')
            .gte('day', fromDay)
            .range(from, from + PAGE - 1);
        if (error) throw error;
        if (!data || !data.length) break;
        all.push(...data);
        if (data.length < PAGE) break;
    }
    return all;
}
let trafficState = { rows: null, range: '30', from: '', to: '' };

function shiftDay(dayStr, n) {
    const d = new Date(dayStr + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}
function daysBetween(a, b) {
    return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
}
function weekStartOf(dayStr) {
    const d = new Date(dayStr + 'T00:00:00Z');
    const wd = (d.getUTCDay() + 6) % 7; // Monday = 0
    d.setUTCDate(d.getUTCDate() - wd);
    return d.toISOString().slice(0, 10);
}
function trafficRangeBounds() {
    const today = todayDhaka();
    const r = trafficState.range;
    let from, to = today;
    if (r === 'custom') {
        from = trafficState.from || today;
        to = trafficState.to || today;
    } else if (r.startsWith('y:')) {
        const y = r.slice(2);
        from = y + '-01-01';
        to = y + '-12-31';
    } else if (r === '0') {
        from = today;
    } else if (r === 'all') {
        from = today;
        (trafficState.rows || []).forEach(x => { if (x.day < from) from = x.day; });
    } else {
        const n = r === '12m' ? 365 : parseInt(r, 10);
        from = shiftDay(today, -(n - 1));
    }
    if (to > today) to = today;
    if (from > to) from = to;
    return { from, to };
}
// Range onujayi bucket: <=62 din → proti din, <=400 din → proti hoptа, na hole proti mash
function buildTrafficBuckets(from, to) {
    const span = daysBetween(from, to) + 1;
    const mode = span <= 62 ? 'day' : (span <= 400 ? 'week' : 'month');
    const keyOf = mode === 'day' ? (d => d) : (mode === 'week' ? weekStartOf : (d => d.slice(0, 7) + '-01'));
    const keys = [];
    const seen = new Set();
    let cur = from;
    for (let i = 0; i < span; i++) {
        const k = keyOf(cur);
        if (!seen.has(k)) { seen.add(k); keys.push(k); }
        cur = shiftDay(cur, 1);
    }
    return { mode, keys, keyOf };
}
function trafficLabel(key, mode) {
    if (mode === 'month') {
        const d = new Date(key + 'T00:00:00Z');
        return d.toLocaleDateString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });
    }
    if (mode === 'week') return 'W ' + key.slice(5);
    return key.slice(5);
}
function buildTrafficChartSVG(items) {
    const W = 640, H = 200, PL = 36, PB = 26, PT = 10, PR = 10;
    const n = items.length || 1;
    const maxV = Math.max(1, ...items.map(i => i.visits));
    const innerW = W - PL - PR, innerH = H - PT - PB;
    const slot = innerW / n;
    const barW = Math.max(2, slot * 0.66);
    let grid = '';
    [0, 0.5, 1].forEach(f => {
        const y = PT + innerH - innerH * f;
        grid += `<line x1="${PL}" x2="${W - PR}" y1="${y}" y2="${y}" stroke="#1e293b" stroke-width="1"/>`;
        grid += `<text x="${PL - 6}" y="${y + 4}" text-anchor="end" font-size="10" fill="#64748b">${Math.round(maxV * f)}</text>`;
    });
    let bars = '', dots = '', pts = [], labels = '';
    const step = Math.max(1, Math.ceil(n / 8));
    items.forEach((it, i) => {
        const x = PL + slot * i + (slot - barW) / 2;
        const h = (it.visits / maxV) * innerH;
        const y = PT + innerH - h;
        bars += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, h).toFixed(1)}" rx="2" fill="#7ed321" opacity="${it.visits ? 0.9 : 0.15}"><title>${it.label}: ${it.visits} visits, ${it.uniques} unique</title></rect>`;
        const cx = x + barW / 2;
        const cy = PT + innerH - (it.uniques / maxV) * innerH;
        pts.push(`${cx.toFixed(1)},${cy.toFixed(1)}`);
        if (i % step === 0 || i === n - 1) {
            labels += `<text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" font-size="10" fill="#64748b">${it.short}</text>`;
        }
    });
    if (pts.length > 1) dots = `<polyline points="${pts.join(' ')}" fill="none" stroke="#f59e0b" stroke-width="2" stroke-linejoin="round"/>`;
    return `<svg viewBox="0 0 ${W} ${H}" class="admin-traffic-svg" role="img" aria-label="Traffic chart">${grid}${bars}${dots}${labels}</svg>`;
}
function renderTrafficPanel() {
    const panel = document.getElementById('adminTrafficPanel');
    if (!panel || !trafficState.rows) return;
    const rows = trafficState.rows;
    const { from, to } = trafficRangeBounds();
    const { mode, keys, keyOf } = buildTrafficBuckets(from, to);
    const buckets = new Map(keys.map(k => [k, { visits: 0, visitors: new Set() }]));
    const allVisitors = new Set();
    let totalVisits = 0;
    rows.forEach(r => {
        if (r.day < from || r.day > to) return;
        const b = buckets.get(keyOf(r.day));
        if (!b) return;
        b.visits++; b.visitors.add(r.visitor_id);
        allVisitors.add(r.visitor_id);
        totalVisits++;
    });
    const items = keys.map(k => {
        const b = buckets.get(k);
        return { key: k, label: k, short: trafficLabel(k, mode), visits: b.visits, uniques: b.visitors.size };
    });
    // Country onujayi (range-er moddhe)
    const byCountry = new Map();
    rows.forEach(r => {
        if (r.day < from || r.day > to) return;
        const c = (r.country || 'Unknown').toUpperCase();
        if (!byCountry.has(c)) byCountry.set(c, { visits: 0, visitors: new Set() });
        const x = byCountry.get(c);
        x.visits++; x.visitors.add(r.visitor_id);
    });
    const countryList = [...byCountry.entries()].map(([code, v]) => ({ code, visits: v.visits, uniques: v.visitors.size })).sort((a, b) => b.visits - a.visits);
    const maxCountry = Math.max(1, ...countryList.map(c => c.visits));
    const countryRows = countryList.map(c => `
        <div class="admin-traffic-country-row">
            <span class="admin-traffic-country-code">${escapeHtml(c.code)}</span>
            <div class="admin-traffic-country-bar"><div style="width:${Math.round(c.visits / maxCountry * 100)}%;"></div></div>
            <span class="admin-traffic-country-num">${c.visits} <small>visits · ${c.uniques} unique</small></span>
        </div>`).join('') || '<div class="admin-db-empty">No data</div>';
    const opt = (v, l) => `<option value="${v}" ${trafficState.range === v ? 'selected' : ''}>${l}</option>`;
    const custom = trafficState.range === 'custom';
    const tableRows = items.slice().reverse().map(it => {
        const isToday = it.key <= todayDhaka() && todayDhaka() >= it.key && mode === 'day' && it.key === todayDhaka();
        return `<tr class="${isToday ? 'admin-traffic-today' : ''}"><td>${it.key}${isToday ? ' <span class="admin-traffic-tag">Today</span>' : ''}</td><td>${it.visits}</td><td>${it.uniques}</td></tr>`;
    }).join('');
    const modeLabel = mode === 'day' ? 'per day' : (mode === 'week' ? 'per week' : 'per month');
    panel.innerHTML = `
        <div class="admin-traffic-head">
            <div class="admin-traffic-title">📈 Traffic <span>(Dhaka time, ${modeLabel})</span></div>
            <button type="button" class="admin-traffic-close" onclick="document.getElementById('adminTrafficPanel').style.display='none'" aria-label="Close">✕</button>
        </div>
        <div class="admin-traffic-controls">
            <select class="admin-traffic-select" onchange="trafficSetRange(this.value)">
                ${opt('0', 'Today')}${opt('7', 'Last 7 days')}${opt('30', 'Last 30 days')}${opt('90', 'Last 90 days')}${opt('12m', 'Last 1 year')}
                ${custom ? '<option value="custom" selected hidden>Custom range</option>' : ''}
            </select>
            <div class="admin-traffic-dates">
                <span class="admin-traffic-cal" aria-hidden="true">📅</span>
                <input type="date" class="admin-traffic-date" id="trafficFrom" value="${from}" onchange="trafficApplyCustom()" aria-label="From date">
                <span class="admin-traffic-to">to</span>
                <input type="date" class="admin-traffic-date" id="trafficTo" value="${to}" onchange="trafficApplyCustom()" aria-label="To date">
            </div>
        </div>
        <div class="admin-traffic-summary">
            <span>Range: <b>${from}</b> → <b>${to}</b></span>
            <span>Visits: <b>${totalVisits}</b></span>
            <span>Unique visitors: <b>${allVisitors.size}</b></span>
        </div>
        <div class="admin-traffic-chart">
            <div class="admin-traffic-legend"><span><i class="lg-bar"></i>Visits</span><span><i class="lg-line"></i>Unique visitors</span></div>
            ${buildTrafficChartSVG(items)}
        </div>
        <div class="admin-traffic-countries">
            <div class="admin-traffic-subtitle">🌍 By country</div>
            ${countryRows}
        </div>
        <div class="admin-traffic-scroll">
            <table class="admin-traffic-table">
                <thead><tr><th>Period</th><th>Visits</th><th>Unique visitors</th></tr></thead>
                <tbody>${tableRows || '<tr><td colspan="3">No data</td></tr>'}</tbody>
            </table>
        </div>`;
}
function trafficSetRange(value) {
    if (value === 'custom') {
        const t = todayDhaka();
        trafficState.from = trafficState.from || shiftDay(t, -29);
        trafficState.to = trafficState.to || t;
    }
    trafficState.range = value;
    renderTrafficPanel();
}
function trafficApplyCustom() {
    const f = document.getElementById('trafficFrom');
    const t = document.getElementById('trafficTo');
    if (!f || !t || !f.value || !t.value) return;
    trafficState.from = f.value <= t.value ? f.value : t.value;
    trafficState.to = f.value <= t.value ? t.value : f.value;
    trafficState.range = 'custom';
    renderTrafficPanel();
}
async function toggleTrafficPanel() {
    const panel = document.getElementById('adminTrafficPanel');
    if (!panel) return;
    if (panel.style.display !== 'none') { panel.style.display = 'none'; return; }
    panel.style.display = '';
    panel.innerHTML = '<div class="admin-db-empty">Loading traffic...</div>';
    try {
        // Shob-time-er data ek-bar anbo; range-select korle client-e filter hobe
        trafficState.rows = await fetchTrafficRowsSince('2000-01-01');
        renderTrafficPanel();
    } catch (e) {
        console.error('Traffic load error:', e);
        panel.innerHTML = '<div class="admin-db-empty">Could not load traffic. Check whether traffic-setup.sql has been run.</div>';
    }
}

// ---------- Dashboard stat cards: click korle oi bibhager full list dekhay ----------
const ADMIN_STAT_CARD_KEYS = {
    adminStatTotalContent: 'content', adminStatMovies: 'movies', adminStatSeries: 'series',
    adminStatTotalViews: 'views', adminStatCategories: 'categories', adminStatComments: 'comments',
    adminStatUsers: 'users', adminStatAlerts: 'alerts', adminStatRequests: 'requests',
    adminStatMessages: 'messages', adminStatTrash: 'trash'
};
let adminStatActiveKey = null;

function wireAdminStatCards() {
    Object.keys(ADMIN_STAT_CARD_KEYS).forEach(valueId => {
        const valueEl = document.getElementById(valueId);
        const card = valueEl ? valueEl.closest('.admin-stat-card') : null;
        if (!card) return;
        const key = ADMIN_STAT_CARD_KEYS[valueId];
        card.classList.add('is-clickable');
        card.setAttribute('role', 'button');
        card.setAttribute('tabindex', '0');
        card.setAttribute('title', 'Click to see details');
        card.addEventListener('click', () => toggleAdminStatDetail(key, card));
        card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleAdminStatDetail(key, card); } });
    });
}

function clearAdminStatActive() {
    adminStatActiveKey = null;
    adminStatDetailState = null;
    document.querySelectorAll('.admin-stat-card.is-active').forEach(c => c.classList.remove('is-active'));
}

function firstTextField(obj, keys) {
    for (const k of keys) if (obj && typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
    return '';
}

function fmtStatDate(v) {
    if (!v) return '';
    const d = new Date(v);
    return isNaN(d.getTime()) ? '' : d.toLocaleString();
}

async function toggleAdminStatDetail(key, card) {
    const panel = document.getElementById('adminStatDetailPanel');
    if (!panel) return;
    if (adminStatActiveKey === key && panel.style.display !== 'none') {
        panel.style.display = 'none';
        clearAdminStatActive();
        return;
    }
    adminStatActiveKey = key;
    document.querySelectorAll('.admin-stat-card.is-active').forEach(c => c.classList.remove('is-active'));
    if (card) card.classList.add('is-active');
    panel.style.display = '';
    panel.innerHTML = '<div class="admin-db-empty">Loading...</div>';
    try {
        const data = await buildAdminStatDetail(key);
        if (adminStatActiveKey !== key) return; // ei-moddhe onno card click hole purono result dekhano hobe na
        adminStatDetailState = { key, data, page: 1 };
        renderAdminStatDetail(panel);
    } catch (e) {
        console.error('Stat detail error:', e);
        if (adminStatActiveKey === key) {
            panel.innerHTML = '<div class="admin-db-empty">Could not load details: ' + escapeHtml(e && e.message ? e.message : 'Unknown error') + '</div>';
        }
    }
}

async function buildAdminStatDetail(key) {
    const live = (Array.isArray(allMovies) ? allMovies : []).filter(m => !m.deleted_at);
    const titleOf = m => stripYearSuffix(m.title) || 'Untitled';
    const movieItem = m => ({
        main: titleOf(m),
        sub: [m.tmdbType === 'tv' ? 'TV Series' : 'Movie', m.display_order != null ? 'Serial ' + m.display_order : 'Auto'].join(' · ')
    });
    switch (key) {
        case 'content':
            return { title: 'All Content', items: live.map(movieItem) };
        case 'movies':
            return { title: 'Movies', items: live.filter(m => m.tmdbType !== 'tv').map(movieItem) };
        case 'series':
            return { title: 'TV / Series', items: live.filter(m => m.tmdbType === 'tv').map(movieItem) };
        case 'views':
            return {
                title: 'Total Views (by content)',
                items: live.slice().sort((a, b) => (Number(b.views) || 0) - (Number(a.views) || 0))
                    .map(m => ({ main: titleOf(m), sub: (Number(m.views) || 0).toLocaleString() + ' views' }))
            };
        case 'categories': {
            const counts = {};
            live.forEach(m => {
                const cats = Array.isArray(m.category) ? m.category : (m.category ? String(m.category).split('|') : []);
                cats.forEach(c => {
                    const name = (c || '').trim();
                    if (!name || name.toLowerCase() === 'all') return;
                    counts[name] = (counts[name] || 0) + 1;
                });
            });
            return {
                title: 'Categories',
                items: Object.keys(counts).sort((a, b) => counts[b] - counts[a])
                    .map(name => ({ main: name, sub: counts[name] + ' items' }))
            };
        }
        case 'trash':
            return {
                title: 'Recycle Bin',
                items: (Array.isArray(allDeletedMovies) ? allDeletedMovies : [])
                    .map(m => ({ main: titleOf(m), sub: 'Deleted ' + fmtStatDate(m.deleted_at) }))
            };
        case 'alerts':
            return {
                title: 'Broken Link Reports',
                items: (Array.isArray(allLinkAlerts) ? allLinkAlerts : [])
                    .map(a => ({ main: firstTextField(a, ['movie_title', 'title', 'note', 'url']) || 'Report', sub: fmtStatDate(a.created_at) }))
            };
        case 'requests':
            return {
                title: 'Request Here',
                items: (Array.isArray(allAdminRequests) ? allAdminRequests : [])
                    .map(r => ({ main: firstTextField(r, ['movie_title']) || 'Request', sub: fmtStatDate(r.created_at) }))
            };
        case 'messages':
            return {
                title: 'Messages',
                items: (Array.isArray(allAdminMessages) ? allAdminMessages : [])
                    .map(x => ({ main: firstTextField(x, ['message', 'content', 'text', 'body', 'name', 'email']) || 'Message', sub: fmtStatDate(x.created_at) }))
            };
        case 'comments': {
            const { data, error } = await supabaseClient.from('comments').select('*').order('created_at', { ascending: false }).limit(300);
            if (error) throw error;
            return {
                title: 'Comments',
                items: (data || []).map(c => ({ main: firstTextField(c, ['content', 'comment', 'text', 'message', 'body']) || 'Comment', sub: fmtStatDate(c.created_at) }))
            };
        }
        case 'users': {
            const { data, error } = await supabaseClient.from('profiles').select('*').limit(500);
            if (error) throw error;
            return {
                title: 'Registered Users',
                items: (data || []).map(p => ({ main: firstTextField(p, ['username', 'full_name', 'email', 'name']) || String(p.id || 'User'), sub: fmtStatDate(p.created_at) }))
            };
        }
    }
    return { title: 'Details', items: [] };
}

// Page size setting: 10 / 20 / 30 / Custom. Browser-e save thake, refresh korleo thake.
const ADMIN_STAT_PAGE_KEY = 'bmz_stat_page_size';
const ADMIN_STAT_CUSTOM_KEY = 'bmz_stat_page_custom';
let adminStatDetailState = null; // { key, data, page }

function readStatPref(key, fallback) {
    try { const v = localStorage.getItem(key); return v == null ? fallback : v; } catch (e) { return fallback; }
}
function writeStatPref(key, val) {
    try { localStorage.setItem(key, String(val)); } catch (e) { /* storage na thakle-o chalbe */ }
}
function getAdminStatPageSetting() {
    const mode = readStatPref(ADMIN_STAT_PAGE_KEY, '10');
    const custom = parseInt(readStatPref(ADMIN_STAT_CUSTOM_KEY, '50'), 10);
    return {
        mode: ['10', '20', '30', 'custom'].includes(mode) ? mode : '10',
        custom: (custom >= 1 && custom <= 5000) ? custom : 50
    };
}
function currentAdminStatPageSize() {
    const st = getAdminStatPageSetting();
    return st.mode === 'custom' ? st.custom : Number(st.mode);
}

function renderAdminStatDetail(panel) {
    const st = adminStatDetailState;
    if (!st || !st.data) return;
    const data = st.data;
    const items = Array.isArray(data.items) ? data.items : [];
    const setting = getAdminStatPageSetting();
    const size = currentAdminStatPageSize();
    const totalPages = Math.max(1, Math.ceil(items.length / size));
    if (st.page > totalPages) st.page = totalPages;
    if (st.page < 1) st.page = 1;
    const start = (st.page - 1) * size;
    const pageItems = items.slice(start, start + size);
    const rows = pageItems.length
        ? pageItems.map((it, i) => `
            <div class="admin-stat-detail-row">
                <span class="admin-stat-detail-no">${start + i + 1}</span>
                <div class="admin-stat-detail-main">
                    <div class="admin-stat-detail-name">${escapeHtml(it.main)}</div>
                    ${it.sub ? `<div class="admin-stat-detail-sub">${escapeHtml(it.sub)}</div>` : ''}
                </div>
            </div>`).join('')
        : '<div class="admin-db-empty">Nothing to show.</div>';
    panel.innerHTML = `
        <div class="admin-stat-detail-head">
            <div class="admin-stat-detail-title">${escapeHtml(data.title)} <span class="admin-stat-detail-count">${items.length}</span></div>
            <button type="button" class="admin-stat-detail-close" aria-label="Close">✕</button>
        </div>
        <div class="admin-stat-detail-controls">
            <label>Rows per page
                <select class="admin-stat-size">
                    <option value="10" ${setting.mode === '10' ? 'selected' : ''}>10</option>
                    <option value="20" ${setting.mode === '20' ? 'selected' : ''}>20</option>
                    <option value="30" ${setting.mode === '30' ? 'selected' : ''}>30</option>
                    <option value="custom" ${setting.mode === 'custom' ? 'selected' : ''}>Custom</option>
                </select>
            </label>
            <input type="number" class="admin-stat-custom" min="1" max="5000" value="${setting.custom}" style="display:${setting.mode === 'custom' ? '' : 'none'};">
        </div>
        <div class="admin-stat-detail-list">${rows}</div>
        <div class="admin-stat-detail-pager">
            <button type="button" class="admin-stat-prev" ${st.page <= 1 ? 'disabled' : ''}>‹ Prev</button>
            <span>Page ${st.page} of ${totalPages}</span>
            <button type="button" class="admin-stat-next" ${st.page >= totalPages ? 'disabled' : ''}>Next ›</button>
        </div>`;

    const closeBtn = panel.querySelector('.admin-stat-detail-close');
    if (closeBtn) closeBtn.addEventListener('click', () => { panel.style.display = 'none'; clearAdminStatActive(); });
    const sizeSel = panel.querySelector('.admin-stat-size');
    const customInp = panel.querySelector('.admin-stat-custom');
    if (sizeSel) sizeSel.addEventListener('change', () => {
        writeStatPref(ADMIN_STAT_PAGE_KEY, sizeSel.value);
        st.page = 1;
        renderAdminStatDetail(panel);
    });
    if (customInp) customInp.addEventListener('change', () => {
        let v = parseInt(customInp.value, 10);
        if (isNaN(v) || v < 1) v = 1;
        if (v > 5000) v = 5000;
        writeStatPref(ADMIN_STAT_CUSTOM_KEY, v);
        writeStatPref(ADMIN_STAT_PAGE_KEY, 'custom');
        st.page = 1;
        renderAdminStatDetail(panel);
    });
    const prevBtn = panel.querySelector('.admin-stat-prev');
    const nextBtn = panel.querySelector('.admin-stat-next');
    if (prevBtn) prevBtn.addEventListener('click', () => { st.page -= 1; renderAdminStatDetail(panel); });
    if (nextBtn) nextBtn.addEventListener('click', () => { st.page += 1; renderAdminStatDetail(panel); });
}

function setAdminStat(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
}

// ---------- One-time wiring ----------

function setupAdminPanel() {
    wireAdminStatCards();
    const trafficCard = document.getElementById('adminTrafficCard');
    if (trafficCard) {
        trafficCard.addEventListener('click', toggleTrafficPanel);
        trafficCard.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleTrafficPanel(); } });
    }
    const titleInput = document.getElementById('adminTitle');
    if (titleInput) {
        titleInput.addEventListener('input', function() {
            document.getElementById('adminSearchName').value = generateSearchNameFromTitle(this.value);
        });
    }

    const posterLinkInput = document.getElementById('adminPosterLink');
    if (posterLinkInput) posterLinkInput.addEventListener('input', updateAdminPosterPreview);

    const posterFileInput = document.getElementById('adminPosterFile');
    if (posterFileInput) {
        posterFileInput.addEventListener('change', function() {
            if (this.files && this.files[0]) {
                const reader = new FileReader();
                reader.onload = function(e) {
                    const prev = document.getElementById('adminPosterPreview');
                    const wrap = document.getElementById('adminPosterPreviewWrap');
                    if (prev && wrap) { prev.src = e.target.result; wrap.style.display = 'block'; }
                };
                reader.readAsDataURL(this.files[0]);
            }
        });
    }

    const mediaScanFileInput = document.getElementById('adminMediaScanFile');
    if (mediaScanFileInput) {
        mediaScanFileInput.addEventListener('change', async function() {
            // Ekadhik file select korle ekta-ekta kore sob file scan hoy, ফলাফল ek-i set-e merge hoy
            const files = Array.from(this.files || []);
            for (let i = 0; i < files.length; i++) {
                mediaScanBatch = { index: i, total: files.length };
                await handleMediaScanFile(files[i]);
            }
            mediaScanHideProgress();
        });
    }

    const adminSearchInput = document.getElementById('adminSearchInput');
    if (adminSearchInput) {
        adminSearchInput.addEventListener('input', function() {
            renderAdminDatabaseList(this.value.trim());
        });
    }

    const adminTrailerSearchInput = document.getElementById('adminTrailerSearchInput');
    if (adminTrailerSearchInput) {
        adminTrailerSearchInput.addEventListener('input', function() {
            renderAdminTrailerList(this.value.trim());
        });
    }

    const adminWatchSearchInput = document.getElementById('adminWatchSearchInput');
    if (adminWatchSearchInput) {
        adminWatchSearchInput.addEventListener('input', function() {
            renderAdminWatchList(this.value.trim());
        });
    }

    const adminServerSearchInput = document.getElementById('adminServerSearchInput');
    if (adminServerSearchInput) {
        adminServerSearchInput.addEventListener('input', function() {
            renderAdminServerList(this.value.trim());
        });
    }

    const adminPosterLabelSearchInput = document.getElementById('adminPosterLabelSearchInput');
    if (adminPosterLabelSearchInput) {
        adminPosterLabelSearchInput.addEventListener('input', function() {
            renderAdminPosterLabelList(this.value.trim());
        });
    }

    const adminOriginalSearchInput = document.getElementById('adminOriginalSearchInput');
    if (adminOriginalSearchInput) {
        adminOriginalSearchInput.addEventListener('input', function() {
            renderAdminOriginalList(this.value.trim());
        });
    }

    const adminOngoingSearchInput = document.getElementById('adminOngoingSearchInput');
    if (adminOngoingSearchInput) {
        adminOngoingSearchInput.addEventListener('input', function() {
            renderAdminOngoingList(this.value.trim());
        });
    }

    const adminBannerSearchInput = document.getElementById('adminBannerSearchInput');
    if (adminBannerSearchInput) {
        adminBannerSearchInput.addEventListener('input', function() {
            renderAdminBannerList(this.value.trim());
        });
    }

    const adminCategoryBannerSearchInput = document.getElementById('adminCategoryBannerSearchInput');
    if (adminCategoryBannerSearchInput) {
        adminCategoryBannerSearchInput.addEventListener('input', function() {
            renderAdminCategoryBannerList(this.value.trim());
        });
    }

    const adminCommentSearchInput = document.getElementById('adminCommentSearchInput');
    if (adminCommentSearchInput) {
        adminCommentSearchInput.addEventListener('input', function() {
            renderAdminCommentsList(this.value.trim());
        });
    }

    const adminRequestSearchInput = document.getElementById('adminRequestSearchInput');
    if (adminRequestSearchInput) {
        adminRequestSearchInput.addEventListener('input', function() {
            renderAdminRequestsList(this.value.trim());
        });
    }

    const newCategoryInput = document.getElementById('adminNewCategoryInput');
    if (newCategoryInput) {
        newCategoryInput.addEventListener('keyup', function(e) {
            if (e.key === 'Enter') addNewAdminCategory();
        });
    }

    const overlay = document.getElementById('adminOverlay');
    if (overlay) {
        overlay.addEventListener('click', function(e) {
            if (e.target === overlay) closeAdminPanel();
        });
    }
}

// ---------- Media Scan: Video (mkv/mp4) -> Audio & Subtitle Auto-Detect ----------
// ব্রাউজারেই (কোনো external server ছাড়া) ffmpeg.wasm দিয়ে ফাইলটা লোকালি স্ক্যান হয়,
// audio/subtitle এর ভাষা ডিটেক্ট করে Audio/Subtitles ফিল্ডে বসিয়ে দেয়। এরপর যখন
// এডমিন সাবমিট করে, ওই ফিল্ড দুটোর ভ্যালুই database এ save হয়ে যায় (আলাদা কিছু লাগে না)।

const MEDIA_SCAN_LANGUAGE_MAP = {
    en: 'English', eng: 'English',
    hi: 'Hindi', hin: 'Hindi', hindi: 'Hindi',
    bn: 'Bangla', ben: 'Bangla', bangla: 'Bangla', bengali: 'Bangla',
    ta: 'Tamil', tam: 'Tamil', tamil: 'Tamil',
    te: 'Telugu', tel: 'Telugu', telugu: 'Telugu',
    ko: 'Korean', kor: 'Korean', korean: 'Korean',
    ja: 'Japanese', jpn: 'Japanese', japanese: 'Japanese',
    de: 'German', ger: 'German', deu: 'German', german: 'German',
    ar: 'Arabic', ara: 'Arabic', arabic: 'Arabic',
    cs: 'Czech', cze: 'Czech', ces: 'Czech', czech: 'Czech',
    ru: 'Russian', rus: 'Russian', russian: 'Russian',
    it: 'Italian', ita: 'Italian', italian: 'Italian',
    tr: 'Turkish', tur: 'Turkish', turkish: 'Turkish',
    ms: 'Malay', may: 'Malay', msa: 'Malay', malay: 'Malay',
    id: 'Indonesian', ind: 'Indonesian', indonesian: 'Indonesian',
    th: 'Thai', tha: 'Thai', thai: 'Thai',
    vi: 'Vietnamese', vie: 'Vietnamese', vietnamese: 'Vietnamese',
    pl: 'Polish', pol: 'Polish', polish: 'Polish',
    nl: 'Dutch', dut: 'Dutch', nld: 'Dutch', dutch: 'Dutch',
    sv: 'Swedish', swe: 'Swedish', swedish: 'Swedish',
    no: 'Norwegian', nor: 'Norwegian', norwegian: 'Norwegian',
    nb: 'Norwegian (Norsk Bokmål)', nob: 'Norwegian (Norsk Bokmål)',
    da: 'Danish', dan: 'Danish', danish: 'Danish',
    fi: 'Finnish', fin: 'Finnish', finnish: 'Finnish',
    el: 'Greek', gre: 'Greek', ell: 'Greek', greek: 'Greek',
    he: 'Hebrew', heb: 'Hebrew', hebrew: 'Hebrew',
    hu: 'Hungarian', hun: 'Hungarian', hungarian: 'Hungarian',
    ro: 'Romanian', rum: 'Romanian', ron: 'Romanian', romanian: 'Romanian',
    uk: 'Ukrainian', ukr: 'Ukrainian', ukrainian: 'Ukrainian',
    fa: 'Persian', per: 'Persian', fas: 'Persian', persian: 'Persian',
    ur: 'Urdu', urd: 'Urdu', urdu: 'Urdu',
    pa: 'Punjabi', pan: 'Punjabi', punjabi: 'Punjabi',
    mr: 'Marathi', mar: 'Marathi', marathi: 'Marathi',
    gu: 'Gujarati', guj: 'Gujarati', gujarati: 'Gujarati',
    kn: 'Kannada', kan: 'Kannada', kannada: 'Kannada',
    ml: 'Malayalam', mal: 'Malayalam', malayalam: 'Malayalam',
    ne: 'Nepali', nep: 'Nepali', nepali: 'Nepali',
    si: 'Sinhala', sin: 'Sinhala', sinhala: 'Sinhala',
    hr: 'Croatian', hrv: 'Croatian', croatian: 'Croatian',
    sr: 'Serbian', srp: 'Serbian', serbian: 'Serbian',
    bg: 'Bulgarian', bul: 'Bulgarian', bulgarian: 'Bulgarian',
    sk: 'Slovak', slo: 'Slovak', slk: 'Slovak', slovak: 'Slovak',
    sl: 'Slovenian', slv: 'Slovenian', slovenian: 'Slovenian',
    lt: 'Lithuanian', lit: 'Lithuanian', lithuanian: 'Lithuanian',
    lv: 'Latvian', lav: 'Latvian', latvian: 'Latvian',
    et: 'Estonian', est: 'Estonian', estonian: 'Estonian',
    is: 'Icelandic', ice: 'Icelandic', isl: 'Icelandic', icelandic: 'Icelandic',
    // "tgl" hocche Tagalog bhasha-r 3-letter (ISO 639-2) code, "fil" Filipino-r -
    // eta na thakle "lat"-er moto-i shomoshsha hoto (video file-e 3-letter code
    // thake, kintu map-e shudhu "tl" (2-letter) chilo).
    tl: 'Filipino (Tagalog)', fil: 'Filipino (Tagalog)', tgl: 'Filipino (Tagalog)', filipino: 'Filipino (Tagalog)', tagalog: 'Filipino (Tagalog)',
    sw: 'Swahili', swa: 'Swahili', swahili: 'Swahili',
    af: 'Afrikaans', afr: 'Afrikaans', afrikaans: 'Afrikaans',
    am: 'Amharic', amh: 'Amharic', amharic: 'Amharic',
    so: 'Somali', som: 'Somali', somali: 'Somali',
    zu: 'Zulu', zul: 'Zulu', zulu: 'Zulu',
    xh: 'Xhosa', xho: 'Xhosa', xhosa: 'Xhosa',
    yo: 'Yoruba', yor: 'Yoruba', yoruba: 'Yoruba',
    ig: 'Igbo', ibo: 'Igbo', igbo: 'Igbo',
    ha: 'Hausa', hau: 'Hausa', hausa: 'Hausa',
    my: 'Burmese', bur: 'Burmese', mya: 'Burmese', burmese: 'Burmese',
    km: 'Khmer', khm: 'Khmer', khmer: 'Khmer',
    lo: 'Lao', lao: 'Lao',
    mn: 'Mongolian', mon: 'Mongolian', mongolian: 'Mongolian',
    kk: 'Kazakh', kaz: 'Kazakh', kazakh: 'Kazakh',
    uz: 'Uzbek', uzb: 'Uzbek', uzbek: 'Uzbek',
    az: 'Azerbaijani', aze: 'Azerbaijani', azerbaijani: 'Azerbaijani',
    ka: 'Georgian', geo: 'Georgian', kat: 'Georgian', georgian: 'Georgian',
    hy: 'Armenian', arm: 'Armenian', hye: 'Armenian', armenian: 'Armenian',
    sq: 'Albanian', alb: 'Albanian', sqi: 'Albanian', albanian: 'Albanian',
    mk: 'Macedonian', mac: 'Macedonian', mkd: 'Macedonian', macedonian: 'Macedonian',
    bs: 'Bosnian', bos: 'Bosnian', bosnian: 'Bosnian',
    mt: 'Maltese', mlt: 'Maltese', maltese: 'Maltese',
    cy: 'Welsh', wel: 'Welsh', cym: 'Welsh', welsh: 'Welsh',
    ga: 'Irish', gle: 'Irish', irish: 'Irish',
    eu: 'Basque', baq: 'Basque', eus: 'Basque', basque: 'Basque',
    ca: 'Catalan', cat: 'Catalan', catalan: 'Catalan',
    gl: 'Galician', glg: 'Galician', galician: 'Galician',
    und: 'Unknown',
    ht: 'Haitian Creole', hat: 'Haitian Creole',

    // ---- Spanish (es) — generic code + regional/locale variants ----
    es: 'Spanish', spa: 'Spanish', spanish: 'Spanish',
    'es-es': 'Spanish (Spain)', 'es-419': 'Spanish (Latin American)',
    'es-la': 'Spanish (Latin American)', 'es-mx': 'Spanish (Mexico)',
    'es-ar': 'Spanish (Argentina)', 'es-us': 'Spanish (US)',

    // ---- French (fr) — generic code + regional/locale variants ----
    fr: 'French', fre: 'French', fra: 'French', french: 'French',
    'fr-fr': 'French (France)', 'fr-ca': 'French (Canada)',
    'fr-be': 'French (Belgium)', 'fr-ch': 'French (Switzerland)',

    // ---- Portuguese (pt) — generic code + regional/locale variants ----
    pt: 'Portuguese', por: 'Portuguese', portuguese: 'Portuguese',
    'pt-br': 'Portuguese (Brazil)', 'pt-pt': 'Portuguese (Portugal)',

    // ---- Chinese (zh) — generic code + regional/script variants ----
    zh: 'Chinese', chi: 'Chinese', zho: 'Chinese', chinese: 'Chinese',
    'zh-cn': 'Chinese (Simplified)', 'zh-sg': 'Chinese (Simplified)',
    'zh-hans': 'Chinese (Simplified)',
    'zh-tw': 'Chinese (Traditional)', 'zh-hk': 'Chinese (Traditional)',
    'zh-mo': 'Chinese (Traditional)', 'zh-hant': 'Chinese (Traditional)',
    // cmn (ISO 639-3) is specifically Mandarin — kept distinct from generic 'zh'/'Chinese'
    cmn: 'Mandarin', mandarin: 'Mandarin',
    yue: 'Cantonese', cantonese: 'Cantonese',

    // ---- English (en) — a few common locale variants ----
    'en-us': 'English (US)', 'en-gb': 'English (UK)',
    'en-au': 'English (Australia)', 'en-in': 'English (India)',

    // ---- German (de) / Italian (it) / Russian (ru) / Arabic (ar) locale variants ----
    'de-de': 'German (Germany)', 'de-at': 'German (Austria)', 'de-ch': 'German (Switzerland)',
    'it-it': 'Italian (Italy)', 'it-ch': 'Italian (Switzerland)',
    'ru-ru': 'Russian (Russia)',
    'ar-sa': 'Arabic (Saudi Arabia)', 'ar-eg': 'Arabic (Egypt)',

    // "la" ISO 639-1 code-e asholei "Latin" bhasha bojhay (es-419/es-la-r
    // moto "Latin American" region na) - tai age bhul kore "Latin American"
    // deya chilo, seta thik kore deya holo. "lat" hocche eki bhasha-r
    // 3-letter (ISO 639-2) code - beshirbhag video/MKV file-e language
    // shadharonoto ei 3-letter code-e-i thake (onno shob bhashar jonno-o
    // upore 2-letter + 3-letter dutoi ache), tai eta na thakle "lat" detect
    // hoto na - ei-i chilo "Latin detect hocche na" problem-er asol karon.
    la: 'Latin', lat: 'Latin',

    // ---- Extra languages: every language the subtitle-translator can translate into ----
    // (2-letter code, 3-letter ISO 639-2/639-3 code(s) and English name). Without these,
    // tracks tagged with e.g. "ceb", "jv", "ps", "yi" showed up as "Unknown".
    // Legacy tags (iw/in/ji/jw) are still found in older files.
    english: 'English',
    'simplified chinese': 'Chinese (Simplified)',
    'traditional chinese': 'Chinese (Traditional)',
    'norwegian bokmål': 'Norwegian (Norsk Bokmål)', 'norwegian bokmal': 'Norwegian (Norsk Bokmål)',
    be: 'Belarusian', bel: 'Belarusian', belarusian: 'Belarusian',
    scn: 'Sicilian', sicilian: 'Sicilian',
    lmo: 'Lombard', lombard: 'Lombard',
    br: 'Breton', bre: 'Breton', breton: 'Breton',
    yi: 'Yiddish', yid: 'Yiddish', yiddish: 'Yiddish',
    lb: 'Luxembourgish', ltz: 'Luxembourgish', luxembourgish: 'Luxembourgish',
    oc: 'Occitan', oci: 'Occitan', occitan: 'Occitan',
    an: 'Aragonese', arg: 'Aragonese', aragonese: 'Aragonese',
    latin: 'Latin',
    eo: 'Esperanto', epo: 'Esperanto', esperanto: 'Esperanto',
    ps: 'Pashto', pus: 'Pashto', pashto: 'Pashto',
    prs: 'Dari', dari: 'Dari',
    ckb: 'Central Kurdish', 'central kurdish': 'Central Kurdish',
    kmr: 'Northern Kurdish', 'northern kurdish': 'Northern Kurdish',
    ky: 'Kyrgyz', kir: 'Kyrgyz', kyrgyz: 'Kyrgyz',
    tk: 'Turkmen', tuk: 'Turkmen', turkmen: 'Turkmen',
    tg: 'Tajik', tgk: 'Tajik', tajik: 'Tajik',
    ba: 'Bashkir', bak: 'Bashkir', bashkir: 'Bashkir',
    tt: 'Tatar', tat: 'Tatar', tatar: 'Tatar',
    ug: 'Uyghur', uig: 'Uyghur', uyghur: 'Uyghur',
    bho: 'Bhojpuri', bhojpuri: 'Bhojpuri',
    mai: 'Maithili', maithili: 'Maithili',
    as: 'Assamese', asm: 'Assamese', assamese: 'Assamese',
    gom: 'Konkani', konkani: 'Konkani',
    sa: 'Sanskrit', san: 'Sanskrit', sanskrit: 'Sanskrit',
    jv: 'Javanese', jav: 'Javanese', javanese: 'Javanese',
    su: 'Sundanese', sun: 'Sundanese', sundanese: 'Sundanese',
    ace: 'Acehnese', acehnese: 'Acehnese',
    pag: 'Pangasinan', pangasinan: 'Pangasinan',
    pam: 'Pampangan', pampangan: 'Pampangan',
    ceb: 'Cebuano', cebuano: 'Cebuano',
    wo: 'Wolof', wol: 'Wolof', wolof: 'Wolof',
    om: 'Oromo', orm: 'Oromo', oromo: 'Oromo',
    st: 'Southern Sotho', sot: 'Southern Sotho', 'southern sotho': 'Southern Sotho',
    tn: 'Tswana', tsn: 'Tswana', tswana: 'Tswana',
    ts: 'Tsonga', tso: 'Tsonga', tsonga: 'Tsonga',
    mg: 'Malagasy', mlg: 'Malagasy', malagasy: 'Malagasy',
    ln: 'Lingala', lin: 'Lingala', lingala: 'Lingala',
    'haitian creole': 'Haitian Creole',
    qu: 'Quechua', que: 'Quechua', quechua: 'Quechua',
    ay: 'Aymara', aym: 'Aymara', aymara: 'Aymara',
    gn: 'Guarani', grn: 'Guarani', guarani: 'Guarani',
    mi: 'Maori', mao: 'Maori', mri: 'Maori', maori: 'Maori',
    iw: 'Hebrew',
    'in': 'Indonesian',
    ji: 'Yiddish',
    jw: 'Javanese'
};

// অনেক MKV uploader/muxer regional info একদম hyphenated code (es-LA) হিসেবে
// track title-এ রাখে না - বরং সাধারণ বর্ণনামূলক শব্দ রাখে, যেমন title="Latin American",
// "Spain", "Brazil", "Portugal", "Simplified", "Traditional"। এই লিস্টটা উপরের
// MEDIA_SCAN_LANGUAGE_MAP-এর প্রতিটা "Base (Qualifier)" ভ্যালু থেকে qualifier অংশটা
// আলাদা করে রাখে, যাতে base language code (spa/por/chi...) + title-এর শব্দ মিলিয়ে
// সঠিক regional label বানানো যায়।
const MEDIA_SCAN_REGIONAL_QUALIFIERS = (() => {
    const list = [];
    const seen = new Set();
    for (const key in MEDIA_SCAN_LANGUAGE_MAP) {
        const val = MEDIA_SCAN_LANGUAGE_MAP[key];
        const m = val.match(/^(.*) \(([^)]+)\)$/);
        if (m && !seen.has(val)) {
            seen.add(val);
            list.push({ base: m[1], qualifier: m[2].toLowerCase(), full: val });
        }
    }
    return list;
})();

function mediaScanResolveRegionalFromTitle(baseName, title) {
    if (!baseName || !title) return null;
    const t = title.toLowerCase().trim();
    if (!t) return null;
    for (const entry of MEDIA_SCAN_REGIONAL_QUALIFIERS) {
        if (entry.base !== baseName) continue;
        // Remove the language's own name first: otherwise the title "Russian" contains the
        // qualifier "russia" and every plain Russian track became "Russian (Russia)".
        const rest = t.split(entry.base.toLowerCase()).join(' ').trim();
        if (rest === entry.qualifier || rest.includes(entry.qualifier)) return entry.full;
    }
    return null;
}

let mediaScanFFmpegInstance = null;
let mediaScanFFmpegLoadingPromise = null;

function mediaScanGuessLanguageFromToken(token) {
    if (!token) return null;
    let norm = String(token).toLowerCase().trim();
    if (!norm) return null;

    // Some tools/filenames use underscores instead of hyphens for locale codes
    // (e.g. "pt_br" instead of "pt-br") — normalize before lookups below.
    norm = norm.replace(/_/g, '-');

    // 1. Exact match — covers plain codes (eng, spa, cmn...) as well as full
    //    region/locale codes like "es-es", "pt-br", "zh-tw", "fr-ca" etc.
    if (MEDIA_SCAN_LANGUAGE_MAP[norm]) return MEDIA_SCAN_LANGUAGE_MAP[norm];

    // 2. Primary-subtag fallback — if the exact region code isn't in the map
    //    (e.g. "es-cl", "zh-xx"), fall back to the base language before the
    //    hyphen ("es" -> Spanish, "pt" -> Portuguese, "zh" -> Chinese, ...).
    //    Note this never fires for codes like "cmn" (no hyphen), so Mandarin
    //    stays distinct from the generic "zh"/Chinese mapping.
    if (norm.includes('-')) {
        const parts = norm.split('-');
        // drop trailing subtags one by one: zh-hans-cn -> zh-hans -> zh
        for (let n = parts.length - 1; n >= 1; n--) {
            const partial = parts.slice(0, n).join('-');
            if (MEDIA_SCAN_LANGUAGE_MAP[partial]) return MEDIA_SCAN_LANGUAGE_MAP[partial];
        }
    }

    // 3. Loose substring match against longer known keys (last resort, kept
    //    for odd/verbose tags that embed a language name somewhere in them).
    for (const key in MEDIA_SCAN_LANGUAGE_MAP) {
        if (key.length > 3 && norm.includes(key)) return MEDIA_SCAN_LANGUAGE_MAP[key];
    }
    return null;
}


// Native/local language names (e.g. "Espanol", "Deutsch", "Bahasa Indonesia"). Used when a
// track has no usable language code but its title names the language.
const MEDIA_SCAN_NATIVE_NAMES = {
    'acèh': 'Acehnese',
    'afaan oromoo': 'Oromo',
    'aragonés': 'Aragonese',
    'avañe\'ẽ': 'Guarani',
    'aymar aru': 'Aymara',
    'azərbaycan': 'Azerbaijani',
    'bahasa indonesia': 'Indonesian',
    'bahasa melayu': 'Malay',
    'basa jawa': 'Javanese',
    'basa sunda': 'Sundanese',
    'bosanski': 'Bosnian',
    'brezhoneg': 'Breton',
    'català': 'Catalan',
    'cymraeg': 'Welsh',
    'dansk': 'Danish',
    'deutsch': 'German',
    'eesti': 'Estonian',
    'español': 'Spanish',
    'euskara': 'Basque',
    'français': 'French',
    'gaeilge': 'Irish',
    'galego': 'Galician',
    'hrvatski': 'Croatian',
    'isixhosa': 'Xhosa',
    'isizulu': 'Zulu',
    'italiano': 'Italian',
    'kapampangan': 'Pampangan',
    'kiswahili': 'Swahili',
    'kreyòl ayisyen': 'Haitian Creole',
    'kurdî': 'Northern Kurdish',
    'latina': 'Latin',
    'latviešu': 'Latvian',
    'lietuvių': 'Lithuanian',
    'lingála': 'Lingala',
    'lëtzebuergesch': 'Luxembourgish',
    'magyar': 'Hungarian',
    'malti': 'Maltese',
    'māori': 'Maori',
    'nederlands': 'Dutch',
    'norsk bokmål': 'Norwegian (Norsk Bokmål)',
    'oʻzbekcha': 'Uzbek',
    'polski': 'Polish',
    'português (brasil)': 'Portuguese (Brazil)',
    'português (portugal)': 'Portuguese (Portugal)',
    'română': 'Romanian',
    'runa simi': 'Quechua',
    'salitan pangasinan': 'Pangasinan',
    'sesotho': 'Southern Sotho',
    'setswana': 'Tswana',
    'shqip': 'Albanian',
    'sicilianu': 'Sicilian',
    'slovenčina': 'Slovak',
    'slovenščina': 'Slovenian',
    'suomi': 'Finnish',
    'svenska': 'Swedish',
    'tiếng việt': 'Vietnamese',
    'türkmençe': 'Turkmen',
    'türkçe': 'Turkish',
    'xitsonga': 'Tsonga',
    'íslenska': 'Icelandic',
    'čeština': 'Czech',
    'ελληνικά': 'Greek',
    'башҡортса': 'Bashkir',
    'беларуская': 'Belarusian',
    'български': 'Bulgarian',
    'кыргызча': 'Kyrgyz',
    'македонски': 'Macedonian',
    'монгол': 'Mongolian',
    'русский': 'Russian',
    'српски': 'Serbian',
    'татар теле': 'Tatar',
    'тоҷикӣ': 'Tajik',
    'українська': 'Ukrainian',
    'қазақ тілі': 'Kazakh',
    'հայերեն': 'Armenian',
    'ייִדיש': 'Yiddish',
    'עברית': 'Hebrew',
    'ئۇيغۇرچە': 'Uyghur',
    'اردو': 'Urdu',
    'العربية': 'Arabic',
    'دری': 'Dari',
    'فارسی': 'Persian',
    'هَرْشٜىٰن هَوْسَا': 'Hausa',
    'پښتو': 'Pashto',
    'کوردی': 'Central Kurdish',
    'कोंकणी': 'Konkani',
    'नेपाली': 'Nepali',
    'भोजपुरी': 'Bhojpuri',
    'मराठी': 'Marathi',
    'मैथिली': 'Maithili',
    'संस्कृतम्': 'Sanskrit',
    'हिन्दी': 'Hindi',
    'অসমীয়া': 'Assamese',
    'বাংলা': 'Bangla',
    'ਪੰਜਾਬੀ': 'Punjabi',
    'ગુજરાતી': 'Gujarati',
    'தமிழ்': 'Tamil',
    'తెలుగు': 'Telugu',
    'ಕನ್ನಡ': 'Kannada',
    'മലയാളം': 'Malayalam',
    'සිංහල': 'Sinhala',
    'ไทย': 'Thai',
    'ລາວ': 'Lao',
    'မြန်မာ': 'Burmese',
    'ქართული': 'Georgian',
    'አማርኛ': 'Amharic',
    'ខ្មែរ': 'Khmer',
    '日本語': 'Japanese',
    '한국어': 'Korean'
};

// Track title -> language. Some tracks carry no language code at all (the code lives in
// Matroska's LanguageIETF field which ffmpeg.wasm 4.3 cannot read), but the uploader often
// wrote the language into the track title ("Lombard", "Central Kurdish", "Deutsch" ...).
function mediaScanGuessLanguageFromTitle(title) {
    if (!title) return null;
    const norm = String(title).toLowerCase()
        .replace(/[\[\](){}_,.|/\\:;"']+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!norm) return null;
    const lookup = (k) => MEDIA_SCAN_LANGUAGE_MAP[k] || MEDIA_SCAN_NATIVE_NAMES[k] || null;
    // Whole title is exactly a name/code ("Lombard", "ben")
    if (lookup(norm)) return lookup(norm);
    // Longest phrase first ("central kurdish", "haitian creole"), then single words.
    // Single words shorter than 4 letters are ignored here: "may", "sin", "per"... are
    // ISO codes but also ordinary words, so they are only trusted when the title is just that.
    const words = norm.split(' ');
    for (let n = Math.min(3, words.length); n >= 1; n--) {
        for (let i = 0; i + n <= words.length; i++) {
            const phrase = words.slice(i, i + n).join(' ');
            if (n === 1 && phrase.length < 4) continue;
            const hit = lookup(phrase);
            if (hit) return hit;
        }
    }
    return null;
}

// ---------- Matroska (MKV) header reader ----------
// ffmpeg.wasm 4.3 ignores the LanguageIETF element, so a track tagged with a language that
// has no ISO 639-2 code (Lombard "lmo", Dari "prs", Central Kurdish "ckb", Konkani "gom",
// BCP-47 tags like "zh-Hant", ...) shows no language in its log and became "Unknown".
// Here the Tracks element is read straight from the file header bytes instead.
function mediaScanParseMkvTracks(u8) {
    try {
        if (!u8 || u8.length < 64 || u8[0] !== 0x1A || u8[1] !== 0x45 || u8[2] !== 0xDF || u8[3] !== 0xA3) return null;
        const readId = (pos) => {
            const b = u8[pos]; let len = 1, mask = 0x80;
            while (len <= 4 && !(b & mask)) { len++; mask >>= 1; }
            if (len > 4 || pos + len > u8.length) return null;
            let id = 0; for (let i = 0; i < len; i++) id = id * 256 + u8[pos + i];
            return { id, len };
        };
        const readSize = (pos) => {
            const b = u8[pos]; let len = 1, mask = 0x80;
            while (len <= 8 && !(b & mask)) { len++; mask >>= 1; }
            if (len > 8 || pos + len > u8.length) return null;
            let val = b & (mask - 1), allOnes = val === mask - 1;
            for (let i = 1; i < len; i++) { val = val * 256 + u8[pos + i]; if (u8[pos + i] !== 0xFF) allOnes = false; }
            return { size: allOnes ? -1 : val, len };
        };
        const readUint = (pos, size) => { let v = 0; for (let i = 0; i < size; i++) v = v * 256 + u8[pos + i]; return v; };
        const readStr = (pos, size) => {
            let end = pos + size; while (end > pos && u8[end - 1] === 0) end--;
            return new TextDecoder('utf-8').decode(u8.subarray(pos, end));
        };
        const ID_SEGMENT = 0x18538067, ID_TRACKS = 0x1654AE6B, ID_ENTRY = 0xAE, ID_CLUSTER = 0x1F43B675;

        // top level: EBML header, then Segment
        let pos = 0, segStart = -1;
        while (pos < u8.length) {
            const id = readId(pos); if (!id) return null;
            const sz = readSize(pos + id.len); if (!sz) return null;
            const dataPos = pos + id.len + sz.len;
            if (id.id === ID_SEGMENT) { segStart = dataPos; break; }
            if (sz.size < 0) return null;
            pos = dataPos + sz.size;
        }
        if (segStart < 0) return null;

        // inside Segment: skip children until Tracks
        pos = segStart;
        let tracksPos = -1, tracksEnd = -1;
        while (pos < u8.length) {
            const id = readId(pos); if (!id) break;
            const sz = readSize(pos + id.len); if (!sz) break;
            const dataPos = pos + id.len + sz.len;
            if (id.id === ID_TRACKS) { tracksPos = dataPos; tracksEnd = sz.size < 0 ? u8.length : dataPos + sz.size; break; }
            if (id.id === ID_CLUSTER || sz.size < 0) break; // Tracks always comes before the clusters
            pos = dataPos + sz.size;
        }
        if (tracksPos < 0 || tracksEnd > u8.length) return null; // header not fully inside this chunk

        const out = { audio: [], subtitle: [], video: [] };
        pos = tracksPos;
        while (pos < tracksEnd) {
            const id = readId(pos); if (!id) break;
            const sz = readSize(pos + id.len); if (!sz || sz.size < 0) break;
            const dataPos = pos + id.len + sz.len, dataEnd = dataPos + sz.size;
            if (id.id === ID_ENTRY) {
                const tr = { type: 0, lang: '', ietf: '', name: '' };
                let q = dataPos;
                while (q < dataEnd) {
                    const cid = readId(q); if (!cid) break;
                    const csz = readSize(q + cid.len); if (!csz || csz.size < 0) break;
                    const cd = q + cid.len + csz.len;
                    if (cid.id === 0x83) tr.type = readUint(cd, csz.size);          // TrackType
                    else if (cid.id === 0x22B59C) tr.lang = readStr(cd, csz.size);  // Language
                    else if (cid.id === 0x22B59D) tr.ietf = readStr(cd, csz.size);  // LanguageIETF
                    else if (cid.id === 0x536E) tr.name = readStr(cd, csz.size);    // Name
                    q = cd + csz.size;
                }
                if (tr.type === 2) out.audio.push(tr);
                else if (tr.type === 17) out.subtitle.push(tr);
                else if (tr.type === 1) out.video.push(tr);
            }
            pos = dataEnd;
        }
        return out;
    } catch (e) {
        return null;
    }
}

async function mediaScanEnsureFFmpeg(onProgress) {
    if (mediaScanFFmpegInstance) return mediaScanFFmpegInstance;
    if (mediaScanFFmpegLoadingPromise) return mediaScanFFmpegLoadingPromise;
    mediaScanFFmpegLoadingPromise = (async () => {
        if (!window.FFmpeg || !window.FFmpeg.createFFmpeg) {
            throw new Error('Scan engine could not load (check your internet connection).');
        }
        if (onProgress) onProgress('Loading scan engine...');
        const { createFFmpeg } = window.FFmpeg;
        const ffmpeg = createFFmpeg({
            log: false,
            corePath: 'https://unpkg.com/@ffmpeg/core@0.11.0/dist/ffmpeg-core.js'
        });
        await ffmpeg.load();
        mediaScanFFmpegInstance = ffmpeg;
        return ffmpeg;
    })();
    return mediaScanFFmpegLoadingPromise;
}

function mediaScanParseStreamLogs(lines, mkvInfo) {
    // Set-er bodole array byabohar kora hocche - eki language-er duita/tinta
    // alada audio (ba subtitle) track thakle age Set duplicate-gulo shoriye
    // dito, tai ekta-i "Spanish" dekhato - ekhon file-e joto-bar shei bhasha-r
    // track ache thik totobar-i dekhabe (jemon 2 ta Spanish track thakle
    // "Spanish, Spanish").
    const audio = [];
    const subtitle = [];
    const streamRe = /Stream #\d+:\d+(?:\[[^\]]*\])?(?:\(([^)]+)\))?:\s*(Audio|Subtitle)/i;
    const metaLangRe = /^\s*language(-ietf)?\s*:\s*(\S+)/i;
    const metaTitleRe = /^\s*title\s*:\s*(.+?)\s*$/i;
    // মিলবে "es-LA", "pt-BR", "zh-TW" ইত্যাদি — কিন্তু কোয়ালিটি/কোডেক টোকেন
    // (যেমন "5.1", "AAC-LC") ভুলভাবে ধরা এড়াতে দ্বিতীয় অংশটাও letters-only রাখা হলো।
    const localeTokenRe = /\b([a-z]{2,3}-[a-z]{2,4})\b/gi;

    const audioTracks = [];
    const subtitleTracks = [];
    let current = null; // { kind, code (generic 639-2/639-1), ietf, title }
    const unresolved = []; // tracks that are still "Unknown" (shown to the admin for debugging)

    function flush() {
        if (!current) return;
        (current.kind === 'audio' ? audioTracks : subtitleTracks).push(current);
        current = null;
    }

    lines.forEach(line => {
        const m = line.match(streamRe);
        if (m) {
            flush();
            const codeRaw = (m[1] || '').toLowerCase().trim();
            current = {
                kind: m[2].toLowerCase(),
                // "und" (undefined) age null kore bad deya hoto, fole ei track-er
                // baseName ber kora jeto na ar resolveTrack() null return korto -
                // track-ta "Unknown" dekhanor bodole ekdom baad porto. Ekhon "und"
                // rekhe deya hocche, jate MEDIA_SCAN_LANGUAGE_MAP-er und -> "Unknown"
                // entry-i thik moto match hoy.
                code: codeRaw || null,
                ietf: null,
                title: null
            };
            return;
        }
        if (!current) return;
        const lm = line.match(metaLangRe);
        if (lm) {
            const isIetf = !!lm[1];
            const val = (lm[2] || '').toLowerCase().trim();
            if (val) {
                if (isIetf) current.ietf = val;
                else if (!current.code) current.code = val;
            }
            return;
        }
        const tm = line.match(metaTitleRe);
        if (tm) current.title = tm[1];
    });
    flush();

    // Fill in what ffmpeg.wasm could not read (LanguageIETF / Name) from the MKV header.
    // Only applied when both sides list the same number of tracks, so a mismatch can never
    // put a language on the wrong track.
    function applyMkv(list, mk) {
        if (!mk || mk.length !== list.length) return;
        list.forEach((t, i) => {
            const m = mk[i];
            const ietf = (m.ietf || '').toLowerCase().trim();
            const lang = (m.lang || '').toLowerCase().trim();
            if (ietf && ietf !== 'und') t.ietf = ietf;
            else if ((!t.code || t.code === 'und') && lang && lang !== 'und') t.code = lang;
            if (!t.title && m.name) t.title = m.name;
        });
    }
    if (mkvInfo) {
        applyMkv(audioTracks, mkvInfo.audio);
        applyMkv(subtitleTracks, mkvInfo.subtitle);
    }

    // FFmpeg- demuxerএর demuxer আসলে Matroska-র নতুন LanguageIETF element পার্সই করে না
    // (এটা FFmpeg-এর নিজেরই একটা known limitation, ffmpeg.wasm-এর সীমাবদ্ধতা না) -
    // তাই es-LA/es-ES/pt-BR-এর মতো regional কোড কখনোই "language" মেটাডেটা লাইনে
    // আসে না। বাস্তব ফাইলে দেখা গেছে regional তথ্যটা track "title"-এ থাকে, তবে
    // hyphenated code হিসেবে না - সাধারণ বর্ণনামূলক শব্দ হিসেবে (title="Latin American",
    // "Spain", "Brazil", "Simplified"...)। তাই দুই ধাপে চেষ্টা করা হচ্ছে:
    // ১) title-এ সরাসরি hyphenated locale code (es-LA) থাকলে সেটা, ২) না থাকলে
    // base language + title-এর qualifier শব্দ মিলিয়ে regional label বানানো।
    function resolveTrackBase(t) {
        // t.ietf/t.code dutoi null hote pare jodi track-e kono "language:"
        // metadata line-i na thake (FFmpeg log-e "und" likhe-o na, kichu-i na) -
        // agey ei obosthay resolveTrack() null return korto, fole track-ta
        // "Unknown" hishebe dekhanor bodole puropuri skip hoye jeto. Tai
        // language ekdom na paile default "Unknown"-e fallback kora hocche.
        // 1) ietf (full BCP-47 tag) 2) plain code  3) language named in the track title
        let baseName = mediaScanGuessLanguageFromToken(t.ietf)
            || mediaScanGuessLanguageFromToken(t.code)
            || mediaScanGuessLanguageFromTitle(t.title)
            || 'Unknown';
        if (baseName === 'Unknown') {
            unresolved.push({ kind: t.kind, code: t.code || '', ietf: t.ietf || '', title: t.title || '' });
        }
        if (t.title) {
            const matches = t.title.match(localeTokenRe);
            if (matches) {
                for (const tok of matches) {
                    const name = mediaScanGuessLanguageFromToken(tok);
                    if (name) return name;
                }
            }
            const regional = mediaScanResolveRegionalFromTitle(baseName, t.title);
            if (regional) return regional;
        }
        return baseName;
    }

    // Track name (title) jeta ache, sheta-i dekhano hoy:
    // - title shuru hoy ভাষার নাম দিয়ে (যেমন "English [SDH]") -> title-i হুবহু
    // - title ভাষার নামের সমান বা regional label আগেই হয়েছে -> ভাষার নামই
    // - onno title (যেমন "Commentary") -> "English (Commentary)"
    function resolveTrack(t) {
        const name = resolveTrackBase(t);
        const title = t.title ? String(t.title).trim() : '';
        if (!title || !name || name === 'Unknown') return name;
        if (name.includes('(') || name.includes('[')) return name;
        const lowerTitle = title.toLowerCase();
        const lowerName = name.toLowerCase();
        if (lowerTitle === lowerName) return name;
        if (lowerTitle.startsWith(lowerName)) return title;
        return name + ' (' + title + ')';
    }

    audioTracks.forEach(t => { const n = resolveTrack(t); if (n) audio.push(n); });
    subtitleTracks.forEach(t => { const n = resolveTrack(t); if (n) subtitle.push(n); });

    return { audio, subtitle, unresolved };
}

// ffmpeg.wasm's own fetchFile() reads the whole file through the old
// FileReader API. On big movie files (or low-memory/mobile browsers) that
// read can silently fail with "File could not be read! Code=0" - FileReader
// throws a generic error with no real error code when it can't allocate the
// buffer. Reading the Blob natively via .arrayBuffer() uses the browser's
// streaming Blob pipeline instead and is far less likely to fail, and when
// it does fail it throws a real, more descriptive error.
async function mediaScanReadFileAsUint8Array(blob) {
    try {
        const buf = await blob.arrayBuffer();
        return new Uint8Array(buf);
    } catch (e) {
        throw new Error('Could not load the file into memory. It may be too large for in-browser scanning, or your browser/device ran out of memory. Try a smaller file, close other tabs, or scan from a desktop browser.');
    }
}

// Audio/subtitle track info lives in the container's header (EBML/Tracks
// element for MKV, moov atom for MP4) which sits at or near the start of the
// file - ffmpeg never needs to touch the actual video payload to list
// streams. So instead of loading the whole (possibly multi-GB) file into
// memory, we only read a leading chunk. This uses a tiny, fixed amount of
// memory no matter how large the source file is, which is what was actually
// causing "Could not load the file into memory" on big files. If nothing
// turns up in the first chunk (rare - e.g. unusually large embedded
// attachments/chapters before the Tracks element) we retry once with a
// bigger chunk before giving up.
const MEDIA_SCAN_CHUNK_BYTES = [64 * 1024 * 1024, 300 * 1024 * 1024]; // 64MB, then 300MB

// "-i file" (output ছাড়া) দিলে ffmpeg ইনপুটের সব স্ট্রিম ইনফো প্রিন্ট করা শেষ করেই এই
// লাইনটা দিয়ে error করে - মানে এই লাইনটা এলে বোঝা যায় হেডার সম্পূর্ণ পার্স হয়েছে,
// মাঝপথে কাটা পড়েনি।
const MEDIA_SCAN_HEADER_COMPLETE_RE = /at least one output file must be specified/i;

function mediaScanHeaderFullyParsed(logLines) {
    return logLines.some(l => MEDIA_SCAN_HEADER_COMPLETE_RE.test(l));
}

async function mediaScanProbeVideoFile(file, onProgress) {
    const ffmpeg = await mediaScanEnsureFFmpeg(onProgress);
    const extMatch = file.name.match(/\.[a-zA-Z0-9]+$/);
    const safeName = 'probe_input' + (extMatch ? extMatch[0] : '.mkv');

    let bestResult = { audio: [], subtitle: [], unresolved: [] };

    for (let i = 0; i < MEDIA_SCAN_CHUNK_BYTES.length; i++) {
        const chunkBytes = MEDIA_SCAN_CHUNK_BYTES[i];
        const probeBlob = file.size > chunkBytes ? file.slice(0, chunkBytes) : file;

        if (onProgress) onProgress(i === 0 ? 'Reading file header into scanner...' : 'Header not found yet — reading a larger chunk...');

        const logLines = [];
        ffmpeg.setLogger(({ message }) => { if (message) logLines.push(message); });

        const probeBytes = await mediaScanReadFileAsUint8Array(probeBlob);
        ffmpeg.FS('writeFile', safeName, probeBytes);

        if (onProgress) onProgress('Detecting audio & subtitle tracks...');
        try {
            await ffmpeg.run('-hide_banner', '-i', safeName);
        } catch (e) {
            // এখানে কোনো output file দেওয়া হয়নি বলে (এবং chunk-এ ফাইল কাটা থাকায়) ffmpeg error দেবে -
            // এটাই expected, কারণ error দেওয়ার আগেই স্ট্রিম ইনফো লগ হয়ে যায়।
        }
        try { ffmpeg.FS('unlink', safeName); } catch (e) {}

        const mkvInfo = /\.mkv$/i.test(file.name) ? mediaScanParseMkvTracks(probeBytes) : null;
        const result = mediaScanParseStreamLogs(logLines, mkvInfo);
        const foundSomething = result.audio.length > 0 || result.subtitle.length > 0;
        if (foundSomething) bestResult = result; // partial হলেও এখন পর্যন্ত পাওয়া সেরা ফলাফল রাখা হচ্ছে

        // শুধু "কিছু একটা পাওয়া গেছে" দেখেই থেমে যাওয়া যাবে না - বড় ফাইলে ছোট chunk-এ
        // audio ট্র্যাকগুলো পাওয়ার পরপরই chunk শেষ হয়ে যেতে পারে, তখন পরের subtitle
        // ট্র্যাকগুলো এখনও না-পড়া অবস্থায় থেকে যায় (ffmpeg header সম্পূর্ণ পড়ার আগেই
        // চাঙ্ক ফুরিয়ে যায় বলে ভিন্ন error দেয়) - ফলে সেই ফাইলের কিছু ভাষা মিস হয়ে
        // যেত, যদিও merge history-তে সেটাকে "সম্পূর্ণ স্ক্যান" ধরে নেওয়া হতো। তাই এখন
        // হেডার পুরোপুরি পার্স হয়েছে এটা নিশ্চিত না হলে (headerComplete) থামা হয় না -
        // পুরো ফাইল পড়া হয়ে গেলে বা এটাই শেষ/বড় chunk হলে যা পাওয়া গেছে তাই ফাইনাল।
        const headerComplete = mediaScanHeaderFullyParsed(logLines);
        if ((foundSomething && headerComplete) || probeBlob === file || i === MEDIA_SCAN_CHUNK_BYTES.length - 1) {
            return foundSomething ? result : bestResult;
        }
    }
    return bestResult;
}

function mediaScanFormatList(list) {
    const clean = list.filter(Boolean);
    if (clean.length === 0) return '';
    return `(${clean.length})- ${clean.join(', ')}`;
}

// অ্যাডমিন যদি পেজ রিফ্রেশ না করে একের পর এক একাধিক ফাইল (যেমন: আলাদা আলাদা সিজন)
// স্ক্যান করে, তাহলে প্রতিটা স্ক্যানের audio/subtitle রেজাল্ট এখানে জমা থাকে। নতুন
// স্ক্যান হলে আগের ফলাফল মুছে না গিয়ে সব স্ক্যানের ইউনিক ভাষাগুলো একসাথে মার্জ হয়ে
// Audio/Subtitles ফিল্ডে বসে - যে ভাষাগুলো সবগুলো ফাইলে নেই (কোনো একটাতে/কয়েকটাতে
// আছে), সেগুলোর পাশে কোন স্ক্যান নাম্বারে পাওয়া গেছে সেটা "(S01,02 Only)" স্টাইলে
// ট্যাগ হয়ে বাকি ভাষাগুলোর সাথেই বসে যায়। resetAdminForm() / নতুন এডিট ওপেন করলে
// এই হিস্ট্রি খালি হয়ে যায়, যাতে ভিন্ন ভিন্ন কনটেন্টের স্ক্যান একসাথে মিশে না যায়।
let mediaScanHistory = [];

// Progress bar shudhu scan-er shomoy dekhay; scan shesh hole ba form reset hole lukiye debe
function mediaScanHideProgress() {
    const wrap = document.getElementById('adminMediaScanProgress');
    const fill = document.getElementById('adminMediaScanFill');
    const text = document.getElementById('adminMediaScanPct');
    if (wrap) wrap.style.display = 'none';
    if (fill) fill.style.width = '0%';
    if (text) text.textContent = '';
}

function mediaScanResetHistory() {
    mediaScanHistory = [];
    mediaScanHideProgress();
}

// কতগুলো ফাইল স্ক্যান করা হবে তার কোনো লিমিট নেই (২টা সিজন না, ২০+ সিজন প্যাকও
// হতে পারে) - তাই এখানে "S01,02" স্টাইলে ফিক্সড ফরম্যাটের বদলে "/" দিয়ে জোড়া লাগানো
// প্লেইন নাম্বার ব্যবহার করা হয় (যেমন: 12/20/21/27)। স্ক্যান সংখ্যা বেশি হয়ে গেলে
// ট্যাগ যেন বিশাল লম্বা না হয়ে যায়, তাই MEDIA_SCAN_TAG_MAX_SHOWN-এর বেশি হলে বাকিগুলো
// ".." দিয়ে সংক্ষেপ করে দেখানো হয়।
const MEDIA_SCAN_TAG_MAX_SHOWN = 4;

function mediaScanFormatScanTag(scanNums) {
    const sorted = Array.from(scanNums).sort((a, b) => a - b);
    const shown = sorted.slice(0, MEDIA_SCAN_TAG_MAX_SHOWN).map(n => String(n).padStart(2, '0'));
    const truncated = sorted.length > MEDIA_SCAN_TAG_MAX_SHOWN ? '..' : '';
    return `(${shown.join('/')}${truncated} Only)`;
}

// একাধিক স্ক্যানের ফলাফল মিলিয়ে একটাই লিস্ট বানায়। এখন প্রতিটা স্ক্যানে একই ভাষার
// কয়টা করে track পাওয়া গেছে সেটাও (multiset হিসেবে) গোনা হয় - যেমন এক ফাইলে ২টা
// Spanish track থাকলে ফলাফলে "Spanish, Spanish" দুটোই থাকবে, একটায় মিশে যাবে না।
// প্রতিটা occurrence (১ম Spanish, ২য় Spanish...) আলাদাভাবে চেক হয় - সব স্ক্যানে ওই
// occurrence-count থাকলে ট্যাগ ছাড়া বসে, নাহলে যে স্ক্যানগুলোতে আছে তাদের "Only"
// ট্যাগ নিয়ে বসে। প্রথমবার যে ক্রমে ভাষাগুলো পাওয়া গেছে সেই ক্রমই বজায় থাকে।
function mediaScanMergeHistory(historyKey) {
    const totalScans = mediaScanHistory.length;
    if (totalScans === 0) return { labels: [], count: 0, commonCount: 0 };

    // Movie hole: ekadhik video scan korle (ekta movie-r ekadhik file) sob audio/subtitle
    // ek-i set-e mile jabe - kono "(S01 Only)" tag ba duplicate thakbe na
    if (adminTmdbType === 'movie') {
        // Ekta file-e ekই naam-er ekadhik track thakle (jemon 2-3 ta English) sob-gulo-i dekhabe.
        // Ekadhik file scan-e file-gulo-r moddhe sorbochcho count-ta-i nebe (jate duibar jog na hoy).
        const maxCount = new Map();
        const order = [];
        mediaScanHistory.forEach(scan => {
            const local = new Map();
            (scan[historyKey] || []).forEach(item => local.set(item, (local.get(item) || 0) + 1));
            local.forEach((c, item) => {
                if (!maxCount.has(item)) { order.push(item); maxCount.set(item, c); }
                else maxCount.set(item, Math.max(maxCount.get(item), c));
            });
        });
        const labels = [];
        order.forEach(item => { for (let k = 0; k < maxCount.get(item); k++) labels.push(item); });
        return { labels, count: labels.length, commonCount: labels.length };
    }

    const order = []; // item naam-gulo prothom dekha jawar order-e
    const countsByItem = new Map(); // item -> [scan1-count, scan2-count, ...]
    mediaScanHistory.forEach((scan, idx) => {
        (scan[historyKey] || []).forEach(item => {
            if (!countsByItem.has(item)) { countsByItem.set(item, new Array(totalScans).fill(0)); order.push(item); }
            countsByItem.get(item)[idx]++;
        });
    });

    let commonCount = 0;
    const labels = [];
    order.forEach(item => {
        const counts = countsByItem.get(item);
        const maxCount = Math.max(...counts);
        for (let k = 1; k <= maxCount; k++) {
            const scansWithK = [];
            for (let s = 0; s < totalScans; s++) { if (counts[s] >= k) scansWithK.push(s + 1); }
            if (scansWithK.length === totalScans) {
                commonCount++;
                labels.push(item);
            } else {
                labels.push(`${item} ${mediaScanFormatScanTag(new Set(scansWithK))}`);
            }
        }
    });

    return { labels, count: labels.length, commonCount };
}

function mediaScanFormatMergedList(historyKey) {
    const { labels, count, commonCount } = mediaScanMergeHistory(historyKey);
    if (labels.length === 0) return '';
    // সব স্ক্যানে যদি কোনো অমিল না থাকে (সবগুলো ভাষাই সব ফাইলে কমন), তাহলে আগের
    // মতোই সাধারণ "(count)-" ফরম্যাট দেখাবে। "total/common" রেশিও শুধু তখনই দেখাবে
    // যখন সত্যিই কোনো ভাষা এক বা কয়েকটা ফাইলে "Only" ট্যাগ নিয়ে আলাদা পড়ে আছে।
    if (count === commonCount) return `(${count})- ${labels.join(', ')}`;
    return `(${count}/${commonCount})- ${labels.join(', ')}`;
}

// Ekadhik file scan-er progress: kotogulo file-er moddhe kotota shesh hoyeche
let mediaScanBatch = { index: 0, total: 1 };

// Scan-er stage onujayi (0-1) progress. Shob file mile overall % dekhay
function setMediaScanPercent(stageFrac) {
    const wrap = document.getElementById('adminMediaScanProgress');
    const fill = document.getElementById('adminMediaScanFill');
    const text = document.getElementById('adminMediaScanPct');
    if (!wrap || !fill || !text) return;
    const total = Math.max(1, mediaScanBatch.total || 1);
    const overall = Math.min(100, Math.max(0, ((mediaScanBatch.index + stageFrac) / total) * 100));
    wrap.style.display = 'block';
    fill.style.width = overall.toFixed(1) + '%';
    text.textContent = Math.round(overall) + '%';
}

function mediaScanStageFraction(msg) {
    const m = String(msg || '');
    if (/Loading scan engine/i.test(m)) return 0.05;
    if (/Reading file header/i.test(m)) return 0.2;
    if (/Header not found/i.test(m)) return 0.45;
    if (/Detecting/i.test(m)) return 0.85;
    if (/Starting scan/i.test(m)) return 0.02;
    return 0.1;
}

async function handleMediaScanFile(file) {
    const statusEl = document.getElementById('adminMediaScanStatus');
    const resultEl = document.getElementById('adminMediaScanResult');
    if (resultEl) { resultEl.style.display = 'none'; resultEl.innerHTML = ''; }

    const setStatus = (msg, mode) => {
        if (!statusEl) return;
        statusEl.textContent = msg || '';
        statusEl.className = 'admin-media-scan-status' + (mode ? ' admin-media-scan-' + mode : '');
    };

    const isSupported = /\.(mkv|mp4)$/i.test(file.name);
    if (!isSupported) {
        setStatus('Only .mkv or .mp4 files are supported for scanning.', 'error');
        return;
    }

    const bigFileWarnBytes = 2 * 1024 * 1024 * 1024;
    if (file.size > bigFileWarnBytes) {
        setStatus(`Large file (${(file.size / (1024 * 1024 * 1024)).toFixed(2)}GB) — scanning just the file header, this should still be quick...`);
    } else {
        setStatus('Starting scan...');
    }

    const progressStatus = (msg) => { setStatus(msg); setMediaScanPercent(mediaScanStageFraction(msg)); };

    try {
        const result = await mediaScanProbeVideoFile(file, progressStatus);

        if (result.audio.length === 0 && result.subtitle.length === 0) {
            setStatus('No audio or subtitle language tags were detected in this file.', 'error');
            return;
        }

        // এই ফাইলের রেজাল্ট আগের স্ক্যানগুলোর সাথে যোগ হলো (ওভাররাইট না করে) -
        // পেজ রিফ্রেশ না করা পর্যন্ত এই হিস্ট্রি জমা থাকতে থাকবে।
        mediaScanHistory.push({ audio: result.audio, subtitle: result.subtitle });

        const audioStr = mediaScanFormatMergedList('audio');
        const subStr = mediaScanFormatMergedList('subtitle');

        const audioInput = document.getElementById('adminAudio');
        const subInput = document.getElementById('adminSubtitles');
        if (audioStr && audioInput) audioInput.value = audioStr;
        if (subStr && subInput) subInput.value = subStr;

        // Tracks still "Unknown": list their raw tag/title so the cause is visible
        // (and the missing code can be added to MEDIA_SCAN_LANGUAGE_MAP).
        const unresolved = result.unresolved || [];
        let unresolvedNote = '';
        if (unresolved.length) {
            console.warn('Media scan: tracks that could not be identified', unresolved);
            const shown = unresolved.slice(0, 8).map(u => {
                const raw = [u.ietf && ('ietf: ' + u.ietf), u.code && ('code: ' + u.code), u.title && ('title: ' + u.title)].filter(Boolean).join(', ') || 'no language tag, no title';
                return `${u.kind} (${raw})`;
            }).join(' | ');
            const more = unresolved.length > 8 ? ` ... +${unresolved.length - 8} more` : '';
            unresolvedNote = `<div class="admin-media-scan-pill" style="opacity:.75;font-size:11px;">${unresolved.length} track(s) still Unknown: ${escapeAttr(shown + more)}</div>`;
        }

        if (resultEl) {
            resultEl.style.display = 'grid';
            resultEl.innerHTML = `
                <div class="admin-media-scan-pill">${escapeAttr(audioStr || 'No audio tracks detected')}</div>
                <div class="admin-media-scan-pill">${escapeAttr(subStr || 'No subtitles detected')}</div>
                ${unresolvedNote}
            `;
        }

        const mergeNote = mediaScanHistory.length > 1 ? ` (merged from ${mediaScanHistory.length} files scanned)` : '';
        setStatus(`Scan complete — Audio and Subtitles fields updated${mergeNote}.`, 'ok');
        mediaScanHideProgress(); // scan shesh - % box lukiye dao
    } catch (err) {
        console.error('Media scan failed:', err);
        mediaScanHideProgress();
        setStatus('Scan failed: ' + (err && err.message ? err.message : 'unknown error'), 'error');
    }
}

// ---------- Title -> Search Name (বছর বাদ দিয়ে) ----------

function generateSearchNameFromTitle(title) {
    if (!title) return '';
    return title
        // "Inception (2010)" / "Fullmetal Alchemist (2009-10)" / "(2025–26)" -> year bad
        .replace(/\s*\(\s*\d{4}(?:\s*[-–]\s*\d{2,4})?\s*\)\s*$/, '')
        .replace(/\s+\d{4}(?:\s*[-–]\s*\d{2,4})?\s*$/, '')  // "Inception 2010" -> "Inception"
        .trim();
}

// ---------- Category management ----------

function getAllKnownCategories() {
    const set = new Set();
    if (Array.isArray(allMovies)) {
        allMovies.forEach(m => {
            const cats = Array.isArray(m.category) ? m.category : (m.category ? String(m.category).split('|') : []);
            cats.forEach(c => { const cc = c.trim(); if (cc && cc !== 'all') set.add(cc); });
        });
    }
    adminExtraCategories.forEach(c => set.add(c));
    return Array.from(set).sort();
}

function renderAdminCategoryBox() {
    const box = document.getElementById('adminCategoryBox');
    if (!box) return;
    box.innerHTML = '';
    const allCats = getAllKnownCategories();

    // Search (above the chips): matches "hindi", "hindi series" and "hindi-series"
    const searchEl = document.getElementById('adminCategorySearchInput');
    const metaEl = document.getElementById('adminCategorySearchMeta');
    const q = searchEl ? searchEl.value.trim().toLowerCase() : '';
    const cats = q
        ? allCats.filter(c => c.toLowerCase().includes(q) || c.toLowerCase().replace(/-/g, ' ').includes(q))
        : allCats;
    if (metaEl) {
        const picked = adminSelectedCategories ? adminSelectedCategories.size : 0;
        metaEl.textContent = allCats.length
            ? ((q ? cats.length + ' of ' + allCats.length + ' shown' : allCats.length + ' categories') + (picked ? '  |  ' + picked + ' selected' : ''))
            : '';
    }

    if (allCats.length === 0) {
        box.innerHTML = '<span style="color:#64748b;font-size:12px;">No categories yet — add one below.</span>';
        return;
    }

    if (cats.length === 0) {
        const msg = document.createElement('div');
        msg.className = 'admin-category-empty';
        msg.textContent = 'No category found for "' + searchEl.value.trim() + '". You can add it below.';
        box.appendChild(msg);
        return;
    }

    cats.forEach(cat => {
        const pill = document.createElement('div');
        pill.className = 'admin-category-pill' + (adminSelectedCategories.has(cat) ? ' selected' : '');

        const label = document.createElement('span');
        label.className = 'admin-category-pill-label';
        label.textContent = cat;
        label.title = cat;
        label.onclick = function() {
            if (adminSelectedCategories.has(cat)) adminSelectedCategories.delete(cat);
            else adminSelectedCategories.add(cat);
            renderAdminCategoryBox();
        };
        pill.appendChild(label);

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'admin-category-pill-icon';
        editBtn.title = 'Rename category';
        editBtn.textContent = '✏️';
        editBtn.onclick = function(e) { e.stopPropagation(); renameAdminCategory(cat); };
        pill.appendChild(editBtn);

        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'admin-category-pill-icon';
        deleteBtn.title = 'Delete category';
        deleteBtn.textContent = '✕';
        deleteBtn.onclick = function(e) { e.stopPropagation(); deleteAdminCategory(cat); };
        pill.appendChild(deleteBtn);

        box.appendChild(pill);
    });
}

function slugifyCategory(name) {
    return String(name).toLowerCase().trim().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-');
}

function addNewAdminCategory() {
    const input = document.getElementById('adminNewCategoryInput');
    if (!input) return;
    const raw = input.value.trim();
    if (!raw) return;
    const slug = normalizeCategorySlug(slugifyCategory(raw));
    if (!slug) return;
    adminExtraCategories.add(slug);
    adminSelectedCategories.add(slug);
    input.value = '';
    const catSearch = document.getElementById('adminCategorySearchInput');
    if (catSearch) catSearch.value = '';
    renderAdminCategoryBox();
    saveNewCategoryToDb(slug);
}

// একটা category-র নাম বদলালে সেটা যত movie-তে ব্যবহার হচ্ছে সব কটাতেই নতুন নাম বসে যাবে
async function renameAdminCategory(oldSlug) {
    const typed = await showPromptModal('Rename category "' + escapeHtml(oldSlug) + '" to:', oldSlug);
    if (typed === null) return;
    const newSlug = normalizeCategorySlug(slugifyCategory(typed));
    if (!newSlug) { showToast('❌ Category name is required', 'error'); return; }
    if (newSlug === oldSlug) return;

    const mergingIntoExisting = getAllKnownCategories().includes(newSlug);
    if (mergingIntoExisting) {
        const merge = await showConfirmModal(
            `"${escapeHtml(newSlug)}" already exists. Do you want to merge "${escapeHtml(oldSlug)}" into it? All movie tags will be updated.`,
            { confirmText: 'Merge', danger: false }
        );
        if (!merge) return;
    }

    const affectedMovies = (Array.isArray(allMovies) ? allMovies : []).filter(m => Array.isArray(m.category) && m.category.includes(oldSlug));
    const bannerLabel = categoryBannerLabels[oldSlug] || null;

    try {
        const { data: updRows, error: updErr } = await supabaseClient
            .from('categories').update({ slug: newSlug }).eq('slug', oldSlug).select();
        if (updErr && updErr.code !== '23505') throw updErr;
        if (!updRows || !updRows.length) {
            const { error: insErr } = await supabaseClient.from('categories').insert([{ slug: newSlug, banner_label: bannerLabel }]);
            if (insErr && insErr.code !== '23505') throw insErr;
        }

        await Promise.all(affectedMovies.map(async (m) => {
            const newCats = Array.from(new Set(m.category.map(c => c === oldSlug ? newSlug : c)));
            const { error } = await supabaseClient.from('movies').update({ category: newCats.join('|') }).eq('id', m.id);
            if (error) throw error;
            m.category = newCats;
        }));

        adminExtraCategories.delete(oldSlug);
        adminExtraCategories.add(newSlug);
        if (bannerLabel) {
            delete categoryBannerLabels[oldSlug];
            categoryBannerLabels[newSlug] = bannerLabel;
        }
        if (adminSelectedCategories.has(oldSlug)) {
            adminSelectedCategories.delete(oldSlug);
            adminSelectedCategories.add(newSlug);
        }

        renderAdminCategoryBox();
        refreshAdminCategoryBannerListIfVisible();
        showToast(`✅ Renamed "${oldSlug}" to "${newSlug}" (${affectedMovies.length} title(s) updated)`);
    } catch (err) {
        console.error('renameAdminCategory error:', err);
        showToast('❌ Rename failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
    }
}

// একটা category delete korle sheita je shob movie-te tag kora ache shekhan theke shudhu tag ta uthe jabe (movie delete hobe na)
async function deleteAdminCategory(slug) {
    const affectedMovies = (Array.isArray(allMovies) ? allMovies : []).filter(m => Array.isArray(m.category) && m.category.includes(slug));
    const warnMsg = affectedMovies.length
        ? `The "${escapeHtml(slug)}" category will be removed from ${affectedMovies.length} title(s) (titles are not deleted, only the category tag is removed). Continue?`
        : `Do you want to delete the "${escapeHtml(slug)}" category?`;
    const confirmed = await showConfirmModal(warnMsg, { confirmText: 'Delete', danger: true });
    if (!confirmed) return;

    // ভুলে delete হয়ে গেলে "Undo" দিয়ে ফিরিয়ে আনার জন্য, মুছে ফেলার আগে movie-গুলোর
    // আসল category লিস্ট আর banner text-এর একটা snapshot রেখে দাও
    const snapshot = affectedMovies.map(m => ({ id: m.id, category: m.category.slice() }));
    const bannerLabelSnapshot = categoryBannerLabels[slug] || null;

    try {
        const { error: delErr } = await supabaseClient.from('categories').delete().eq('slug', slug);
        if (delErr) throw delErr;

        await Promise.all(affectedMovies.map(async (m) => {
            const newCats = m.category.filter(c => c !== slug);
            const { error } = await supabaseClient.from('movies').update({ category: newCats.join('|') }).eq('id', m.id);
            if (error) throw error;
            m.category = newCats;
        }));

        adminExtraCategories.delete(slug);
        adminSelectedCategories.delete(slug);
        delete categoryBannerLabels[slug];

        renderAdminCategoryBox();
        refreshAdminCategoryBannerListIfVisible();
        showToast(`✅ "${slug}" category deleted`, null, {
            actionLabel: '↩ Undo',
            duration: 8000,
            onAction: () => undoDeleteAdminCategory(slug, snapshot, bannerLabelSnapshot)
        });
    } catch (err) {
        console.error('deleteAdminCategory error:', err);
        showToast('❌ Delete failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
    }
}

// "Undo" চাপলে category-টা আবার ফিরিয়ে আনো, আর যে movie-গুলো থেকে tag উঠে গিয়েছিল
// সেগুলোতেও আগের মতো tag আর banner text আবার বসিয়ে দাও
async function undoDeleteAdminCategory(slug, snapshot, bannerLabel) {
    try {
        const { error: insErr } = await supabaseClient.from('categories').insert([{ slug, banner_label: bannerLabel || null }]);
        if (insErr && insErr.code !== '23505') throw insErr;

        await Promise.all((snapshot || []).map(async (snap) => {
            const movie = (Array.isArray(allMovies) ? allMovies : []).find(m => m.id === snap.id);
            if (!movie) return;
            const { error } = await supabaseClient.from('movies').update({ category: snap.category.join('|') }).eq('id', snap.id);
            if (error) throw error;
            movie.category = snap.category.slice();
        }));

        adminExtraCategories.add(slug);
        if (bannerLabel) categoryBannerLabels[slug] = bannerLabel;
        renderAdminCategoryBox();
        refreshAdminCategoryBannerListIfVisible();
        showToast(`✅ "${slug}" category restored`);
    } catch (err) {
        console.error('undoDeleteAdminCategory error:', err);
        showToast('❌ Undo failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
    }
}

// Navigation ট্যাব খোলা থাকলে category banner list-টাও সাথে সাথে refresh kore dao
function refreshAdminCategoryBannerListIfVisible() {
    const list = document.getElementById('adminCategoryBannerList');
    if (!list) return;
    const searchInput = document.getElementById('adminCategoryBannerSearchInput');
    renderAdminCategoryBannerList(searchInput ? searchInput.value.trim() : '');
}

// ---------- Category banner text (Navigation ট্যাব থেকে সব category-র জন্য আলাদা notice-banner লেখা) ----------

function renderAdminCategoryBannerList(filter) {
    const container = document.getElementById('adminCategoryBannerList');
    if (!container) return;
    container.innerHTML = '';

    const q = (filter || '').toLowerCase().trim();
    const cats = getAllKnownCategories().filter(c => !q || c.toLowerCase().includes(q));

    if (!cats.length) {
        container.innerHTML = '<div class="admin-db-empty">No categories found.</div>';
        return;
    }

    cats.forEach(cat => {
        const card = document.createElement('div');
        card.className = 'admin-db-card admin-banner-card';
        card.innerHTML = `
            <div class="admin-db-info">
                <div class="admin-db-title">${escapeHtml(cat)}</div>
                <div class="admin-banner-fields">
                    <input type="text" class="admin-banner-label-input admin-category-banner-input" placeholder="Custom banner text for this category (optional)" value="${escapeAttr(categoryBannerLabels[cat] || '')}">
                </div>
            </div>
            <div class="admin-db-actions">
                <span class="admin-mini-btn admin-banner-save-btn admin-banner-autosave-status" aria-live="polite">Saved</span>
            </div>
        `;
        const input = card.querySelector('.admin-category-banner-input');
        const statusEl = card.querySelector('.admin-banner-autosave-status');

        const doSave = () => {
            statusEl.disabled = true;
            statusEl.textContent = 'Saving...';
            saveCategoryBannerLabel(cat, input.value, statusEl);
        };
        input.addEventListener('input', debounce(doSave, 800));
        statusEl.style.cursor = 'pointer';
        statusEl.addEventListener('click', () => { if (statusEl.textContent.includes('Retry')) doSave(); });

        container.appendChild(card);
    });
}

async function saveCategoryBannerLabel(slug, label, btn) {
    const trimmed = (label || '').trim();
    try {
        // age .update().select() diye check kora hoto row update hoyeche kina,
        // kintu Supabase RLS-e SELECT policy na thakle update shofol holeo
        // .select() khali data ferot dey — takei "row nai" bhebe upore insert
        // try kora hoto, ar shei insert duplicate-key (23505) e giye chup-chap
        // "Saved" dekhiye ditho, othocho আসল data DB-te save-i hoyni.
        // Tai এখন { count: 'exact' } diye সরাসরি koyta row update holo seta
        // dhore, SELECT policy-r upor nirbhor kori na.
        const { error: updErr, count } = await supabaseClient
            .from('categories')
            .update({ banner_label: trimmed || null }, { count: 'exact' })
            .eq('slug', slug);
        if (updErr) throw updErr;

        if (!count) {
            const { error: insErr } = await supabaseClient
                .from('categories')
                .insert([{ slug: slug, banner_label: trimmed || null }]);
            if (insErr) {
                if (insErr.code === '23505') {
                    // Row already ache, tao update-e 0 count — mane row update
                    // korar RLS policy nai (SELECT policy thakleo UPDATE policy alada)
                    throw new Error('Row exists but the update did not apply — please check the UPDATE policy on the "categories" table in Supabase (RLS)');
                }
                throw insErr;
            }
        }

        if (trimmed) categoryBannerLabels[slug] = trimmed;
        else delete categoryBannerLabels[slug];
        adminExtraCategories.add(slug);

        // Ei muhurte user jodi ei category-r page-e already thake, tahole
        // admin panel bondho na kore-o notice banner-er lekha shathe shathe update hobe
        const activeCategory = document.body.getAttribute('data-category');
        if (activeCategory && activeCategory.toLowerCase() === String(slug).toLowerCase()) {
            updateNoticeBannerText(activeCategory);
        }

        if (btn) { btn.disabled = false; btn.textContent = 'Saved'; }
    } catch (err) {
        console.error('saveCategoryBannerLabel error:', err);
        if (btn) { btn.disabled = false; btn.textContent = '⚠️ Retry'; }
        showToast('❌ Save failed: ' + (err && err.message ? err.message : 'Unknown error') + ' — please check the RLS (Row Level Security) UPDATE policy on the "categories" table in Supabase', 'error');
    }
}

// ---------- TMDB Type / Poster mode toggles ----------

function selectTmdbType(value) {
    adminTmdbType = value;
    document.querySelectorAll('#adminTmdbTypeGroup .admin-toggle-btn').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-value') === value);
    });
    const movieField = document.getElementById('adminMovieLinksField');
    const seasonsField = document.getElementById('adminSeasonsField');
    if (movieField) movieField.style.display = value === 'movie' ? 'flex' : 'none';
    if (seasonsField) seasonsField.style.display = value === 'tv' ? 'flex' : 'none';

    const seasonTrailersField = document.getElementById('adminSeasonTrailersField');
    // Season Trailers box ar add content-e dekhano hoy na (purono data edit-e thakle save hoy, muche jay na)
    if (seasonTrailersField) seasonTrailersField.style.display = 'none';
}

function setPosterMode(mode) {
    adminPosterMode = mode;
    document.querySelectorAll('#adminPosterModeGroup .admin-toggle-btn').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-value') === mode);
    });
    const linkInput = document.getElementById('adminPosterLink');
    const fileInput = document.getElementById('adminPosterFile');
    if (linkInput) linkInput.style.display = mode === 'link' ? 'block' : 'none';
    if (fileInput) fileInput.style.display = mode === 'file' ? 'block' : 'none';
}

// "trailerEnabled" column Supabase-e na thakle save fail kore - shei khetre
// admin-ke bujhiye dawar moto ekta clear message ber kore.
function friendlyTrailerToggleError(err) {
    const msg = (err && err.message) ? err.message : '';
    if (/trailerEnabled/i.test(msg)) {
        return 'The "trailerEnabled" column does not exist in Supabase. In Supabase → SQL Editor, run this once: ALTER TABLE movies ADD COLUMN IF NOT EXISTS "trailerEnabled" boolean DEFAULT true;';
    }
    return msg || 'Unknown error';
}

function updateAdminPosterPreview() {
    const linkInput = document.getElementById('adminPosterLink');
    const prev = document.getElementById('adminPosterPreview');
    const wrap = document.getElementById('adminPosterPreviewWrap');
    if (!linkInput || !prev || !wrap) return;
    // Field khali thakleo, jodi eta auto TMDB poster hidden thaka ekta edit hoy,
    // taholeo original poster-tar preview thumbnail dekhano hoy (link text chara).
    const link = linkInput.value.trim() || adminOriginalPosterUrl || '';
    if (link) {
        prev.src = upgradePosterQuality(link);
        wrap.style.display = 'block';
    } else {
        wrap.style.display = 'none';
    }
}

// ---------- Movie download link rows ----------

// ---------- Movie download link rows ----------

// Link row-er file type (ZIP / MKV / MP4 / RAR). Purono record-e type field na thakle
// link/label theke detect kora hoy, na paile ZIP.
const LINK_FILE_TYPES = ['zip', 'mkv', 'mp4', 'rar'];

function detectLinkFileType(data) {
    const explicit = String((data && data.fileType) || '').toLowerCase();
    if (LINK_FILE_TYPES.includes(explicit)) return explicit;
    const text = (String((data && data.link) || '') + ' ' + String((data && data.label) || '')).toLowerCase();
    for (const t of ['mkv', 'mp4', 'rar']) {
        if (text.includes(t)) return t;
    }
    return 'zip';
}

// Movie ba season file-link row-er shared builder.
// Row: link | file type | quality | size | ZIP contents (zip hole-i dekhay) | remove
function buildLinkRowElement(data, options) {
    data = data || {};
    options = options || {};
    const row = document.createElement('div');
    row.className = 'admin-link-row admin-movie-link-row';
    const quality = data.quality || options.defaultQuality || '720p';
    const fileType = detectLinkFileType(data);

    row.innerHTML = `
        <input type="text" class="admin-link-url" placeholder="Download link" value="${escapeAttr(data.link)}">
        <select class="admin-link-filetype" title="File type">
            ${LINK_FILE_TYPES.map(t => `<option value="${t}"${fileType === t ? ' selected' : ''}>${t.toUpperCase()}</option>`).join('')}
        </select>
        <select class="admin-link-quality" title="Quality">
            <option value="720p"${quality === '720p' ? ' selected' : ''}>720p</option>
            <option value="1080p"${quality === '1080p' ? ' selected' : ''}>1080p</option>
        </select>
        <input type="text" class="admin-link-size" placeholder="${escapeAttr(options.sizePlaceholder || 'Size (e.g. 1.2GB)')}" value="${escapeAttr(data.size)}">
        <div class="admin-link-zip-cell">
            <button type="button" class="admin-zip-contents-btn" title="Choose a ZIP file to see what is inside">📦 Choose ZIP</button>
            <button type="button" class="admin-zip-row-clear" title="Clear saved ZIP list for this row" style="display:none;">${ZIP_TRASH_SVG}</button>
        </div>
        <button type="button" class="admin-row-remove-btn" onclick="this.closest('.admin-link-row').remove()">✕</button>
    `;

    const typeSel = row.querySelector('.admin-link-filetype');
    const zipBtn = row.querySelector('.admin-zip-contents-btn');
    const zipCell = row.querySelector('.admin-link-zip-cell');
    const syncZipUi = () => {
        const isZip = typeSel.value === 'zip' || isVideoRow(row);
        zipCell.style.display = isZip ? '' : 'none';
        // Type badle gele age-r listing (ZIP vs media) mile na gele clear
        const wantKind = isVideoRow(row) ? 'media' : 'zip';
        if (!isZip || (row._zipListing && (row._zipListing.kind || 'zip') !== wantKind)) row._zipListing = null;
        updateZipButtonText(row);
    };
    typeSel.addEventListener('change', syncZipUi);
    zipBtn.addEventListener('click', () => onZipContentsClick(row));
    row.querySelector('.admin-zip-row-clear').addEventListener('click', () => {
        removeScannedZip(row, '');
        showToast('ZIP list cleared. It will be removed from the database when you save with Update/Add Content.');
    });
    // Database-e age save kora ZIP file list thakle sheta load kore (abar zip bachhar lagbe na)
    if (Array.isArray(data.zipFiles) && data.zipFiles.length) {
        const files = data.zipFiles.map(f => ({ zip: f.zip || data.zipName || 'ZIP', name: f.name, size: Number(f.size) || 0, extras: !!f.extras }));
        row._zipListing = {
            kind: data.zipKind || 'zip',
            zipName: data.zipName || 'ZIP',
            zipSize: Number(data.zipSize) || 0,
            files,
            count: files.length,
            totalSize: files.reduce((sum, f) => sum + f.size, 0)
        };
    }
    syncZipUi();
    return row;
}

function addMovieLinkRow(data) {
    data = data || {};
    const list = document.getElementById('adminMovieLinksList');
    if (!list) return;
    // Purono record-e sudhu label text-e "720p"/"1080p" lekha thakto, kono
    // shara quality field chhilo na. Notun quality dropdown-e purono record
    // edit korte gele label theke quality auto-detect kore select kore dey,
    // notun row-e default 720p thake.
    const defaultQuality = (data.label && /1080p/i.test(data.label)) ? '1080p' : '720p';
    const row = buildLinkRowElement(data, { defaultQuality, sizePlaceholder: 'Size (e.g. 1.2GB)' });
    list.appendChild(row);
}

// ---------- Collect form data ----------

function collectMovieLinks() {
    const rows = document.querySelectorAll('#adminMovieLinksList .admin-link-row');
    const result = [];
    rows.forEach(row => {
        const link = row.querySelector('.admin-link-url').value.trim();
        if (!link) return;
        const size = row.querySelector('.admin-link-size').value.trim();
        const qualitySelect = row.querySelector('.admin-link-quality');
        const quality = qualitySelect ? qualitySelect.value : '720p';
        const typeSelect = row.querySelector('.admin-link-filetype');
        const fileType = typeSelect ? typeSelect.value : 'zip';

        const label = size ? `Download Link ${quality} [${size}]` : `Download Link ${quality}`;
        result.push({ label, link, size, quality, fileType, ...zipFieldsForRow(row) });
    });
    return result;
}

// ---------- TMDB Type Select Logic (Auto 720p Auto-fill) ----------

function selectTmdbType(value) {
    adminTmdbType = value;
    document.querySelectorAll('#adminTmdbTypeGroup .admin-toggle-btn').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-value') === value);
    });
    const movieField = document.getElementById('adminMovieLinksField');
    const seasonsField = document.getElementById('adminSeasonsField');
    if (movieField) movieField.style.display = value === 'movie' ? 'flex' : 'none';
    if (seasonsField) seasonsField.style.display = value === 'tv' ? 'flex' : 'none';

    const seasonTrailersField = document.getElementById('adminSeasonTrailersField');
    // Season Trailers box ar add content-e dekhano hoy na (purono data edit-e thakle save hoy, muche jay na)
    if (seasonTrailersField) seasonTrailersField.style.display = 'none';

    if (value === 'movie') {
        const list = document.getElementById('adminMovieLinksList');
        if (list && list.children.length === 0) {
            addMovieLinkRow();
        }
    } else if (value === 'tv') {
        // Series select korle sob-sheye ekta Season block thakbe (ekhon add na korleo)
        const seasonList = document.getElementById('adminSeasonsList');
        if (seasonList && seasonList.children.length === 0) addSeasonBlock();
    }
}

// ---------- Season blocks (TV) ----------

// Media (video) file-er naam theke episode range: "[S01 E01-03]" (season-er jonno)
function mediaEpisodeTagFromFiles(zipFiles, seasonNo) {
    const nums = [];
    let sn = Number(seasonNo) || 0;
    (Array.isArray(zipFiles) ? zipFiles : []).forEach(f => {
        const m = String(f.name || '').split('/').pop().match(/\bS(\d{1,2})\s*E(\d{1,3})/i);
        if (!m) return;
        if (!sn) sn = parseInt(m[1], 10);
        if (parseInt(m[1], 10) === sn) nums.push(parseInt(m[2], 10));
    });
    if (!nums.length) return '';
    const p = n => String(n).padStart(2, '0');
    const lo = Math.min(...nums), hi = Math.max(...nums);
    return `[S${p(sn)} E${p(lo)}${hi > lo ? '-' + p(hi) : ''}]`;
}

// Coming soon season-er status: add korar por 24 ghonta "Season N added", tarpor "Uploading"
const COMING_SOON_ADDED_WINDOW_MS = 24 * 60 * 60 * 1000;
function comingSoonStatusHTML(sec, idx) {
    // Coming soon season-er jaygay sob shomoy "Uploading" dekhabe
    return '<span class="uploading-badge"><span class="uploading-icon">⏳</span>Uploading</span>';
}

// Coming soon season-er label: "Season N {Coming Soon}" (Complete/quality ar thake na)
function comingSoonLabel(label, seasonNo) {
    const base = String(label || '')
        .replace(/\s*Complete\b.*$/i, '')
        .replace(/\s*\{[^}]*\}\s*$/, '')
        .replace(/\s*\[[^\]]*\]\s*$/, '')
        .trim() || `Season ${seasonNo}`;
    return `${base} {Coming Soon}`;
}

// Season remove korle; sob season chole gele abar ekta khali season block boshe (sob-sheye ekta thakbe)
function removeSeasonBlock(btn) {
    const block = btn && btn.closest('.admin-season-block');
    if (block) block.remove();
    const list = document.getElementById('adminSeasonsList');
    if (list && list.children.length === 0) addSeasonBlock();
}

function addSeasonBlock(data) {
    data = data || {};
    const list = document.getElementById('adminSeasonsList');
    if (!list) return;
    const block = document.createElement('div');
    block.className = 'admin-season-block';
    
    const defaultLabel = data.label || `Season ${list.children.length + 1} Complete`;
    
    block.innerHTML = `
        <div class="admin-season-header">
            <input type="text" class="admin-season-label" value="${escapeAttr(defaultLabel)}">
            <label class="admin-coming-soon-toggle" title="This season's files have not been uploaded yet">
                <input type="checkbox" class="admin-season-coming-soon"${data.comingSoon ? ' checked' : ''}>
                <span>Coming soon</span>
            </label>
            <button type="button" class="admin-row-remove-btn" onclick="removeSeasonBlock(this)">✕ Remove Season</button>
        </div>
        <input type="text" class="admin-season-coming-note" placeholder="Note (optional) e.g. Season 2 coming soon" value="${escapeAttr(data.comingSoonNote)}">
        <div class="admin-season-links"></div>
        <button type="button" class="admin-add-row-btn admin-add-season-link-btn">+ Add File Link</button>
    `;
    block.dataset.comingSince = data.comingSoonSince || '';
    block.dataset.comingDone = data.completedAt || '';
    list.appendChild(block);

    const linksContainer = block.querySelector('.admin-season-links');
    const addBtn = block.querySelector('.admin-add-season-link-btn');
    addBtn.addEventListener('click', () => addSeasonLinkRow(linksContainer));

    // Coming soon on hole file-link ar "+ Add File Link" lukiye dey; note-ta dekhay
    const comingCb = block.querySelector('.admin-season-coming-soon');
    const noteInput = block.querySelector('.admin-season-coming-note');
    const labelInput = block.querySelector('.admin-season-label');
    const syncComingSoon = (fromUser) => {
        const on = comingCb.checked;
        linksContainer.style.display = on ? 'none' : '';
        addBtn.style.display = on ? 'none' : '';
        noteInput.style.display = on ? '' : 'none';
        // Tick dile "{Coming Soon}" boshe; khule dile abar "Complete" label-e firbe
        if (fromUser && on) {
            block.dataset.comingSince = new Date().toISOString(); // notun "added" time
            block.dataset.comingDone = '';
            const idx = Array.from(list.children).indexOf(block) + 1;
            labelInput.value = comingSoonLabel(labelInput.value, idx);
        } else if (fromUser && !on) {
            block.dataset.comingDone = new Date().toISOString(); // "completed" time (1 din card-e dekhabe)
        }
        if (fromUser && !on && !/complete/i.test(labelInput.value)) {
            labelInput.value = `${labelInput.value.replace(/\s*\{Coming Soon\}\s*$/i, '').trim() || 'Season'} Complete`;
        }
    };
    comingCb.addEventListener('change', () => syncComingSoon(true));
    syncComingSoon(false);

    if (Array.isArray(data.items) && data.items.length > 0) {
        data.items.forEach(it => addSeasonLinkRow(linksContainer, it));
    } else {
        addSeasonLinkRow(linksContainer);
    }
}

function addSeasonLinkRow(container, data) {
    data = data || {};
    const row = buildLinkRowElement(data, { defaultQuality: '720p', sizePlaceholder: 'Size (e.g. 350MB)' });
    container.appendChild(row);
}

// ---------- ZIP contents (admin-e shudhu preview, DB-te save hoy na) ----------
// ZIP-er poro central directory (file list) browser-e shudhu header ta pore parse kora hoy,
// tai pura ZIP (3-4 GB-o) memory-te load hoy na. Ekta row-er jonno ekta ZIP.
function zipEntryKind(name) {
    const ext = String(name || '').split('.').pop().toLowerCase();
    if (['mkv', 'mp4', 'avi', 'mov', 'wmv', 'm4v', 'ts', 'webm', 'flv', 'mpg', 'mpeg'].includes(ext)) return 'video';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext)) return 'image';
    if (['txt', 'srt', 'ass', 'ssa', 'sub', 'vtt', 'nfo', 'md'].includes(ext)) return 'text';
    return 'other';
}

const ZIP_KIND_LABELS = { video: 'Video', image: 'Image', text: 'Text', other: 'Other' };

function formatZipBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '';
    const MB = 1024 * 1024, GB = MB * 1024;
    if (n >= GB) return (n / GB).toFixed(2) + ' GB';
    if (n >= MB) return (n / MB).toFixed(1) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
}

async function readZipCentralDirectory(file) {
    const size = file.size;
    if (!size || size < 22) throw new Error('File is too small to be a ZIP archive.');

    // End-of-central-directory record ekhon file-er shesh 64KB-er moddhe thake
    const tailLen = Math.min(size, 22 + 65535);
    const tail = new DataView(await file.slice(size - tailLen, size).arrayBuffer());
    let eocd = -1;
    for (let i = tail.byteLength - 22; i >= 0; i--) {
        if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a valid ZIP file (end record not found).');

    let entryCount = tail.getUint16(eocd + 10, true);
    let cdSize = tail.getUint32(eocd + 12, true);
    let cdOffset = tail.getUint32(eocd + 16, true);

    // ZIP64 (4GB-er boro archive) hole alada record theke sothik value neya
    if ((entryCount === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) && eocd >= 20 && tail.getUint32(eocd - 20, true) === 0x07064b50) {
        const z64Start = Number(tail.getBigUint64(eocd - 20 + 8, true));
        const rec = new DataView(await file.slice(z64Start, z64Start + 56).arrayBuffer());
        entryCount = Number(rec.getBigUint64(32, true));
        cdSize = Number(rec.getBigUint64(40, true));
        cdOffset = Number(rec.getBigUint64(48, true));
    }

    const cd = new DataView(await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
    const decoder = new TextDecoder('utf-8');
    const entries = [];
    let p = 0;
    while (p + 46 <= cd.byteLength && cd.getUint32(p, true) === 0x02014b50) {
        const method = cd.getUint16(p + 10, true);
        let compSize = cd.getUint32(p + 20, true);
        let uncompSize = cd.getUint32(p + 24, true);
        const nameLen = cd.getUint16(p + 28, true);
        const extraLen = cd.getUint16(p + 30, true);
        const commentLen = cd.getUint16(p + 32, true);
        const name = decoder.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen));

        // File size 4GB-er beshi hole ZIP64 extra field theke
        let localOffset = cd.getUint32(p + 42, true);
        // Archive 4GB-er boro hole shesh entry-er local header offset-o ZIP64 extra field-e thake
        if (uncompSize === 0xFFFFFFFF || compSize === 0xFFFFFFFF || localOffset === 0xFFFFFFFF) {
            let e = p + 46 + nameLen;
            const end = e + extraLen;
            while (e + 4 <= end) {
                const id = cd.getUint16(e, true);
                const len = cd.getUint16(e + 2, true);
                if (id === 0x0001) {
                    let q = e + 4;
                    if (uncompSize === 0xFFFFFFFF) { uncompSize = Number(cd.getBigUint64(q, true)); q += 8; }
                    if (compSize === 0xFFFFFFFF) { compSize = Number(cd.getBigUint64(q, true)); q += 8; }
                    if (localOffset === 0xFFFFFFFF) { localOffset = Number(cd.getBigUint64(q, true)); q += 8; }
                }
                e += 4 + len;
            }
        }

        entries.push({ name, size: uncompSize, compSize, method, localOffset, isDir: name.endsWith('/') });
        p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
}

// Row-er ZIP file list database-e save hobe (downloadBlocks JSON-er moddhe, notun column lage na).
// Shudhu ZIP type-er row-er jonno; onno type hole kichu save hoy na.
function zipFieldsForRow(row) {
    const listing = row && row._zipListing;
    const typeSel = row && row.querySelector('.admin-link-filetype');
    if (!listing || !Array.isArray(listing.files) || !typeSel) return {};
    if (typeSel.value !== 'zip' && !isVideoRow(row)) return {};
    if ((listing.kind || 'zip') !== (isVideoRow(row) ? 'media' : 'zip')) return {};
    return {
        zipName: listing.zipName,
        zipSize: listing.zipSize,
        zipKind: listing.kind || 'zip',
        zipFiles: listing.files.map(f => ({ zip: f.zip || listing.zipName, name: f.name, size: f.size, extras: !!f.extras }))
    };
}

// ---------- ZIP extras: txt content + image files Supabase-e save ----------
const ZIP_TEXT_MAX_BYTES = 512 * 1024;
const ZIP_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const ZIP_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

// Bulk scan-e Supabase-e onek request ekshathe jay: temporary network/rate-limit error hole kayekbar chesta
async function retrySupabaseWrite(makeReq, tries = 3) {
    let res = null;
    for (let attempt = 1; attempt <= tries; attempt++) {
        try { res = await makeReq(); } catch (err) { res = { error: err }; }
        const msg = res && res.error ? String(res.error.message || res.error) : '';
        const transient = !!msg && /fetch|network|timeout|timed out|rate|temporar|429|5\d\d/i.test(msg);
        if (!transient || attempt === tries) return res;
        await new Promise(r => setTimeout(r, 700 * attempt));
    }
    return res;
}

// Txt decode: BOM dekhe UTF-8 / UTF-16 (LE/BE) bujhe nei. UTF-16 file-e NUL byte thake, tai NUL bad deya hoy
// (Postgres NUL character reject kore, tai na korle save fail hoy).
function decodeZipText(bytes) {
    const strip = t => t.replace(/\u0000/g, '');
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) return strip(new TextDecoder('utf-16le').decode(bytes.subarray(2)));
    if (bytes[0] === 0xFE && bytes[1] === 0xFF) return strip(new TextDecoder('utf-16be').decode(bytes.subarray(2)));
    if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return strip(new TextDecoder('utf-8').decode(bytes.subarray(3)));
    // BOM na thakleo UTF-16 hote pare: prothom 200 byte-er odd position-e beshi NUL thakle
    const sample = Math.min(bytes.length, 200);
    let oddZeros = 0;
    for (let i = 1; i < sample; i += 2) if (bytes[i] === 0) oddZeros++;
    if (sample > 0 && oddZeros / (sample / 2) > 0.3) return strip(new TextDecoder('utf-16le').decode(bytes));
    return strip(new TextDecoder('utf-8').decode(bytes));
}

function zipTextKey(zipName, path, size) { return [zipName, path, size].join('|'); }
function zipImageKey(base, size) { return base + '|' + size; }

function zipImageMime(base) {
    const ext = (base.split('.').pop() || '').toLowerCase();
    if (ext === 'png') return 'image/png';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'gif') return 'image/gif';
    return 'image/jpeg';
}

// ZIP-er ekta entry-er shotti bytes (stored ba deflate) porte
async function readZipEntryBytes(file, entry) {
    const head = new DataView(await file.slice(entry.localOffset, entry.localOffset + 30).arrayBuffer());
    if (head.getUint32(0, true) !== 0x04034b50) throw new Error('Bad ZIP local header');
    const nameLen = head.getUint16(26, true);
    const extraLen = head.getUint16(28, true);
    const start = entry.localOffset + 30 + nameLen + extraLen;
    const raw = new Uint8Array(await file.slice(start, start + entry.compSize).arrayBuffer());
    if (entry.method === 0) return raw;
    if (entry.method === 8) {
        const out = await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
        return new Uint8Array(out);
    }
    throw new Error('Unsupported ZIP compression method ' + entry.method);
}

function bytesToBase64(bytes) {
    let bin = '';
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return btoa(bin);
}

// Scan kora ZIP-er .txt content + image gulo Supabase-e save kore. Image name+size same hole ager-tai thakle skip.
// Save progress bar: "Saving ZIP text/image: N/M (P%)"
function showZipSaveProgress(done, total) {
    let el = document.getElementById('zipSaveProgress');
    if (!el) {
        el = document.createElement('div');
        el.id = 'zipSaveProgress';
        el.className = 'zip-save-progress';
        el.innerHTML = '<div class="zip-save-progress-text"></div><div class="zip-save-progress-bar"><span></span></div>';
        document.body.appendChild(el);
    }
    const pct = total ? Math.min(100, Math.round(done / total * 100)) : 100;
    el.querySelector('.zip-save-progress-text').textContent = `Saving ZIP text/image: ${Math.min(done, total)}/${total} (${pct}%)`;
    el.querySelector('.zip-save-progress-bar span').style.width = pct + '%';
    el.style.display = 'block';
}
function hideZipSaveProgress() {
    const el = document.getElementById('zipSaveProgress');
    if (el) el.style.display = 'none';
}

async function saveZipExtrasForParsed(parsedList) {
    if (!supabaseClient) return { saved: 0, failed: 0, firstError: 'Supabase not connected' };
    const result = { saved: 0, failed: 0, firstError: '' };
    // Mot kotogulo entry save hobe seta age theke gunte progress dekhano
    let total = 0, done = 0;
    parsedList.forEach(({ entries }) => (entries || []).forEach(e => {
        if (e.isDir) return;
        const b = e.name.split('/').pop();
        if ((/\.txt$/i.test(b) && e.size <= ZIP_TEXT_MAX_BYTES) || (ZIP_IMAGE_EXT_RE.test(b) && e.size <= ZIP_IMAGE_MAX_BYTES)) total++;
    }));
    const tick = () => { done++; showZipSaveProgress(done, total); };
    if (total > 0) showZipSaveProgress(0, total);
    for (const { file, entries } of parsedList) {
        for (const e of entries) {
            if (e.isDir) continue;
            const base = e.name.split('/').pop();
            try {
                if (/\.txt$/i.test(base) && e.size <= ZIP_TEXT_MAX_BYTES) {
                    const bytes = await readZipEntryBytes(file, e);
                    const content = decodeZipText(bytes);
                    const { error } = await retrySupabaseWrite(() => supabaseClient.from('zip_text_files').upsert({
                        file_key: zipTextKey(file.name, e.name, e.size),
                        zip_name: file.name, name: e.name, size: e.size, content: content
                    }, { onConflict: 'file_key' }));
                    if (error) throw error;
                    result.saved++; tick();
                    await new Promise(r => setTimeout(r, 150)); // burst kome jate Supabase-e ekshathe onek request na jay
                } else if (ZIP_IMAGE_EXT_RE.test(base) && e.size <= ZIP_IMAGE_MAX_BYTES) {
                    const key = zipImageKey(base, e.size);
                    const { data: existing } = await supabaseClient.from('zip_images').select('file_key').eq('file_key', key).maybeSingle();
                    if (existing) { result.saved++; tick(); continue; } // same name + size: already saved, skip
                    const bytes = await readZipEntryBytes(file, e);
                    // Storage bucket-er policy-r bodole image ta zip_images table-e base64 data URL hisebe thake
                    const url = 'data:' + zipImageMime(base) + ';base64,' + bytesToBase64(bytes);
                    const { error } = await supabaseClient.from('zip_images').upsert({ file_key: key, name: base, size: e.size, url: url }, { onConflict: 'file_key' });
                    if (error) throw new Error('table insert: ' + error.message);
                    result.saved++; tick();
                }
            } catch (err) {
                const msg = err && err.message ? err.message : String(err);
                result.failed++; tick();
                if (!result.firstError) result.firstError = e.name + ': ' + msg;
                console.warn('ZIP extra save skipped:', e.name, msg);
            }
        }
    }
    hideZipSaveProgress();
    return result;
}

// Pop-up viewer: txt content ba image dekhay
async function openZipExtraViewer(kind, key, title) {
    let overlay = document.getElementById('zipExtraViewer');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'zipExtraViewer';
        overlay.className = 'zip-extra-overlay';
        overlay.innerHTML = '<div class="zip-extra-box"><div class="zip-extra-head"><span class="zip-extra-title"></span><button type="button" class="zip-extra-close" aria-label="Close">×</button></div><div class="zip-extra-body"></div></div>';
        overlay.addEventListener('click', e => {
            if (e.target === overlay || e.target.closest('.zip-extra-close')) {
                // Amra lock korle-i unlock korbo; age theke modal lock thakle chhoya hobe na
                if (overlay.dataset.scrollLock === '1') document.body.classList.remove('modal-open');
                overlay.remove();
            }
        });
        document.body.appendChild(overlay);
        // Viewer khola thakle pichone page scroll hobe na (scroll chaining/jank bondho)
        if (!document.body.classList.contains('modal-open')) {
            document.body.classList.add('modal-open');
            overlay.dataset.scrollLock = '1';
        }
    }
    overlay.querySelector('.zip-extra-title').textContent = title || '';
    const bodyEl = overlay.querySelector('.zip-extra-body');
    bodyEl.innerHTML = '<div class="zip-extra-status">Loading...</div>';
    try {
        if (kind === 'text') {
            const { data, error } = await supabaseClient.from('zip_text_files').select('content').eq('file_key', key).maybeSingle();
            if (error) throw error;
            bodyEl.innerHTML = data ? `<pre class="zip-extra-text">${escapeHtml(data.content || '')}</pre>` : '<div class="zip-extra-status">Not saved yet. Scan this ZIP again.</div>';
        } else {
            const { data, error } = await supabaseClient.from('zip_images').select('url').eq('file_key', key).maybeSingle();
            if (error) throw error;
            bodyEl.innerHTML = data ? `<img class="zip-extra-img" src="${escapeAttr(data.url)}" alt="${escapeAttr(title || '')}">` : '<div class="zip-extra-status">Not saved yet. Scan this ZIP again.</div>';
        }
    } catch (err) {
        bodyEl.innerHTML = '<div class="zip-extra-status">Could not load: ' + escapeHtml(err && err.message ? err.message : String(err)) + '</div>';
    }
}

// parsedList = [{ file, entries }, ...] - ekadhik ZIP ekshathe select korle sob file-i ekhane jay.
// Prottek file-er sathe "zip" (kon ZIP-er) field thake. ZIP-gulo naam onujayi (serial) sajano hoy.
function buildZipListing(parsedList) {
    // Scan korar order-i thakbe (age scan kora ZIP age)
    const sorted = [...parsedList];
    const files = [];
    const zipSizes = {};
    sorted.forEach(({ file, entries }) => {
        zipSizes[file.name] = file.size || 0;
        // Mac-er hidden metadata (__MACOSX, ._file) ar folder entry badd
        entries.forEach(e => {
            if (e.isDir || e.name.startsWith('__MACOSX/') || e.name.split('/').pop().startsWith('._')) return;
            files.push({ zip: file.name, name: e.name, size: e.size || 0 });
        });
    });
    const totalSize = files.reduce((sum, f) => sum + f.size, 0);
    const zipSize = sorted.reduce((sum, p) => sum + (p.file.size || 0), 0);
    const zipName = sorted.length === 1 ? sorted[0].file.name : `${sorted.length} ZIP files`;
    return { zipName, zipSize, files, count: files.length, totalSize, zipSizes };
}

// Scan kora ZIP remove: zipName diye ekta ZIP, khali thakle sob ZIP clear
// Age scan kora ZIP-er sathe notun ZIP jog kora. Ekoi naam-er ZIP abar bachle sheta-i jaigay
// notun data diye bodle jay (serial thake), notun ZIP shesh-e jay.
function mergeZipListings(existing, incoming) {
    const order = [];
    const byZip = new Map();
    const sizes = { ...(existing.zipSizes || {}) };
    existing.files.forEach(f => {
        const z = f.zip || existing.zipName;
        if (!byZip.has(z)) { byZip.set(z, []); order.push(z); }
        byZip.get(z).push(f);
    });
    const incomingNames = [...new Set(incoming.files.map(f => f.zip))];
    incomingNames.forEach(z => {
        if (!byZip.has(z)) order.push(z);
        byZip.set(z, incoming.files.filter(f => f.zip === z));
        if (incoming.zipSizes && incoming.zipSizes[z] != null) sizes[z] = incoming.zipSizes[z];
    });
    const files = order.flatMap(z => byZip.get(z));
    const zipSize = order.reduce((sum, z) => sum + (sizes[z] || 0), 0);
    return {
        zipName: order.length === 1 ? order[0] : `${order.length} ZIP files`,
        zipSize: zipSize || (existing.zipSize || 0) + (incoming.zipSize || 0),
        files,
        count: files.length,
        totalSize: files.reduce((sum, f) => sum + (f.size || 0), 0),
        zipSizes: sizes
    };
}

function removeScannedZip(row, zipName) {
    const listing = row && row._zipListing;
    if (!listing) return;
    if (!zipName) {
        row._zipListing = null;
    } else {
        const zipOf = f => f.zip || listing.zipName;
        const files = listing.files.filter(f => zipOf(f) !== zipName);
        if (!files.length) {
            row._zipListing = null;
        } else {
            const zipNames = [...new Set(files.map(zipOf))];
            const sizes = {};
            zipNames.forEach(n => { if (listing.zipSizes && listing.zipSizes[n] != null) sizes[n] = listing.zipSizes[n]; });
            const knownTotal = zipNames.reduce((sum, n) => sum + (sizes[n] || 0), 0);
            row._zipListing = {
                zipName: zipNames.length === 1 ? zipNames[0] : `${zipNames.length} ZIP files`,
                zipSize: knownTotal || listing.zipSize,
                files,
                count: files.length,
                totalSize: files.reduce((sum, f) => sum + (f.size || 0), 0),
                zipSizes: sizes
            };
        }
    }
    updateZipButtonText(row);
    if (row._zipListing) {
        showZipListingModal(row._zipListing, row);
    } else {
        closeZipContentsModal();
    }
}

const ZIP_TRASH_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>';
// Ekta-i scanned file baad dey (naam + size + ZIP group mile). Baki file thik thake.
function removeScannedFile(row, name, size, zip) {
    const listing = row && row._zipListing;
    if (!listing) return;
    const zipOf = f => f.zip || listing.zipName;
    const idx = listing.files.findIndex(f => f.name === name && (f.size || 0) === Number(size) && zipOf(f) === zip);
    if (idx < 0) return;
    const files = listing.files.filter((_, i) => i !== idx);
    if (!files.length) {
        row._zipListing = null;
    } else {
        const total = files.reduce((sum, f) => sum + (f.size || 0), 0);
        row._zipListing = {
            ...listing,
            zipSize: total,
            files,
            count: files.length,
            totalSize: total,
            zipSizes: listing.kind === 'media' ? { [MEDIA_ZIP_LABEL]: total } : listing.zipSizes
        };
    }
    updateZipButtonText(row);
    if (row._zipListing) {
        showZipListingModal(row._zipListing, row);
    } else {
        closeZipContentsModal();
    }
}

function zipRemoveButtonHTML(zipName) {
    const title = zipName ? 'Remove this ZIP' : 'Clear scanned ZIP';
    return `<button type="button" class="zip-remove-btn" data-zip="${escapeAttr(zipName)}" title="${escapeAttr(title)}">${ZIP_TRASH_SVG}</button>`;
}

// Video row (mkv/mp4): ZIP-er bodole video file select kore media contents dekhano hoy
const VIDEO_LINK_TYPES = ['mkv', 'mp4'];
const MEDIA_ZIP_LABEL = 'Media files';
function isVideoRow(row) {
    const t = row && row.querySelector('.admin-link-filetype');
    return !!t && VIDEO_LINK_TYPES.includes(t.value);
}

function updateZipButtonText(row) {
    const btn = row && row.querySelector('.admin-zip-contents-btn');
    if (!btn) return;
    const isVideo = isVideoRow(row);
    btn.textContent = row._zipListing
        ? `${isVideo ? '🎬 Media contents' : '📦 ZIP contents'} (${row._zipListing.count})`
        : (isVideo ? '🎬 Choose video' : '📦 Choose ZIP');
    const clearBtn = row.querySelector('.admin-zip-row-clear');
    if (clearBtn) clearBtn.style.display = row._zipListing ? '' : 'none';
}

function onZipContentsClick(row) {
    if (row._zipListing) {
        openZipContentsModal(row);
    } else if (isVideoRow(row)) {
        pickVideoForRow(row);
    } else {
        pickZipForRow(row);
    }
}

function pickZipForRow(row) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.zip,application/zip,application/x-zip-compressed';
    input.multiple = true;
    input.onchange = async () => {
        const picked = Array.from(input.files || []);
        if (!picked.length) return;
        const btn = row.querySelector('.admin-zip-contents-btn');
        if (btn) { btn.disabled = true; btn.textContent = picked.length > 1 ? `Reading ${picked.length} ZIPs...` : 'Reading ZIP...'; }
        try {
            const parsed = [];
            for (const file of picked) {
                parsed.push({ file, entries: await readZipCentralDirectory(file) });
            }
            const incoming = buildZipListing(parsed);
            // Ei scan theke txt/image gulo-i Supabase-e save hobe ar open kora zabe (ager content-e flag thakbe na)
            incoming.files.forEach(f => {
                const bn = String(f.name || '').split('/').pop();
                if (/\.txt$/i.test(bn) ? f.size <= ZIP_TEXT_MAX_BYTES : (ZIP_IMAGE_EXT_RE.test(bn) && f.size <= ZIP_IMAGE_MAX_BYTES)) f.extras = true;
            });
            saveZipExtrasForParsed(parsed).then(r => {
                if (r.failed) showToast('ZIP text/image save failed (' + r.failed + ' file). ' + r.firstError);
                else if (r.saved) showToast('ZIP text/image saved: ' + r.saved + ' file(s)');
            }); // background-e txt/image Supabase-e save hobe
            // Age theke scan kora ZIP thakle notun-gulo jog hoy (serial-o thake)
            row._zipListing = row._zipListing ? mergeZipListings(row._zipListing, incoming) : incoming;
            // Size field khali thakle ZIP-er size (ekadhik hole total) auto boshe
            const sizeInput = row.querySelector('.admin-link-size');
            if (sizeInput && !sizeInput.value.trim()) sizeInput.value = formatZipBytes(row._zipListing.zipSize);
            openZipContentsModal(row);
        } catch (err) {
            showToast('❌ ZIP read failed: ' + (err && err.message ? err.message : err), 'error');
        } finally {
            if (btn) btn.disabled = false;
            updateZipButtonText(row);
        }
    };
    input.click();
}

// Video file (mkv/mp4) select korle ekhane: file name + size niye media listing toiri hoy (ZIP-er moto zip khola hoy na)
function pickVideoForRow(row) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'video/*,.mkv,.mp4,.webm,.avi,.mov,.m4v';
    input.multiple = true;
    input.onchange = () => {
        const picked = Array.from(input.files || []);
        if (!picked.length) return;
        const files = row._zipListing && row._zipListing.kind === 'media' ? row._zipListing.files.slice() : [];
        picked.forEach(f => {
            if (!files.some(x => x.name === f.name && x.size === (f.size || 0))) {
                files.push({ zip: MEDIA_ZIP_LABEL, name: f.name, size: f.size || 0 });
            }
        });
        const total = files.reduce((sum, f) => sum + (f.size || 0), 0);
        row._zipListing = {
            kind: 'media',
            zipName: MEDIA_ZIP_LABEL,
            zipSize: total,
            files,
            count: files.length,
            totalSize: total,
            zipSizes: { [MEDIA_ZIP_LABEL]: total }
        };
        const sizeInput = row.querySelector('.admin-link-size');
        if (sizeInput && !sizeInput.value.trim()) sizeInput.value = formatZipBytes(total);
        updateZipButtonText(row);
        openZipContentsModal(row);
    };
    input.click();
}

function closeZipContentsModal() {
    const overlay = document.getElementById('zipContentsOverlay');
    if (overlay) overlay.style.display = 'none';
}

const ZIP_ICON_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M10 12h2v2h-2z"/><path d="M10 16h2v2h-2z"/></svg>';
const FOLDER_ICON_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
const FILE_ICON_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>';
const CHEVRON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';

function ensureZipContentsModal() {
    let overlay = document.getElementById('zipContentsOverlay');
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.id = 'zipContentsOverlay';
    overlay.className = 'zip-contents-overlay';
    overlay.style.display = 'none';
    overlay.innerHTML = `
        <div class="zip-contents-box" role="dialog" aria-modal="true" aria-labelledby="zipContentsTitle">
            <div class="zip-contents-head">
                <div class="zip-contents-head-left">
                    <span class="zip-contents-head-icon">${ZIP_ICON_SVG}</span>
                    <span class="zip-contents-title" id="zipContentsTitle">ZIP Archive</span>
                    <span class="zip-contents-pill"></span>
                </div>
                <button type="button" class="zip-contents-close" aria-label="Close">✕</button>
            </div>
            <div class="zip-contents-zipname"></div>
            <div class="zip-contents-body"></div>
            <div class="zip-contents-foot">
                <span class="zip-contents-legend"></span>
                <div class="zip-contents-actions">
                    <button type="button" class="admin-mini-btn zip-contents-rechoose">Add another ZIP</button>
                    <button type="button" class="zip-contents-save">Save</button>
                </div>
            </div>
        </div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeZipContentsModal(); });
    overlay.querySelector('.zip-contents-close').addEventListener('click', closeZipContentsModal);
    overlay.querySelector('.zip-contents-save').addEventListener('click', () => {
        const row = overlay._row;
        if (!row || !row._zipListing) { closeZipContentsModal(); return; }
        updateZipButtonText(row);
        closeZipContentsModal();
        showToast('✅ ZIP list saved to this row. Click Update/Add Content to save it to the database.');
    });
    overlay.querySelector('.zip-contents-rechoose').addEventListener('click', () => {
        const row = overlay._row;
        closeZipContentsModal();
        if (row) (isVideoRow(row) ? pickVideoForRow(row) : pickZipForRow(row));
    });
    // Folder header toggle (click ba Enter/Space)
    const toggleFolder = (head) => {
        const items = head.nextElementSibling;
        if (!items || !items.classList.contains('zip-folder-items')) return;
        const collapsed = items.classList.toggle('collapsed');
        head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        head.classList.toggle('is-collapsed', collapsed);
    };
    const body = overlay.querySelector('.zip-contents-body');
    body.addEventListener('click', (e) => {
        const fileRemoveBtn = e.target.closest('.zip-file-remove-btn');
        if (fileRemoveBtn) {
            e.stopPropagation();
            if (overlay._row) removeScannedFile(overlay._row, fileRemoveBtn.getAttribute('data-file-name') || '', fileRemoveBtn.getAttribute('data-file-size'), fileRemoveBtn.getAttribute('data-file-zip') || '');
            return;
        }
        const removeBtn = e.target.closest('.zip-remove-btn');
        if (removeBtn) {
            e.stopPropagation();
            if (overlay._row) removeScannedZip(overlay._row, removeBtn.getAttribute('data-zip') || '');
            return;
        }
        const head = e.target.closest('.zip-folder-head');
        if (head) toggleFolder(head);
    });
    body.addEventListener('keydown', (e) => {
        const head = e.target.closest && e.target.closest('.zip-folder-head');
        if (head && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleFolder(head); }
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && overlay.style.display !== 'none') closeZipContentsModal();
    });
    return overlay;
}

function openZipContentsModal(row) {
    const listing = row && row._zipListing;
    if (!listing) return;
    showZipListingModal(listing, row);
}

// Shared view: admin (row diye, "Choose another ZIP" dekhay) ar public details page
// (row chara, shudhu dekhay) - duitai eki popup use kore.
function showZipListingModal(listing, row) {
    const overlay = ensureZipContentsModal();
    overlay._row = row || null;
    overlay.querySelector('.zip-contents-rechoose').style.display = row ? '' : 'none';
    overlay.querySelector('.zip-contents-save').style.display = row ? '' : 'none';

    // Pill-e ZIP archive-er mot size (na thakle file-gulor size-er jog)
    overlay.querySelector('.zip-contents-pill').textContent =
        `${listing.count} file${listing.count === 1 ? '' : 's'} · ${formatZipBytes(listing.zipSize || listing.totalSize)}`;
    overlay.querySelector('.zip-contents-zipname').textContent = listing.zipName;

    const body = overlay.querySelector('.zip-contents-body');
    if (!listing.files.length) {
        body.innerHTML = '<div class="zip-contents-empty">No files found in this ZIP.</div>';
    } else {
        // Scan korar order-i dekhabe (ZIP 1, 2, 3...); file-er order-o ZIP-er bhetorer order-i
        const sorted = listing.files;
        const sections = [];
        const sectionMap = new Map();
        sorted.forEach(entry => {
            const zip = entry.zip || listing.zipName;
            const slash = entry.name.lastIndexOf('/');
            // Media (video) listing-e file name-er S01E01 theke season folder bani, jate season-wise sajano hoy
            const mediaSeason = listing.kind === 'media' ? entry.name.match(/\bS(\d{1,2})\s*E\d/i) : null;
            const folder = mediaSeason ? `Season ${parseInt(mediaSeason[1], 10)}` : (slash >= 0 ? entry.name.slice(0, slash) : '');
            const base = slash >= 0 ? entry.name.slice(slash + 1) : entry.name;
            const key = zip + '\u0000' + folder;
            if (!sectionMap.has(key)) {
                const sec = { zip, folder, items: [] };
                sectionMap.set(key, sec);
                sections.push(sec);
            }
            const kind = zipEntryKind(base);
            const extraKind = /\.txt$/i.test(base) ? (entry.size <= ZIP_TEXT_MAX_BYTES ? 'text' : null) : (ZIP_IMAGE_EXT_RE.test(base) && entry.size <= ZIP_IMAGE_MAX_BYTES ? 'image' : null);
            const extraKey = extraKind === 'text' ? zipTextKey(entry.extraZip || zip, entry.name, entry.size) : (extraKind === 'image' ? zipImageKey(base, entry.size) : '');
            sectionMap.get(key).items.push({ base, name: entry.name, zip: zip, size: entry.size, kind: kind, extraKind: extraKind, extraKey: extraKey });
        });
        const multiZip = new Set(sections.map(sec => sec.zip)).size > 1;
        let html = '';
        const removable = !!row;
        // ZIP-gulo 1, 2, 3... serial pabe (scan-er order-e)
        const zipNumber = new Map();
        sections.forEach(sec => { if (!zipNumber.has(sec.zip)) zipNumber.set(sec.zip, zipNumber.size + 1); });

        // Season onujayi group: folder/zip-er nam theke S01 / Season 1 detect kore, season-wise sajano
        const seasonOf = sec => {
            const text = sec.folder || sec.zip || '';
            const m = text.match(/\bS(\d{1,2})\s*E\d/i) || text.match(/season\s*(\d{1,2})/i);
            return m ? parseInt(m[1], 10) : 0;
        };
        sections.sort((a, b) => {
            const sa = seasonOf(a), sb = seasonOf(b);
            if (sa === 0 && sb !== 0) return 1;
            if (sb === 0 && sa !== 0) return -1;
            return sa - sb;
        });

        let lastSeasonShown = null;
        const firstSectionOf = new Set();
        sections.forEach(({ zip, folder, items }) => {
            const sNo = seasonOf({ zip, folder });
            if (sNo !== lastSeasonShown) {
                if (lastSeasonShown !== null) html += '</div></div>';
                // Season header: badge-style label; click korle oi season-er folder gulo show/hide hoy
                // Season-er moddhe mot koto file ar koto size, oita header-e dekhano hobe
                const stat = sections
                    .filter(sec => seasonOf(sec) === sNo)
                    .reduce((acc, sec) => {
                        acc.count += sec.items.length;
                        sec.items.forEach(it => { acc.bytes += Number(it.size) || 0; });
                        return acc;
                    }, { count: 0, bytes: 0 });
                // Media listing-e season-er episode range: [S01 E01-03 Added]
                const epNums = [];
                sections.filter(sec => seasonOf(sec) === sNo).forEach(sec => sec.items.forEach(it => {
                    const m = String(it.base || '').match(/\bS(\d{1,2})\s*E(\d{1,3})/i);
                    if (m && parseInt(m[1], 10) === sNo) epNums.push(parseInt(m[2], 10));
                }));
                const padEp = n => String(n).padStart(2, '0');
                const seasonRangeHTML = (listing.kind === 'media' && sNo && epNums.length)
                    ? `<span class="zip-season-range">[S${padEp(sNo)} E${padEp(Math.min(...epNums))}-${padEp(Math.max(...epNums))} Added]</span>`
                    : '';
                html += `<div class="zip-season-group"><div class="zip-season-head" role="button" tabindex="0" onclick="this.parentNode.classList.toggle('season-collapsed')"><span class="zip-season-icon"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><rect x="2" y="7" width="20" height="13" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 3l4 4 4-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span class="zip-serial zip-season-badge">${sNo ? 'Season ' + sNo : 'Other'}</span><span class="zip-season-meta">${stat.count} file${stat.count === 1 ? '' : 's'} · ${formatZipBytes(stat.bytes)}</span>${seasonRangeHTML}<span class="zip-folder-chevron">${CHEVRON_SVG}</span></div><div class="zip-season-body">`;
                lastSeasonShown = sNo;
            }
            const zipNo = zipNumber.get(zip);
            const isFirstOfZip = !firstSectionOf.has(zip);
            firstSectionOf.add(zip);
            // Folder na thakle (zip-er root-e file) ZIP-er nam-i folder-er jaigay dekhay.
            // Folder header-e click korle ei folder-er file gulo hide/show hoy.
            html += `
                <div class="zip-folder-head is-collapsed" role="button" tabindex="0" aria-expanded="false">
                    ${multiZip ? `<span class="zip-serial">${zipNo}</span>` : ''}
                    <span class="zip-folder-chevron">${CHEVRON_SVG}</span>
                    <span class="zip-folder-icon">${FOLDER_ICON_SVG}</span>
                    <span class="zip-folder-name" title="${escapeAttr(folder || zip)}">${escapeHtml(folder || zip)}</span>
                    <span class="zip-folder-count">${items.length} item${items.length === 1 ? '' : 's'}</span>
                    ${removable && isFirstOfZip ? zipRemoveButtonHTML(multiZip ? zip : '') : ''}
                </div>`;
            // Default-e hide thake; folder header-e click korle file gulo dekha jay
            html += '<div class="zip-folder-items collapsed">';
            items.forEach(it => {
                const ext = (it.base.split('.').pop() || '').toUpperCase();
                const openAttrs = it.extraKind ? ` data-extra-kind="${it.extraKind}" data-extra-key="${escapeAttr(it.extraKey)}" data-extra-name="${escapeAttr(it.base)}" title="Click to view"` : '';
                html += `
                    <div class="zip-file-row kind-${it.kind}${it.extraKind ? ' is-openable' : ''}"${openAttrs}>
                        <span class="zip-file-icon">${FILE_ICON_SVG}</span>
                        <span class="zip-file-name" title="${escapeAttr(it.base)}">${escapeHtml(it.base)}</span>
                        <span class="zip-file-size">${formatZipBytes(it.size)}</span>
                        <span class="zip-ext-badge kind-${it.kind}">${escapeHtml(ext)}</span>
                        ${removable ? `<button type="button" class="zip-file-remove-btn" data-file-name="${escapeAttr(it.name || it.base)}" data-file-size="${Number(it.size) || 0}" data-file-zip="${escapeAttr(it.zip || '')}" title="Remove this file">${ZIP_TRASH_SVG}</button>` : ''}
                    </div>`;
            });
            html += '</div>';
        });
        if (lastSeasonShown !== null) html += '</div></div>';
        body.innerHTML = html;
        const titleEl = document.getElementById('zipContentsTitle');
        if (titleEl) titleEl.textContent = listing.kind === 'media' ? 'Media Files' : 'ZIP Archive';
        const rechooseEl = document.querySelector('#zipContentsOverlay .zip-contents-rechoose');
        if (rechooseEl) rechooseEl.textContent = listing.kind === 'media' ? 'Add more videos' : 'Add another ZIP';
        // txt / image row click -> viewer (ekbar set, duplicate listener hobe na)
        body.onclick = e => {
            const row = e.target.closest('[data-extra-key]');
            if (row) openZipExtraViewer(row.dataset.extraKind, row.dataset.extraKey, row.dataset.extraName);
        };

        // Shudhu je kind-gulo ZIP-e ache, legend-e sheta-i dekhabe
        const presentKinds = ['video', 'image', 'text', 'other'].filter(k => listing.files.some(f => zipEntryKind(f.name.split('/').pop()) === k));
        overlay.querySelector('.zip-contents-legend').innerHTML = presentKinds
            .map(k => `<span class="zip-legend-item"><span class="zip-kind-dot ${k}"></span>${ZIP_KIND_LABELS[k]}</span>`)
            .join('');
    }
    overlay.style.display = 'flex';
}

// ---------- Season trailer rows (TV) ----------
// Series-er khetre proti season-er jonno alada manually trailer link/thumbnail
// deoar jonno ei row-gula. Kono season-er row na thakle (ba khali thakle) shei
// season select korle auto TMDB/YouTube trailer khoja hobe - eta purano
// single Trailer Link field-er moto na, eta season-wise.
function addSeasonTrailerRow(data) {
    data = data || {};
    const list = document.getElementById('adminSeasonTrailersList');
    if (!list) return;
    const nextSeasonGuess = data.season || (list.children.length + 1);
    const row = document.createElement('div');
    row.className = 'admin-link-row admin-season-trailer-row';
    row.innerHTML = `
        <input type="number" min="1" class="admin-season-trailer-num" placeholder="Season" value="${escapeAttr(nextSeasonGuess)}">
        <input type="text" class="admin-season-trailer-link" placeholder="YouTube link or video ID" value="${escapeAttr(data.link)}">
        <input type="text" class="admin-season-trailer-thumb" placeholder="Thumbnail link (optional)" value="${escapeAttr(data.thumb)}"><button type="button" class="admin-img-upload-btn">📁 Upload thumbnail</button>
        <button type="button" class="admin-row-remove-btn" onclick="this.closest('.admin-season-trailer-row').remove()">✕</button>
    `;
    list.appendChild(row);
}

// Season Trailer row-e kono bhul thakle (season number bhul, link khali, ba
// link theke video ID ber kora na gele) age eta chupchap shei row-take skip
// kore dito - fole admin bhabto save hoye gache, kintu ashole seta save-i
// hoyni. Ekhon eta-i clear error dekhiye deya hoy (throw kore), jate submit
// howar age-i bhul-ta dhora pore.
function collectSeasonTrailers() {
    const rows = document.querySelectorAll('#adminSeasonTrailersList .admin-season-trailer-row');
    const result = [];
    rows.forEach(row => {
        const seasonRaw = row.querySelector('.admin-season-trailer-num').value.trim();
        const link = row.querySelector('.admin-season-trailer-link').value.trim();
        const thumb = row.querySelector('.admin-season-trailer-thumb').value.trim();

        // Link ar Thumbnail duitai khali - ei row-ta khali/unused (notun add
        // kora row-e "Season" number auto-fill kora thake, tao real kono
        // content na thakle chupchap skip - error dekhano hoy na).
        if (!link && !thumb) return;

        const seasonNum = parseInt(seasonRaw, 10);
        if (!seasonRaw || Number.isNaN(seasonNum) || seasonNum < 1) {
            throw new Error(`Please enter a valid "Season" number (1 or higher) for the Season Trailer row - it is needed for the link/thumbnail "${link || thumb || '(empty)'}".`);
        }
        // YouTube link OPTIONAL - na dile video-r jonno auto (TMDB/YouTube)
        // trailer-i use hobe (thumbnail thakle seta-o kaje lagbe). Shudhu
        // link dile-i seta valid YouTube link/ID kina check kora hoy.
        if (link && !extractYoutubeVideoId(link)) {
            throw new Error(`Could not extract a valid YouTube video ID from the Season ${seasonNum} Trailer Link ("${link}") - please check the link again (you can paste a full YouTube link or just the 11-character video ID), or leave the link empty.`);
        }

        result.push({ season: seasonNum, link: link || null, thumb: thumb || null });
    });
    return result;
}

function escapeAttr(str) {
    return String(str || '').replace(/"/g, '&quot;');
}

// download history তে সেভ করার জন্য লিংক-লেবেলটাকে HTML attribute + inline JS string — দুই জায়গাতেই নিরাপদভাবে বসানোর জন্য
function jsAttrStr(str) {
    const jsSafe = String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    return escapeAttr(jsSafe);
}

function collectSeasons() {
    const blocks = document.querySelectorAll('#adminSeasonsList .admin-season-block');
    const result = [];
    blocks.forEach((block, idx) => {
        const labelInput = block.querySelector('.admin-season-label');
        
        const label = (labelInput.value.trim()) || `Season ${idx + 1} Complete`;
        
        const comingCb = block.querySelector('.admin-season-coming-soon');
        if (comingCb && comingCb.checked) {
            const note = (block.querySelector('.admin-season-coming-note') || {}).value || '';
            result.push({ label: comingSoonLabel(label, idx + 1), season: idx + 1, items: [], comingSoon: true, comingSoonNote: note.trim(), comingSoonSince: block.dataset.comingSince || new Date().toISOString() });
            return;
        }

        const items = [];
        block.querySelectorAll('.admin-season-links .admin-link-row').forEach(row => {
            const link = row.querySelector('.admin-link-url').value.trim();
            if (!link) return;
            const size = row.querySelector('.admin-link-size').value.trim();
            const qualitySelect = row.querySelector('.admin-link-quality');
            const quality = qualitySelect ? qualitySelect.value : '720p';
            const typeSelect = row.querySelector('.admin-link-filetype');
            const fileType = typeSelect ? typeSelect.value : 'zip';
            items.push({ link, size, quality, fileType, ...zipFieldsForRow(row) });
        });
        if (items.length > 0) result.push({ label, season: idx + 1, items, completedAt: block.dataset.comingDone || '' });
    });
    return result;
}

function extractTmdbIdFromInput(input) {
    if (!input) return null;
    const linkMatch = String(input).match(/\/(movie|tv)\/(\d+)/);
    if (linkMatch) return linkMatch[2];
    const numMatch = String(input).match(/\d+/);
    return numMatch ? numMatch[0] : null;
}

// Admin je kono format-e trailer link disol paste korte pare (full youtube.com/watch?v=,
// youtu.be/, /embed/, /shorts/ link, ba shudhu 11-character video ID) - shob format theke
// asol YouTube video ID-ta ber kore ane. Kichu match na hole null return kore.
function extractYoutubeVideoId(input) {
    if (!input) return null;
    const trimmed = String(input).trim();
    if (!trimmed) return null;

    const patterns = [
        /(?:youtube\.com\/watch\?[^#]*\bv=|youtube\.com\/shorts\/|youtube\.com\/embed\/|youtube\.com\/v\/|youtu\.be\/)([a-zA-Z0-9_-]{11})/
    ];
    for (const re of patterns) {
        const m = trimmed.match(re);
        if (m) return m[1];
    }
    // Shudhu bare video ID dile (link na diye) - 11-character YouTube ID format
    if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
    return null;
}

// ---------- Poster / Trailer Thumbnail upload (Supabase Storage) ----------
// Same "posters" bucket reused for trailer thumbnails too, just with a different
// filename prefix - so no extra Supabase bucket setup is needed for this feature.

// Jekono image link field-er pashe "Upload image" button: file select kore upload hoye URL field-e boshe
let imgUploadTarget = null;
let imgUploadFileInput = null;
function ensureImgUploadFileInput() {
    if (imgUploadFileInput) return imgUploadFileInput;
    imgUploadFileInput = document.createElement('input');
    imgUploadFileInput.type = 'file';
    imgUploadFileInput.accept = 'image/*';
    imgUploadFileInput.style.display = 'none';
    document.body.appendChild(imgUploadFileInput);
    imgUploadFileInput.addEventListener('change', async function() {
        const file = this.files && this.files[0];
        const target = imgUploadTarget;
        this.value = '';
        if (!file || !target) return;
        const btn = target.nextElementSibling;
        const oldLabel = btn && btn.classList.contains('admin-img-upload-btn') ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = 'Uploading...'; }
        try {
            const url = await uploadPosterFile(file, 'image');
            target.value = url;
            target.dispatchEvent(new Event('input', { bubbles: true }));
            target.dispatchEvent(new Event('change', { bubbles: true }));
            showToast('Image uploaded');
        } catch (err) {
            showToast('Upload failed: ' + (err && err.message ? err.message : 'unknown error'), 'error');
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = oldLabel || '📁 Upload image'; }
        }
    });
    return imgUploadFileInput;
}

document.addEventListener('click', function(e) {
    const btn = e.target.closest && e.target.closest('.admin-img-upload-btn');
    if (!btn) return;
    const input = btn.previousElementSibling;
    if (!input || input.tagName !== 'INPUT') return;
    imgUploadTarget = input;
    ensureImgUploadFileInput().click();
});

async function uploadPosterFile(file, prefix = 'poster') {
    const ext = (file.name.split('.').pop() || 'jpg').toLowerCase();
    const fileName = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 10000)}.${ext}`;

    const { error } = await supabaseClient.storage.from(ADMIN_POSTER_BUCKET).upload(fileName, file, {
        cacheControl: '3600',
        upsert: false,
        contentType: file.type || undefined
    });

    if (error) {
        // Surface the real Supabase error instead of a silent/generic failure so the
        // actual cause (missing bucket, RLS policy, etc.) is visible to the admin.
        const msg = (error.message || '').toLowerCase();
        if (msg.includes('bucket not found')) {
            throw new Error(`Storage bucket "${ADMIN_POSTER_BUCKET}" does not exist in Supabase. Create it under Storage → New Bucket and mark it Public.`);
        }
        if (msg.includes('row-level security') || msg.includes('policy') || msg.includes('permission') || msg.includes('unauthorized')) {
            throw new Error(`Upload blocked by Supabase Storage policy. Add an INSERT policy for the "${ADMIN_POSTER_BUCKET}" bucket that allows the anon/public role to upload.`);
        }
        throw error;
    }

    const { data } = supabaseClient.storage.from(ADMIN_POSTER_BUCKET).getPublicUrl(fileName);
    if (!data || !data.publicUrl) {
        throw new Error('Upload succeeded but no public URL was returned. Check that the bucket is set to Public.');
    }
    return data.publicUrl;
}

// Quick check that an uploaded poster URL is actually reachable (bucket public + object exists).
// If this fails it almost always means the bucket is Private or missing a public SELECT policy.
function verifyPosterUrlReachable(url) {
    return new Promise((resolve) => {
        if (!url) { resolve(false); return; }
        const testImg = new Image();
        testImg.onload = () => resolve(true);
        testImg.onerror = () => resolve(false);
        testImg.src = url;
    });
}

// ---------- Reset / Load into form ----------

function resetAdminForm() {
    document.getElementById('adminEditingId').value = '';
    document.getElementById('adminTitle').value = '';
    document.getElementById('adminSearchName').value = '';
    document.getElementById('adminImdbId').value = '';
    document.getElementById('adminTmdbId').value = '';
    document.getElementById('adminAudio').value = '';
    document.getElementById('adminSubtitles').value = '';
    document.getElementById('adminPosterLink').value = '';
    document.getElementById('adminPosterLink').placeholder = 'https://... poster image link';
    adminOriginalPosterUrl = null;
    adminOriginalPosterIsAuto = false;
    adminOriginalImdbId = null;
    adminOriginalTmdbId = null;
    const fileInput = document.getElementById('adminPosterFile');
    if (fileInput) fileInput.value = '';
    updateAdminPosterPreview();
    setPosterMode('link');

    const mediaScanFileInput = document.getElementById('adminMediaScanFile');
    if (mediaScanFileInput) mediaScanFileInput.value = '';
    const mediaScanStatus = document.getElementById('adminMediaScanStatus');
    if (mediaScanStatus) { mediaScanStatus.textContent = ''; mediaScanStatus.className = 'admin-media-scan-status'; }
    const mediaScanResult = document.getElementById('adminMediaScanResult');
    if (mediaScanResult) { mediaScanResult.style.display = 'none'; mediaScanResult.innerHTML = ''; }
    mediaScanResetHistory();

    adminSelectedCategories = new Set();
    renderAdminCategoryBox();

    selectTmdbType('movie');

    document.getElementById('adminMovieLinksList').innerHTML = '';
    document.getElementById('adminSeasonsList').innerHTML = '';
    document.getElementById('adminSeasonTrailersList').innerHTML = '';
    addMovieLinkRow();

    document.getElementById('adminSubmitBtn').textContent = 'Add Content';
    document.getElementById('adminCancelEditBtn').style.display = 'none';

    const msgEl = document.getElementById('adminFormMsg');
    if (msgEl) { msgEl.textContent = ''; msgEl.className = 'admin-form-msg'; }
}

function loadMovieIntoAdminForm(movie) {
    switchAdminTab('add');
    mediaScanResetHistory();

    document.getElementById('adminEditingId').value = movie.id;
    document.getElementById('adminTitle').value = movie.title || '';
    document.getElementById('adminSearchName').value = movie.searchName || generateSearchNameFromTitle(movie.title || '');
    document.getElementById('adminImdbId').value = movie.imdbId || '';
    document.getElementById('adminTmdbId').value = movie.tmdbId || '';
    document.getElementById('adminAudio').value = movie.languages || '';
    document.getElementById('adminSubtitles').value = movie.Subtitles || movie.subtitles || '';

    adminSelectedCategories = new Set(
        Array.isArray(movie.category) ? movie.category : (movie.category ? String(movie.category).split('|').map(s => s.trim()).filter(Boolean) : [])
    );
    renderAdminCategoryBox();

    selectTmdbType(movie.tmdbType === 'tv' ? 'tv' : 'movie');

    setPosterMode('link');
    // TMDB theke auto-asha poster (image.tmdb.org) link-ta field-e text hisheve
    // dekhano hoy na - field khali thake, shudhu ekta note thake je poster
    // already ache. Field khali rekhe Save korleo ei poster-i thake, karon
    // adminOriginalPosterUrl-e eta save kora ache (nichey submit handler dekho).
    // Nijer deya (manual/custom) poster link hole age-r moto field-e dekha jay,
    // jate shohoje dekhe-check-edit kora jay.
    const posterLinkInput = document.getElementById('adminPosterLink');
    const isAutoTmdbPoster = !!(movie.poster && /image\.tmdb\.org/i.test(movie.poster));
    adminOriginalPosterUrl = movie.poster || null;
    adminOriginalPosterIsAuto = isAutoTmdbPoster;
    adminOriginalImdbId = movie.imdbId || null;
    adminOriginalTmdbId = movie.tmdbId || null;
    // Poster link field-e save-kora poster-i sob somoy dekhano hoy (auto ba manual - hide hoy na).
    // Field khali korle: manual poster hole TMDB theke auto nibe; auto poster hole oita-i thakbe.
    posterLinkInput.value = movie.poster || '';
    posterLinkInput.placeholder = isAutoTmdbPoster
        ? '✓ Auto TMDB poster - leave as it is to keep it, or clear it to fetch again, or paste a new link'
        : 'https://... poster image link';
    updateAdminPosterPreview();

    document.getElementById('adminMovieLinksList').innerHTML = '';
    document.getElementById('adminSeasonsList').innerHTML = '';
    document.getElementById('adminSeasonTrailersList').innerHTML = '';

    if (movie.tmdbType === 'tv') {
        const seasonTrailers = Array.isArray(movie.seasonTrailers) ? movie.seasonTrailers : [];
        if (seasonTrailers.length > 0) {
            seasonTrailers.forEach(st => addSeasonTrailerRow(st));
        } else {
            addSeasonTrailerRow();
        }
    }

    const blocks = Array.isArray(movie.downloadBlocks) ? movie.downloadBlocks : [];
    if (movie.tmdbType === 'tv') {
        if (blocks.length > 0) {
            blocks.forEach(sec => {
                addSeasonBlock({
                    label: sec.label,
                    comingSoon: !!sec.comingSoon,
                    comingSoonNote: sec.comingSoonNote || '',
                    comingSoonSince: sec.comingSoonSince || '',
                    items: Array.isArray(sec.items) ? sec.items : (sec.link ? [{ link: sec.link, size: sec.size || '' }] : [])
                });
            });
        } else {
            addSeasonBlock();
        }
    } else {
        if (blocks.length > 0) {
            // Sob field (fileType, quality, zipFiles/zipKind ityadi) pathate hobe, na hole MKV type ar scan kora file-gulo hariye jay
            blocks.forEach(sec => addMovieLinkRow({ ...sec, label: sec.label || '', link: sec.link || '', size: sec.size || '' }));
        } else {
            addMovieLinkRow();
        }
    }

    document.getElementById('adminSubmitBtn').textContent = 'Update Content';
    document.getElementById('adminCancelEditBtn').style.display = 'block';

    const msgEl = document.getElementById('adminFormMsg');
    if (msgEl) { msgEl.textContent = ''; msgEl.className = 'admin-form-msg'; }

    const panelBody = document.querySelector('.admin-panel-body');
    if (panelBody) panelBody.scrollTop = 0;
}

// ---------- Submit (Add / Update) ----------

async function submitAdminContent() {
    const msgEl = document.getElementById('adminFormMsg');
    msgEl.textContent = '';
    msgEl.className = 'admin-form-msg';

    const title = document.getElementById('adminTitle').value.trim();
    if (!title) {
        msgEl.textContent = 'Title is required.';
        msgEl.className = 'admin-form-msg error';
        return;
    }

    const searchName = document.getElementById('adminSearchName').value.trim() || generateSearchNameFromTitle(title);
    const categories = Array.from(adminSelectedCategories);
    const imdbRaw = document.getElementById('adminImdbId').value.trim();
    const tmdbRaw = document.getElementById('adminTmdbId').value.trim();
    const imdbId = extractImdbId(imdbRaw) || (imdbRaw || null);
    const tmdbId = extractTmdbIdFromInput(tmdbRaw);
    const audio = document.getElementById('adminAudio').value.trim();
    const subtitles = document.getElementById('adminSubtitles').value.trim();

    const submitBtn = document.getElementById('adminSubmitBtn');
    const editingId = document.getElementById('adminEditingId').value;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Saving...';

    try {
        const rawPosterField = document.getElementById('adminPosterLink').value.trim();
        // Auto TMDB poster jemon ache temon-i thakle (field-e change nei) eta "khali" dhora hoy,
        // jate auto-logic (ID change hole refresh) ager moto kaj kore
        const posterUnchangedAuto = adminOriginalPosterIsAuto && rawPosterField === String(adminOriginalPosterUrl || '');
        const posterFieldValue = posterUnchangedAuto ? '' : rawPosterField;
        let posterUrl = posterFieldValue || adminOriginalPosterUrl || null;
        let posterRefreshFailed = false;

        // Edit-er shomoy IMDb/TMDB ID change/remove/correct kora hoyeche kina check kora
        // hocche. Age eta check hoto na - fole IMDb ID vul chilo bole delete/correct korleo,
        // Poster Link field khali rakhle purono (bhul content-er) auto-TMDB poster-i silently
        // reuse hoye jeto (adminOriginalPosterUrl theke), karon IMDb ID change-er sathe
        // poster-er kono connection chilo na. Ekhon: ID actually change hole ar admin nijei
        // notun poster link na dile, notun ID diye fresh poster re-fetch kora hoy - na paoa
        // gele purono bhul poster rakha na hoye khali thake (jate ar bhul poster na dekhay).
        const imdbIdChanged = (imdbId || '') !== (adminOriginalImdbId || '');
        const tmdbIdChanged = String(tmdbId || '') !== String(adminOriginalTmdbId || '');
        const wasAutoTmdbPoster = !!(adminOriginalPosterUrl && /image\.tmdb\.org/i.test(adminOriginalPosterUrl));

        if (editingId && !posterFieldValue && wasAutoTmdbPoster && (imdbIdChanged || tmdbIdChanged) && adminPosterMode !== 'file') {
            submitBtn.textContent = 'Refreshing poster...';
            const freshPoster = await fetchFreshTmdbPoster({ imdbId, tmdbId, tmdbType: adminTmdbType, title, searchName }).catch(() => null);
            posterUrl = freshPoster;
            posterRefreshFailed = !freshPoster;
            submitBtn.textContent = 'Saving...';
        }

        // Manual poster link khali kore dile (edit-e) abar TMDB theke auto poster nibe
        if (editingId && !posterFieldValue && !adminOriginalPosterIsAuto && adminOriginalPosterUrl && adminPosterMode !== 'file') {
            submitBtn.textContent = 'Fetching TMDB poster...';
            const freshPoster = await fetchFreshTmdbPoster({ imdbId, tmdbId, tmdbType: adminTmdbType, title, searchName }).catch(() => null);
            posterUrl = freshPoster;
            posterRefreshFailed = !freshPoster;
            submitBtn.textContent = 'Saving...';
        }

        if (adminPosterMode === 'file') {
            const fileInput = document.getElementById('adminPosterFile');
            if (fileInput && fileInput.files && fileInput.files[0]) {
                submitBtn.textContent = 'Uploading poster...';
                posterUrl = await uploadPosterFile(fileInput.files[0], 'poster');

                const reachable = await verifyPosterUrlReachable(posterUrl);
                if (!reachable) {
                    throw new Error(
                        'Poster uploaded to Storage, but the public URL is not loading in the browser. ' +
                        'This means the "' + ADMIN_POSTER_BUCKET + '" bucket is Private or missing a public read policy. ' +
                        'Go to Supabase → Storage → posters → make the bucket Public (or add a public SELECT policy), then try again.'
                    );
                }
                submitBtn.textContent = 'Saving...';
            }
        }

        // Original title (TMDB primary, IMDb/OMDb fallback - dekho
        // fetchOriginalTitle()-er comment) fetch kore rakha hocche, jate
        // পরে user shei original title diye search korleo ei content-take
        // khuje paye - protibar search-e live API call korle slow hoye
        // jeto, tai eta ekbar save-er shomoy-i kore database-e rekhe deya
        // hocche.
        submitBtn.textContent = 'Fetching original title...';
        const originalTitle = await fetchOriginalTitle({
            title,
            searchName,
            imdbId,
            tmdbId,
            tmdbType: adminTmdbType
        }).catch(() => null);
        submitBtn.textContent = 'Saving...';

        // Movie-r jonno ekta shingle global trailer thake (trailerLink/trailerThumb).
        // Series (tv)-er jonno eta khali rekhe deya hoy - shei khetre proti season-er
        // jonno alada trailer "Season Trailers" (seasonTrailers) list theke aashe.
        const isTvType = adminTmdbType === 'tv';
        const seasonTrailers = isTvType ? collectSeasonTrailers() : [];

        const downloadBlocks = (adminTmdbType === 'tv') ? collectSeasons() : collectMovieLinks();
        // Edit-er shomoy notun link add/change hole content 1 no-te jabe (linkUpdatedAt stamp)
        let linkStampPatch = {};
        let editPrevSerial = null; // edit-er agey ei content-er manual serial (null = auto)
        if (editingId && linkUpdatedColumnExists()) {
            const oldMovie = allMovies.find(m => String(m.id) === String(editingId));
            editPrevSerial = oldMovie ? oldMovie.display_order : null;
            const oldBlocks = oldMovie ? parseDownloadBlocksValue(oldMovie.downloadBlocks) : [];
            // Notun link ba notun season (link chhara-o) add hole-o 1 no-te jabe
            const seasonAdded = Array.isArray(downloadBlocks) && Array.isArray(oldBlocks) && downloadBlocks.length > oldBlocks.length;
            // Je kono edit (title, category, link, season ja-i ho'k) save korle manual Serial khali hoye jabe,
            // ar content automatically 1 no-te jabe
            linkStampPatch = { linkUpdatedAt: new Date().toISOString(), display_order: 1 };
        }

        const payload = {
            title: title,
            searchName: searchName,
            category: categories.join('|'),
            imdbId: imdbId,
            tmdbId: tmdbId,
            tmdbType: adminTmdbType,
            languages: audio,
            Subtitles: subtitles,
            poster: posterUrl,
            seasonTrailers: isTvType ? JSON.stringify(seasonTrailers) : null,
            downloadBlocks: JSON.stringify(downloadBlocks),
            ...linkStampPatch,
            originalTitle: originalTitle
        };

        // Trailer Link/Thumbnail, Trailer On/Off ar Watch Button (On/Off + Custom
        // Watch Link) ekhon ei form-e nei - segulo alada "Trailer / Teaser" ar
        // "Watch Button" tab-e manage kora hoy. Tai edit-er shomoy payload-e
        // ei column-gulo pathano hoy na, jate oi tab-e deya value overwrite hoye
        // na jay. Notun content add korar shomoy Watch Button auto "On" thake
        // (chaile pore Watch Button tab theke Off kora jabe).
        if (!editingId) { payload.watchEnabled = true; } // Notun content-e Watch Button auto ON



        // নতুন content add করলে (edit নয়) সেটা সবসময় Serial #1-এ বসবে, আর যে item গুলোতে
        // আগে থেকে ম্যানুয়ালি Serial (display_order) দেওয়া আছে, তারা সবাই ১ ঘর করে পিছিয়ে
        // যাবে (2 → 3, 3 → 4 ...)। যাদের Serial এখনো Auto (display_order null), তাদের
        // ছোঁয়া হচ্ছে না - তারা নিজেদের existing (recency) ক্রমেই এই পিন করা item গুলোর নিচে থাকবে।
        if (!editingId) {
            submitBtn.textContent = 'Reordering serials...';
            // Supabase ekbar sorboccho 1000 row dey, tai sob page kore anchhi (na hole onek content-er serial thik hobe na)
            const pinnedMovies = [];
            for (let from = 0; ; from += 1000) {
                const { data: pageRows, error: pageErr } = await supabaseClient
                    .from('movies')
                    .select('id, display_order')
                    .not('display_order', 'is', null)
                    .order('id', { ascending: true })
                    .range(from, from + 999);
                if (pageErr) throw pageErr;
                if (!pageRows || pageRows.length === 0) break;
                pinnedMovies.push(...pageRows);
                if (pageRows.length < 1000) break;
            }

            if (pinnedMovies && pinnedMovies.length > 0) {
                // Sob manual serial ekbar sajiye 2,3,4... korchi (age-er duplicate ba gap thakleo ekhane thik hoye jabe)
                const sortedPinned = pinnedMovies.slice().sort((a, b) => Number(a.display_order) - Number(b.display_order));
                const renumberResults = await Promise.all(
                    sortedPinned.map((m, i) =>
                        supabaseClient.from('movies').update({ display_order: i + 2 }).eq('id', m.id)
                    )
                );
                const renumberError = renumberResults.find(r => r.error);
                if (renumberError) throw renumberError.error;
            }

            payload.display_order = 1;
            submitBtn.textContent = 'Saving...';
        }

        // Notun content add holey linkUpdatedAt stamp -> ei content 1 no-te thakbe
        const newContentStamp = new Date().toISOString();
        if (!editingId && linkUpdatedColumnExists()) payload.linkUpdatedAt = newContentStamp;

        let error;
        let insertedId = null;
        if (editingId) {
            ({ error } = await supabaseClient.from('movies').update(payload).eq('id', editingId));
        } else {
            const insertRes = await supabaseClient.from('movies').insert([payload]).select('id');
            error = insertRes.error;
            insertedId = insertRes.data && insertRes.data[0] ? insertRes.data[0].id : null;
        }

        if (error) throw error;

        // Edit-e content 1 no-te gele, ager chheye upore thaka manual serial-gulo 1 ghar niche sorbe (jemon notun add-e hoy)
        if (editingId && linkStampPatch.linkUpdatedAt) {
            await shiftManualSerialsForTop(editingId, null);
        }

        // Notun series add korle TMDB-te episode ekhono release holei auto ongoing
        if (!editingId && insertedId) {
            await autoSetOngoingForNewSeries(insertedId, payload.tmdbId, payload.tmdbType);
        }

        msgEl.textContent = editingId ? '✅ Content updated successfully!' : '✅ Content added successfully!';
        if (posterRefreshFailed) {
            msgEl.textContent += ' ⚠️ IMDb/TMDB ID was changed - no poster could be found automatically for the new ID, so the poster may be empty or still the old one. Please manually enter a valid poster link/file in the Poster Link field.';
        }
        msgEl.className = 'admin-form-msg success';

        await fetchMoviesFromSupabase();
        const adminSearchInput = document.getElementById('adminSearchInput');
        renderAdminDatabaseList(adminSearchInput ? adminSearchInput.value.trim() : '');
        resetAdminForm();

    } catch (err) {
        console.error('Admin submit error:', err);
        msgEl.textContent = '❌ Error: ' + (err && err.message ? err.message : 'Failed to save content.');
        msgEl.className = 'admin-form-msg error';
    } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = document.getElementById('adminEditingId').value ? 'Update Content' : 'Add Content';
    }
}

// ---------- Manage / Database list ----------

// Poster cache for the admin database list thumbnails (avoids refetching on every search keystroke)
const adminPosterCache = {};

async function fetchTmdbPosterQuick(movie) {
    if (!TMDB_API_KEY) return null;

    const cacheKey = movie.id ?? movie.tmdbId ?? movie.imdbId ?? movie.searchName ?? movie.title;
    if (cacheKey !== undefined && adminPosterCache.hasOwnProperty(cacheKey)) {
        return adminPosterCache[cacheKey];
    }

    let posterUrl = null;
    try {
        const mediaType = movie.tmdbType === 'tv' ? 'tv' : 'movie';
        let matchId = movie.tmdbId || null;
        const cleanImdbId = extractImdbId(movie.imdbId);

        if (!matchId && cleanImdbId) {
            const findRes = await fetchWithTimeout(`${TMDB_BASE_URL}/find/${cleanImdbId}?api_key=${TMDB_API_KEY}&external_source=imdb_id`, {}, 2500);
            if (findRes.ok) {
                const findData = await findRes.json();
                const hit = (findData.movie_results && findData.movie_results[0]) || (findData.tv_results && findData.tv_results[0]);
                if (hit) {
                    matchId = hit.id;
                    if (hit.poster_path) posterUrl = `https://image.tmdb.org/t/p/w92${hit.poster_path}`;
                }
            }
        }

        if (!posterUrl && matchId) {
            const detailRes = await fetchWithTimeout(`${TMDB_BASE_URL}/${mediaType}/${matchId}?api_key=${TMDB_API_KEY}`, {}, 2500);
            if (detailRes.ok) {
                const detailData = await detailRes.json();
                if (detailData.poster_path) posterUrl = `https://image.tmdb.org/t/p/w92${detailData.poster_path}`;
            }
        }

        if (!posterUrl && !matchId && (movie.title || movie.searchName)) {
            const cleanQuery = (movie.searchName || movie.title).replace(/\s*\([\d\-]+\)/g, '').trim();
            const searchRes = await fetchWithTimeout(`${TMDB_BASE_URL}/search/multi?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(cleanQuery)}`, {}, 2500);
            if (searchRes.ok) {
                const searchData = await searchRes.json();
                if (searchData && searchData.results && searchData.results.length > 0) {
                    const match = searchData.results.find(item => item.media_type === 'movie' || item.media_type === 'tv') || searchData.results[0];
                    if (match.poster_path) posterUrl = `https://image.tmdb.org/t/p/w92${match.poster_path}`;
                }
            }
        }

        // TMDB-e kono match/poster na paile, IMDb ID (othoba title) diye OMDb-o try koro
        if (!posterUrl && (cleanImdbId || movie.title || movie.searchName)) {
            const omdbQuery = cleanImdbId
                ? `i=${encodeURIComponent(cleanImdbId)}`
                : `t=${encodeURIComponent((movie.searchName || movie.title).replace(/\s*\([\d\-]+\)/g, '').trim())}`;
            const omdbRes = await fetchWithTimeout(`https://www.omdbapi.com/?${omdbQuery}&apikey=${OMDB_API_KEY}`, {}, 2500);
            if (omdbRes.ok) {
                const omdbData = await omdbRes.json();
                if (omdbData && omdbData.Response === "True" && omdbData.Poster && omdbData.Poster !== "N/A") {
                    posterUrl = omdbData.Poster;
                }
            }
        }
    } catch (err) {
        console.warn('TMDB poster quick-fetch failed for', movie.title, err);
    }

    if (cacheKey !== undefined) adminPosterCache[cacheKey] = posterUrl;
    return posterUrl;
}

// Edit-er shomoy IMDb/TMDB ID change/correct korle purono (bhul) auto-TMDB poster
// silently reuse na kore, notun ID diye fresh full-size poster fetch kora hoy.
// fetchTmdbPosterQuick theke alada rakha hoyeche karon oi function movie.id diye
// cache kore - shei cache use korle notun ID-r jonno abaro purono (id-based) cached
// poster-i ferot ashto. Eta kono cache use kore na, always fresh fetch kore.
async function fetchFreshTmdbPoster({ imdbId, tmdbId, tmdbType, title, searchName }) {
    if (!TMDB_API_KEY) return null;
    let posterUrl = null;
    try {
        const mediaType = tmdbType === 'tv' ? 'tv' : 'movie';
        let matchId = tmdbId || null;
        const cleanImdbId = extractImdbId(imdbId);

        if (!matchId && cleanImdbId) {
            const findRes = await fetchWithTimeout(`${TMDB_BASE_URL}/find/${cleanImdbId}?api_key=${TMDB_API_KEY}&external_source=imdb_id`, {}, 4000);
            if (findRes.ok) {
                const findData = await findRes.json();
                const hit = (findData.movie_results && findData.movie_results[0]) || (findData.tv_results && findData.tv_results[0]);
                if (hit) {
                    matchId = hit.id;
                    if (hit.poster_path) posterUrl = `https://image.tmdb.org/t/p/w500${hit.poster_path}`;
                }
            }
        }

        if (!posterUrl && matchId) {
            const detailRes = await fetchWithTimeout(`${TMDB_BASE_URL}/${mediaType}/${matchId}?api_key=${TMDB_API_KEY}`, {}, 4000);
            if (detailRes.ok) {
                const detailData = await detailRes.json();
                if (detailData.poster_path) posterUrl = `https://image.tmdb.org/t/p/w500${detailData.poster_path}`;
            }
        }

        if (!posterUrl && !matchId && (title || searchName)) {
            const cleanQuery = (searchName || title).replace(/\s*\([\d\-]+\)/g, '').trim();
            const searchRes = await fetchWithTimeout(`${TMDB_BASE_URL}/search/multi?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(cleanQuery)}`, {}, 4000);
            if (searchRes.ok) {
                const searchData = await searchRes.json();
                if (searchData && searchData.results && searchData.results.length > 0) {
                    const match = searchData.results.find(item => item.media_type === 'movie' || item.media_type === 'tv') || searchData.results[0];
                    if (match.poster_path) posterUrl = `https://image.tmdb.org/t/p/w500${match.poster_path}`;
                }
            }
        }

        if (!posterUrl && (cleanImdbId || title || searchName)) {
            const omdbQuery = cleanImdbId
                ? `i=${encodeURIComponent(cleanImdbId)}`
                : `t=${encodeURIComponent((searchName || title).replace(/\s*\([\d\-]+\)/g, '').trim())}`;
            const omdbRes = await fetchWithTimeout(`https://www.omdbapi.com/?${omdbQuery}&apikey=${OMDB_API_KEY}`, {}, 4000);
            if (omdbRes.ok) {
                const omdbData = await omdbRes.json();
                if (omdbData && omdbData.Response === "True" && omdbData.Poster && omdbData.Poster !== "N/A") {
                    posterUrl = omdbData.Poster;
                }
            }
        }
    } catch (err) {
        console.warn('fetchFreshTmdbPoster failed for', title, err);
    }
    return posterUrl;
}

function renderAdminDatabaseList(filter) {
    const container = document.getElementById('adminDatabaseList');
    if (!container) return;
    container.innerHTML = '';

    const q = (filter || '').toLowerCase().trim();
    const source = Array.isArray(allMovies) ? allMovies : [];
    const filtered = q ? source.filter(m => {
        const t = (m.title || '').toLowerCase();
        const sn = (m.searchName || '').toLowerCase();
        return t.includes(q) || sn.includes(q);
    }) : source;

    if (filtered.length === 0) {
        // movies data এখনো Supabase থেকে লোড হয়নি (page refresh এর ঠিক পরপর) —
        // তখন "No content found" না দেখিয়ে loading দেখাও, data চলে আসলে আবার রেন্ডার হবে
        container.innerHTML = moviesDataLoaded
            ? '<div class="admin-db-empty">No content found.</div>'
            : '<div class="admin-db-empty">Loading content...</div>';
        return;
    }

    // homepage-এ যে order দেখানো হয় (Serial দেওয়া item গুলো ঠিক সেই position-এ), এই লিস্টেও
    // ঠিক সেই একই order মেনে চলে - তাই পুরো source-এর উপর order বসিয়ে তারপর filter করা হচ্ছে
    const orderedSource = applyManualSerialPositions(source);
    const filteredIds = new Set(filtered.map(m => m.id));
    const sorted = orderedSource.filter(m => filteredIds.has(m.id));

    // যাদের Serial ম্যানুয়ালি সেট করা নেই, তাদের ঘরে খালি "Auto" না দেখিয়ে
    // এখন তারা homepage-এ ঠিক কত নম্বরে আছে (effective position) সেটাই দেখানো হবে,
    // যাতে অ্যাডমিন আগের/বর্তমান সিরিয়াল দেখে সহজে এডিট করে বদলাতে পারে
    const positionMap = new Map();
    orderedSource.forEach((m, idx) => positionMap.set(m.id, idx + 1));

    sorted.forEach(movie => {
        const card = document.createElement('div');
        card.className = 'admin-db-card';
        const cats = Array.isArray(movie.category) ? movie.category.join(', ') : (movie.category || '');
        const typeLabel = movie.tmdbType === 'tv' ? 'TV Series' : 'Movie';
        // Serial box-e homepage-er ekhon-kar position-i dekhano hoy (list-er order-er sathe sob somoy mile thakbe)
        const displaySerial = positionMap.get(movie.id) ?? (movie.display_order != null ? movie.display_order : '');
        card.innerHTML = `
            <img class="admin-db-thumb" src="${movie.poster || ADMIN_POSTER_PLACEHOLDER}" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${ADMIN_POSTER_PLACEHOLDER}';">
            <div class="admin-db-info">
                <div class="admin-db-title">${movie.title || 'Untitled'}</div>
                <div class="admin-db-meta">${typeLabel} · ${cats || 'No category'}</div>
                <div class="admin-db-order-row">
                    <label for="order-${movie.id}">Serial:</label>
                    <input type="number" id="order-${movie.id}" class="admin-db-order-input" placeholder="Auto" value="${displaySerial}">
                    <button type="button" class="admin-db-order-save-btn">Save</button>
                </div>
            </div>
            <div class="admin-db-actions">
                <button type="button" class="admin-db-edit-btn">Edit</button>
                <button type="button" class="admin-db-delete-btn">Delete</button>
            </div>
        `;
        card.querySelector('.admin-db-edit-btn').addEventListener('click', () => loadMovieIntoAdminForm(movie));
        card.querySelector('.admin-db-delete-btn').addEventListener('click', () => deleteMovieToTrash(movie));
        const orderInput = card.querySelector('.admin-db-order-input');
        const orderSaveBtn = card.querySelector('.admin-db-order-save-btn');
        orderSaveBtn.addEventListener('click', () => updateMovieDisplayOrder(movie, orderInput.value, orderSaveBtn));
        orderInput.addEventListener('keyup', (e) => { if (e.key === 'Enter') updateMovieDisplayOrder(movie, orderInput.value, orderSaveBtn); });
        container.appendChild(card);

        // No poster saved manually — auto-fetch a small poster thumbnail from TMDB
        if (!movie.poster) {
            const imgEl = card.querySelector('.admin-db-thumb');
            fetchTmdbPosterQuick(movie).then(url => {
                if (url && imgEl && imgEl.isConnected) {
                    imgEl.src = url;
                }
            });
        }
    });
}

// serial/display order manually সেট করা - ছোট নাম্বার আগে দেখাবে। খালি রাখলে/মুছে দিলে
// আবার site-এর default order (recently added আগে) ফিরে আসবে
// display_order অনুযায়ী allMovies-কে in-place সাজায় (ছোট নাম্বার আগে, তারপর যাদের
// serial সেট করা নেই তারা id descending অনুযায়ী - অর্থাৎ Supabase fetch-এর order-টাই মিরর করে)
function sortAllMoviesByDisplayOrder() {
    if (!Array.isArray(allMovies)) return;
    allMovies = applyManualSerialPositions(allMovies);
}

// currentFilteredMovies (যেটা এখন homepage-এ দেখানো হচ্ছে) কে allMovies-এর নতুন order
// অনুযায়ী পুনরায় সাজায় - filter/search এর ফলাফল একই থাকে, শুধু ক্রম আপডেট হয়
function reorderFilteredMoviesToMatchAllMovies() {
    if (!Array.isArray(currentFilteredMovies) || !Array.isArray(allMovies)) return;
    const orderIndex = new Map();
    allMovies.forEach((m, idx) => orderIndex.set(m.id, idx));
    currentFilteredMovies.sort((a, b) => (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0));
}

async function updateMovieDisplayOrder(movie, rawValue, btn) {
    const trimmed = String(rawValue ?? '').trim();
    const value = trimmed === '' ? null : parseInt(trimmed, 10);
    if (trimmed !== '' && Number.isNaN(value)) {
        showToast('❌ Enter only a number for the serial', 'error');
        return;
    }

    if (btn) { btn.disabled = true; btn.textContent = '...'; }
    try {
        // নতুন Serial number বসানো হলে (খালি করে Auto করা নয়), সেই নাম্বার এবং তার পরের
        // নাম্বারগুলোতে যাদের আগে থেকে Serial ম্যানুয়ালি বসানো আছে, তাদের সবাইকে ১ ঘর করে
        // পিছিয়ে দেওয়া হচ্ছে - যাতে দুটো item একই Serial নাম্বার নিয়ে duplicate না হয়ে যায়।
        // Manual serial-gulo sob shomoy 1,2,3... ferot thakbe (gap thakbe na).
        // Ei item-take oi serial-e bosiye baki manual item-gulo serial onushare sajiye, jegulo bodle geche shegulo-i save hoy.
        // Homepage-e ekhon ja dekhay (pinned + manual + auto) setar order-tai neya hoy, tarpor target ke bosano hoy
        const shown = applyManualSerialPositions(allMovies.slice());
        const without = shown.filter(m => String(m.id) !== String(movie.id));
        let newOrder;
        if (value === null) {
            newOrder = without;
        } else {
            const pos = Math.min(Math.max(value - 1, 0), without.length);
            newOrder = [...without.slice(0, pos), movie, ...without.slice(pos)];
        }
        // Manual serial-wala, target, ar tar upore thaka recently-pinned item-gulo-o ekhon thekei serial pabe (duplicate ar shift-er jonno)
        let lastKeepIdx = -1;
        newOrder.forEach((m, i) => {
            if (m.display_order != null || String(m.id) === String(movie.id)) lastKeepIdx = i;
        });
        const changes = [];
        newOrder.forEach((m, i) => {
            if (String(m.id) === String(movie.id)) return;
            const isManual = m.display_order != null;
            const isTopPinned = m.display_order == null && !!getPinDate(m) && i <= lastKeepIdx;
            if (!isManual && !isTopPinned) return;
            if (Number(m.display_order) !== i + 1) changes.push({ item: m, want: i + 1 });
        });
        const movieNewOrder = value === null ? null : newOrder.findIndex(m => String(m.id) === String(movie.id)) + 1;

        if (changes.length) {
            const results = await Promise.all(
                changes.map(c => supabaseClient.from('movies').update({ display_order: c.want }).eq('id', c.item.id))
            );
            const failed = results.find(r => r.error);
            if (failed) throw failed.error;
            changes.forEach(c => { c.item.display_order = c.want; });
        }

        // Manual serial bosale content ar "recent/pinned" thakbe na, tai linkUpdatedAt khali kori -
        // jate serial-i asol position hoy, pinned-er upor nirbhor na kore.
        const serialPatch = { display_order: movieNewOrder };
        if (linkUpdatedColumnExists()) serialPatch.linkUpdatedAt = null;
        const { error } = await supabaseClient
            .from('movies')
            .update(serialPatch)
            .eq('id', movie.id);
        if (error) throw error;

        movie.display_order = movieNewOrder;
        if (linkUpdatedColumnExists()) movie.linkUpdatedAt = null;

        // DB theke abar tule check kori: je serial diyechhi sheta-i ki sotti sotti position-e dekhachhe?
        await fetchMoviesFromSupabase();
        const shownNow = applyManualSerialPositions(allMovies);
        const posNow = shownNow.findIndex(m => String(m.id) === String(movie.id)) + 1;
        console.table(shownNow.slice(0, 12).map((m, i) => ({
            position: i + 1, title: m.title, dbSerial: m.display_order, recentlyUpdated: !!getPinDate(m)
        })));
        if (value !== null && posNow !== value) {
            showToast('⚠️ Saved serial ' + value + ', but it shows at position ' + posNow + '. Send a screenshot of the console table.', 'error');
        } else {
            showToast('✅ Serial updated for "' + (movie.title || 'this item') + '"');
        }

        // page reload chara-i live site-e (homepage grid) notun order shathe shathe dekhano
        sortAllMoviesByDisplayOrder();
        moviesList = [...allMovies];
        reorderFilteredMoviesToMatchAllMovies();
        renderMoviesByPage(currentFilteredMovies, currentPage || 1);

        const searchInput = document.getElementById('adminSearchInput');
        renderAdminDatabaseList(searchInput ? searchInput.value.trim() : '');
    } catch (err) {
        console.error('updateMovieDisplayOrder error:', err);
        showToast('❌ Save failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
        if (btn) { btn.disabled = false; btn.textContent = 'Save'; }
    }
}



async function fetchAdminNavItems() {
    if (typeof supabaseClient === 'undefined' || !supabaseClient) return [];
    try {
        const { data, error } = await supabaseClient.from('nav_items').select('*').order('order_index', { ascending: true });
        if (error) throw error;
        return data || [];
    } catch (err) {
        console.error('fetchAdminNavItems error:', err);
        return [];
    }
}

function buildNavParentSelectOptions(customItems) {
    let html = '<option value="">➕ Top Level (new main menu tab, next to SPORTS)</option>';
    html += '<optgroup label="Existing Menu Items">';
    STATIC_NAV_MANIFEST.forEach(m => {
        html += `<option value="${escapeAttr(m.id)}">${escapeHtml(m.label)}</option>`;
    });
    html += '</optgroup>';
    if (customItems.length) {
        html += '<optgroup label="Your Custom Items">';
        customItems.forEach(it => {
            html += `<option value="db:${it.id}">${escapeHtml(it.label)}</option>`;
        });
        html += '</optgroup>';
    }
    return html;
}

function getNavSiblings(items, item) {
    const pid = item.parent_id ?? null;
    const pmid = item.parent_manifest_id || null;
    return items
        .filter(x => (x.parent_id ?? null) === pid && (x.parent_manifest_id || null) === pmid)
        .sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0));
}

async function renderAdminNavList() {
    const listEl = document.getElementById('adminNavList');
    const selectEl = document.getElementById('adminNavParentSelect');
    if (!listEl || !selectEl) return;
    listEl.innerHTML = '<div class="admin-db-empty">Loading...</div>';

    const items = await fetchAdminNavItems();
    window.__customNavItems = items;
    selectEl.innerHTML = buildNavParentSelectOptions(items);

    if (!items.length) {
        listEl.innerHTML = '<div class="admin-db-empty">No custom navigation items have been added yet. Use the form above to add a new item.</div>';
        return;
    }

    const manifestLabel = {};
    STATIC_NAV_MANIFEST.forEach(m => { manifestLabel[m.id] = m.label.replace(/^—+\s*/, ''); });

    listEl.innerHTML = items.map(item => {
        let parentLabel = 'Top Level (main menu)';
        if (item.parent_manifest_id) parentLabel = manifestLabel[item.parent_manifest_id] || item.parent_manifest_id;
        else if (item.parent_id) {
            const p = items.find(x => x.id === item.parent_id);
            parentLabel = p ? p.label : ('#' + item.parent_id);
        }
        const siblings = getNavSiblings(items, item);
        const posIndex = siblings.findIndex(x => x.id === item.id);
        return `
            <div class="admin-db-card">
                <div class="admin-db-info">
                    <div class="admin-db-title">${escapeHtml(item.label)}</div>
                    <div class="admin-db-meta">Parent: ${escapeHtml(parentLabel)}${item.category_slug ? ' · slug: ' + escapeHtml(item.category_slug) : ' · (container/toggle only, not clickable)'}</div>
                </div>
                <div class="admin-db-actions">
                    <button type="button" class="admin-banner-move-btn" data-nav-move-id="${item.id}" data-dir="up" ${posIndex <= 0 ? 'disabled' : ''} title="Move earlier">▲</button>
                    <button type="button" class="admin-banner-move-btn" data-nav-move-id="${item.id}" data-dir="down" ${posIndex >= siblings.length - 1 ? 'disabled' : ''} title="Move later">▼</button>
                    <button type="button" class="admin-mini-btn" data-nav-edit-id="${item.id}" title="Edit this item">✏️ Edit</button>
                    <button type="button" class="admin-db-delete-btn" data-nav-delete-id="${item.id}">Delete</button>
                </div>
            </div>`;
    }).join('');

    listEl.querySelectorAll('[data-nav-move-id]').forEach(btn => {
        btn.addEventListener('click', () => moveAdminNavItem(parseInt(btn.getAttribute('data-nav-move-id'), 10), btn.getAttribute('data-dir')));
    });
    listEl.querySelectorAll('[data-nav-edit-id]').forEach(btn => {
        btn.addEventListener('click', () => editAdminNavItem(parseInt(btn.getAttribute('data-nav-edit-id'), 10)));
    });
    listEl.querySelectorAll('[data-nav-delete-id]').forEach(btn => {
        btn.addEventListener('click', () => deleteAdminNavItem(parseInt(btn.getAttribute('data-nav-delete-id'), 10)));
    });
}

// null hole notun item add hocche, kono id thakle sheita edit/update hocche
let adminNavEditingId = null;

function editAdminNavItem(id) {
    const items = window.__customNavItems || [];
    const item = items.find(x => x.id === id);
    if (!item) return;

    const parentSelect = document.getElementById('adminNavParentSelect');
    const labelInput = document.getElementById('adminNavLabelInput');
    const slugInput = document.getElementById('adminNavSlugInput');
    const bannerInput = document.getElementById('adminNavBannerInput');
    const addBtn = document.getElementById('adminNavAddBtn');
    const cancelBtn = document.getElementById('adminNavCancelEditBtn');
    if (!parentSelect || !labelInput) return;

    adminNavEditingId = id;
    parentSelect.value = item.parent_manifest_id ? item.parent_manifest_id : (item.parent_id ? 'db:' + item.parent_id : '');
    labelInput.value = item.label || '';
    if (slugInput) slugInput.value = item.category_slug || '';
    if (bannerInput) bannerInput.value = item.data_banner || '';
    if (addBtn) addBtn.textContent = '💾 Update Item';
    if (cancelBtn) cancelBtn.style.display = '';

    labelInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
    labelInput.focus();
}

function cancelEditAdminNavItem() {
    adminNavEditingId = null;
    const labelInput = document.getElementById('adminNavLabelInput');
    const slugInput = document.getElementById('adminNavSlugInput');
    const bannerInput = document.getElementById('adminNavBannerInput');
    const parentSelect = document.getElementById('adminNavParentSelect');
    const addBtn = document.getElementById('adminNavAddBtn');
    const cancelBtn = document.getElementById('adminNavCancelEditBtn');
    if (labelInput) labelInput.value = '';
    if (slugInput) slugInput.value = '';
    if (bannerInput) bannerInput.value = '';
    if (parentSelect) parentSelect.value = '';
    if (addBtn) addBtn.textContent = '➕ Add Item';
    if (cancelBtn) cancelBtn.style.display = 'none';
}

async function saveAdminNavItem() {
    const parentSelect = document.getElementById('adminNavParentSelect');
    const labelInput = document.getElementById('adminNavLabelInput');
    const slugInput = document.getElementById('adminNavSlugInput');
    const bannerInput = document.getElementById('adminNavBannerInput');
    if (!parentSelect || !labelInput) return;

    const label = labelInput.value.trim();
    if (!label) { showToast('❌ Label is required', 'error'); return; }

    const parentVal = parentSelect.value;
    let parent_id = null, parent_manifest_id = null;
    if (parentVal.startsWith('db:')) parent_id = parseInt(parentVal.slice(3), 10);
    else if (parentVal) parent_manifest_id = parentVal;

    const editingId = adminNavEditingId;
    const addBtn = document.getElementById('adminNavAddBtn');

    try {
        if (editingId) {
            // নিজেকেই নিজের parent বানানো আটকানো
            if (parent_id === editingId) { showToast('❌ An item cannot be its own parent', 'error'); return; }
            if (addBtn) { addBtn.disabled = true; addBtn.textContent = 'Updating...'; }

            const { error } = await supabaseClient.from('nav_items').update({
                parent_id,
                parent_manifest_id,
                label,
                category_slug: slugInput ? (slugInput.value.trim() || null) : null,
                data_banner: bannerInput ? (bannerInput.value.trim() || null) : null
            }).eq('id', editingId);
            if (error) throw error;

            showToast('✅ Navigation item updated');
            cancelEditAdminNavItem();
        } else {
            const items = window.__customNavItems || [];
            const siblings = items.filter(x => (x.parent_id ?? null) === parent_id && (x.parent_manifest_id || null) === parent_manifest_id);
            const maxOrder = siblings.reduce((max, x) => Math.max(max, x.order_index ?? -1), -1);

            if (addBtn) { addBtn.disabled = true; addBtn.textContent = 'Adding...'; }

            const { error } = await supabaseClient.from('nav_items').insert({
                parent_id,
                parent_manifest_id,
                label,
                category_slug: slugInput ? (slugInput.value.trim() || null) : null,
                data_banner: bannerInput ? (bannerInput.value.trim() || null) : null,
                order_index: maxOrder + 1
            });
            if (error) throw error;

            labelInput.value = '';
            if (slugInput) slugInput.value = '';
            if (bannerInput) bannerInput.value = '';
            showToast('✅ Navigation item added');
        }
        await renderAdminNavList();
        renderCustomNavItems();
    } catch (err) {
        console.error('saveAdminNavItem error:', err);
        showToast('❌ Save failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
    } finally {
        if (addBtn) { addBtn.disabled = false; addBtn.textContent = adminNavEditingId ? '💾 Update Item' : '➕ Add Item'; }
    }
}

async function deleteAdminNavItem(id) {
    const confirmed = await showConfirmModal('Do you want to delete this navigation item? All sub-items below it will also be deleted.', { confirmText: 'Delete', danger: true });
    if (!confirmed) return;
    try {
        const { error } = await supabaseClient.from('nav_items').delete().eq('id', id);
        if (error) throw error;
        if (adminNavEditingId === id) cancelEditAdminNavItem();
        showToast('✅ Deleted');
        await renderAdminNavList();
        renderCustomNavItems();
    } catch (err) {
        console.error('deleteAdminNavItem error:', err);
        showToast('❌ Delete failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
    }
}

async function moveAdminNavItem(id, direction) {
    const items = window.__customNavItems || [];
    const item = items.find(x => x.id === id);
    if (!item) return;
    const siblings = getNavSiblings(items, item);
    const idx = siblings.findIndex(x => x.id === id);
    const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (swapIdx < 0 || swapIdx >= siblings.length) return;
    const other = siblings[swapIdx];
    try {
        const a = item.order_index ?? 0, b = other.order_index ?? 0;
        const [{ error: e1 }, { error: e2 }] = await Promise.all([
            supabaseClient.from('nav_items').update({ order_index: b }).eq('id', item.id),
            supabaseClient.from('nav_items').update({ order_index: a }).eq('id', other.id)
        ]);
        if (e1 || e2) throw (e1 || e2);
        await renderAdminNavList();
        renderCustomNavItems();
    } catch (err) {
        console.error('moveAdminNavItem error:', err);
        showToast('❌ Move failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
    }
}



function getFeaturedSortedMovies() {
    const source = Array.isArray(allMovies) ? allMovies : [];
    return source
        .filter(m => m.featured === true)
        .sort((a, b) => (a.featured_order ?? 999) - (b.featured_order ?? 999));
}

// ---------- Trailer / Teaser tab (Database-er pashe alada tab - je kono movie/series-er
// jonno trailer/teaser YouTube link manually add/edit kora jay, puro Add/Edit Content
// form na khule-i. Series-er khetre proti-season alada trailer, movie-r khetre ekta
// shingle trailer link+thumbnail.) ----------

function renderAdminTrailerList(filter) {
    const container = document.getElementById('adminTrailerList');
    if (!container) return;
    container.innerHTML = '';

    const q = (filter || '').toLowerCase().trim();
    const source = Array.isArray(allMovies) ? allMovies : [];
    const filtered = q ? source.filter(m => {
        const t = (m.title || '').toLowerCase();
        const sn = (m.searchName || '').toLowerCase();
        return t.includes(q) || sn.includes(q);
    }) : source;

    if (filtered.length === 0) {
        container.innerHTML = moviesDataLoaded
            ? '<div class="admin-db-empty">No content found.</div>'
            : '<div class="admin-db-empty">Loading content...</div>';
        return;
    }

    filtered.forEach(movie => {
        const isTv = movie.tmdbType === 'tv';
        const card = document.createElement('div');
        card.className = 'admin-db-card admin-trailer-card';
        card.innerHTML = `
            <img class="admin-db-thumb" src="${movie.poster || ADMIN_POSTER_PLACEHOLDER}" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${ADMIN_POSTER_PLACEHOLDER}';">
            <div class="admin-db-info">
                <div class="admin-db-title">${escapeHtml(movie.title || 'Untitled')}</div>
                <div class="admin-db-meta">${isTv ? 'TV Series' : 'Movie'}</div>
                ${isTv ? `
                <div class="admin-trailer-season-rows"></div>
                <button type="button" class="admin-add-row-btn admin-trailer-add-season-btn">+ Add Season Trailer</button>
                ` : `
                <div class="admin-trailer-movie-row">
                    <input type="text" class="admin-trailer-movie-link" placeholder="YouTube Trailer/Teaser link or video ID" value="${escapeAttr(movie.trailerLink || '')}">
                    <input type="text" class="admin-trailer-movie-thumb" placeholder="Thumbnail link (optional)" value="${escapeAttr(movie.trailerThumb || '')}"><button type="button" class="admin-img-upload-btn">📁 Upload thumbnail</button>
                </div>
                `}
            </div>
            <div class="admin-db-actions">
                <button type="button" class="admin-watch-state-pill admin-trailer-state-pill ${movie.trailerEnabled === false ? 'off' : 'on'}" title="Trailer On/Off toggle">${movie.trailerEnabled === false ? '🚫 Off' : '🎬 On'}</button>
                <span class="admin-mini-btn admin-trailer-save-btn admin-autosave-status" aria-live="polite">Saved</span>
            </div>
        `;
        card.classList.toggle('is-trailer-off', movie.trailerEnabled === false);

        // Trailer On/Off pill - click korle shathe shathe save hoy (alada Save lage na).
        const trailerPill = card.querySelector('.admin-trailer-state-pill');
        trailerPill.addEventListener('click', () => toggleAdminTrailerEnabled(movie, card, trailerPill));

        if (isTv) {
            const rowsContainer = card.querySelector('.admin-trailer-season-rows');
            const saveBtnEl = card.querySelector('.admin-trailer-save-btn');
            const existing = Array.isArray(movie.seasonTrailers) ? movie.seasonTrailers : [];
            if (existing.length > 0) {
                existing.forEach(st => addAdminTrailerSeasonRow(rowsContainer, st));
            } else {
                addAdminTrailerSeasonRow(rowsContainer);
            }
            const addBtn = card.querySelector('.admin-trailer-add-season-btn');
            addBtn.addEventListener('click', () => addAdminTrailerSeasonRow(rowsContainer));

            // Season trailer row-gula dynamic-bhabe add/remove hoy, tai "blur"
            // (bubble kore na) er bodole "focusout" (bubble kore) event
            // delegation-e ekbar-i rowsContainer-e listener boshano hoy - notun
            // row add korleও alada kore attach korte hoy na. Shudhu Link/Thumb
            // field-e (Season number-e na, karon notun row-e seta age-thekei
            // auto-fill kora thake, chuye gele-i premature "link dao" error
            // dekhabe) blur/Enter korleই auto-save hoy. Row remove ("✕") korleও
            // shathe shathe save hoye jay, jate manually Save-e chapা na lagে.
            rowsContainer.addEventListener('focusout', (e) => {
                if (!e.target.matches('.admin-season-trailer-link, .admin-season-trailer-thumb')) return;
                saveAdminTrailerSettings(movie, card, saveBtnEl);
            });
            rowsContainer.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter') return;
                if (!e.target.matches('.admin-season-trailer-link, .admin-season-trailer-thumb')) return;
                e.preventDefault();
                e.target.blur();
            });
            rowsContainer.addEventListener('click', (e) => {
                if (!e.target.matches('.admin-row-remove-btn')) return;
                saveAdminTrailerSettings(movie, card, saveBtnEl);
            });
        } else {
            // Movie (TV series na) hole - Trailer link ar Thumbnail link field-e
            // likhe blur (field-er baire click) korle othoba Enter chaplei —
            // Save button-e chapa na diyeo — auto-save hoye jabe. Value age
            // theke jeta save kora chilo tar shathe mile gele abar save hobe na.
            const saveBtnEl = card.querySelector('.admin-trailer-save-btn');
            const linkInput = card.querySelector('.admin-trailer-movie-link');
            const thumbInput = card.querySelector('.admin-trailer-movie-thumb');
            const makeFieldAutoSave = (inputEl, savedValueGetter) => {
                const trigger = () => {
                    const newVal = inputEl.value.trim() || null;
                    if (newVal === savedValueGetter()) return;
                    saveAdminTrailerSettings(movie, card, saveBtnEl);
                };
                inputEl.addEventListener('blur', trigger);
                inputEl.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        inputEl.blur();
                    }
                });
            };
            makeFieldAutoSave(linkInput, () => movie.trailerLink || null);
            makeFieldAutoSave(thumbInput, () => movie.trailerThumb || null);
        }

        container.appendChild(card);

        if (!movie.poster) {
            const imgEl = card.querySelector('.admin-db-thumb');
            fetchTmdbPosterQuick(movie).then(url => {
                if (url && imgEl && imgEl.isConnected) imgEl.src = url;
            });
        }
    });
}

// Ekta card-er bhitore notun ekta Season Trailer row jog kore (Add/Edit form-er
// addSeasonTrailerRow()-er moto UI, kintu ei tab-e ekshathe onek card thakte pare
// bole global #adminSeasonTrailersList-er bodole nijer container-e kaj kore).
function addAdminTrailerSeasonRow(container, data) {
    if (!container) return;
    data = data || {};
    const nextSeasonGuess = data.season || (container.children.length + 1);
    const row = document.createElement('div');
    row.className = 'admin-link-row admin-season-trailer-row';
    row.innerHTML = `
        <input type="number" min="1" class="admin-season-trailer-num" placeholder="Season" value="${escapeAttr(nextSeasonGuess)}">
        <input type="text" class="admin-season-trailer-link" placeholder="YouTube link or video ID" value="${escapeAttr(data.link)}">
        <input type="text" class="admin-season-trailer-thumb" placeholder="Thumbnail link (optional)" value="${escapeAttr(data.thumb)}"><button type="button" class="admin-img-upload-btn">📁 Upload thumbnail</button>
        <button type="button" class="admin-row-remove-btn">✕</button>
    `;
    row.querySelector('.admin-row-remove-btn').addEventListener('click', () => row.remove());
    container.appendChild(row);
}

// Card-er bhitorer season-trailer row gula theke data collect kore - Add/Edit
// form-er collectSeasonTrailers()-er moto-i validation (bhul/khali link thakle
// clear error dekhabe, chupchap kono row skip korbe na).
function collectAdminTrailerSeasonRows(card) {
    const rows = card.querySelectorAll('.admin-trailer-season-rows .admin-season-trailer-row');
    const result = [];
    rows.forEach(row => {
        const seasonRaw = row.querySelector('.admin-season-trailer-num').value.trim();
        const link = row.querySelector('.admin-season-trailer-link').value.trim();
        const thumb = row.querySelector('.admin-season-trailer-thumb').value.trim();

        // Link ar Thumbnail duitai khali - ei row-ta khali/unused (notun
        // add kora row hole "Season" number-o auto-fill kora thake, tao
        // real kono content na thakle chupchap skip - error dekhano hoy na).
        if (!link && !thumb) return;

        const seasonNum = parseInt(seasonRaw, 10);
        if (!seasonRaw || Number.isNaN(seasonNum) || seasonNum < 1) {
            throw new Error(`Please enter a valid "Season" number (1 or higher) for the Season Trailer row - it is needed for the link/thumbnail "${link || thumb || '(empty)'}".`);
        }
        // Link na diyeও shudhu Thumbnail-i deya jete pare - tokhon video-r
        // jonno auto (TMDB/YouTube) trailer-i use hobe, kintu thumbnail-ta
        // admin-er deya custom-ta-i dekhabe (ei row-take r khali "link nei"
        // bole error dekhiye reject kora hoy na).
        if (link && !extractYoutubeVideoId(link)) {
            throw new Error(`Could not extract a valid YouTube video ID from the Season ${seasonNum} Trailer Link ("${link}") - please check the link again.`);
        }

        result.push({ season: seasonNum, link: link || null, thumb: thumb || null });
    });
    return result;
}

// Trailer/Teaser tab-er card-e "On/Off" pill-e click korle - trailerEnabled
// value ulte diye (Off = trailer box-i user-er modal-e dekha jabe na) shathe shathe
// Supabase-e save kore.
async function toggleAdminTrailerEnabled(movie, card, pill) {
    if (!movie || !movie.id || pill.disabled) return;
    const newValue = movie.trailerEnabled === false; // ekhon Off chilo -> On hobe, othoba ulta
    pill.disabled = true;
    try {
        const { error } = await supabaseClient.from('movies').update({ trailerEnabled: newValue }).eq('id', movie.id);
        if (error) throw error;
        movie.trailerEnabled = newValue;
        pill.classList.toggle('on', newValue);
        pill.classList.toggle('off', !newValue);
        pill.textContent = newValue ? '🎬 On' : '🚫 Off';
        card.classList.toggle('is-trailer-off', !newValue);
        showToast((newValue ? '🎬 Trailer On' : '🚫 Trailer Off') + ' for "' + (movie.title || 'this item') + '"');
    } catch (err) {
        console.error('Toggle trailer error:', err);
        showToast('❌ Save failed: ' + friendlyTrailerToggleError(err), 'error');
    } finally {
        pill.disabled = false;
    }
}

// Save button-e click korle - series hole shob season-trailer row collect kore
// "seasonTrailers" column-e, movie hole shingle "trailerLink"/"trailerThumb"
// column-e shorashori update kore dey (puro Add/Edit form na khule-i).
async function saveAdminTrailerSettings(movie, card, btn) {
    if (!movie || !movie.id) return;
    const isTv = movie.tmdbType === 'tv';
    btn.disabled = true;
    btn.textContent = 'Saving...';

    try {
        let payload;
        let parsedSeasonTrailers = null;
        if (isTv) {
            parsedSeasonTrailers = collectAdminTrailerSeasonRows(card);
            payload = { seasonTrailers: JSON.stringify(parsedSeasonTrailers) };
        } else {
            const linkRaw = card.querySelector('.admin-trailer-movie-link').value.trim() || null;
            const thumbRaw = card.querySelector('.admin-trailer-movie-thumb').value.trim() || null;
            if (linkRaw && !extractYoutubeVideoId(linkRaw)) {
                throw new Error('Please enter a valid YouTube link or video ID for the Trailer Link - no video ID could be extracted from it.');
            }
            payload = { trailerLink: linkRaw, trailerThumb: thumbRaw };
        }

        // Content update (trailer/watch change) holeo content 1 no-te jabe, purono serial-er upor-er manual item-gulo ek ghar niche sorbe
        const stampTop = linkUpdatedColumnExists();
        const prevSerialTop = movie.display_order;
        if (stampTop) payload = { ...payload, linkUpdatedAt: new Date().toISOString(), display_order: 1 };

        const { error } = await supabaseClient.from('movies').update(payload).eq('id', movie.id);
        if (error) throw error;
        if (stampTop) {
            await shiftManualSerialsForTop(movie.id, null);
            movie.linkUpdatedAt = payload.linkUpdatedAt;
            movie.display_order = null;
        }

        // Local cache (allMovies)-o update kore dao, jate tab abar render korle
        // ba movie-r modal khullei notun data shathe shathe dekha jay.
        if (isTv) {
            movie.seasonTrailers = parsedSeasonTrailers;
        } else {
            movie.trailerLink = payload.trailerLink;
            movie.trailerThumb = payload.trailerThumb;
        }

        showToast('✅ Trailer saved for "' + (movie.title || 'this item') + '"');
        btn.textContent = 'Saved';
    } catch (err) {
        console.error('Save trailer error:', err);
        showToast('❌ Save failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
        // Explicit "Save" button-er bodole ekhon ekta chhoto status indicator
        // (jeta klik-e save hoy na, karon shob field-i blur/change-e nijeই
        // auto-save hoy) - tai save fail korleo eikhane "Retry" showing kore
        // kono lav nei (click-e kichu hobe na), tai just error-state dekhano
        // hoy, textContent "Save" na reverting kore.
        btn.textContent = '⚠️ Save failed';
    } finally {
        btn.disabled = false;
    }
}

// ---------- "Watch Button" tab: per-item Watch On/Off + custom link, without
// opening the full Add/Edit Content form (thik Trailer/Teaser tab-er moto-i
// pattern) ----------

// TV series-er khetre - ekta shingle "Custom watch link" field-er bodole,
// Trailer tab-er "Season Trailer" row-er moto-i - proti season-er jonno alada
// Watch link (chaile Thumbnail-o) deyar sujog thake (jehetu series-er khetre
// alada-alada season-e alada video/link/thumbnail lagte pare, ekta flat link
// diye shob season cover kora jaay na). Kono season-e alada Thumbnail na
// dile, upore-r global "Custom watch thumbnail" field (thakle) fallback
// hishebe byabohar hoy.
// TV series-er khetre - proti "row" ekta season-er GOTA-season-wide link
// (Episode field khali rakhle) OTHOBA ekta nirdishto EPISODE-er jonno alada
// link (Episode number dile) hote pare - jate admin chaile shudhu "Season 1"
// bole ekta shingle link diye pura season cover korte pare, abar chaile
// proti episode-er jonno alada-alada link-o (S1E1, S1E2, S1E3...) ekta-ekta
// kore add korte pare.
//
// Compact "Season" dropdown design: sob season/episode row ekshathe boro
// list-e na dekhiye, upore ekta Season dropdown ("Season 1 (3 EP)" moto)
// diye SHUDHU currently-selected season-er episode row-gula-i dekhano hoy -
// baki season-er row-gula DOM-e thekei jay (data hariye jay na, save-o hoy),
// shudhu hide thake - jaiga onek kom lage, Netflix/streaming site-er
// season-picker-er moto-i. Prottek row-e "Season" number input-ta thake
// (collectAdminWatchSeasonRows()-e portho, tai remove kora hoyni) kintu
// CSS diye visually hide kora - season nirbachon dropdown diye-i hoy, row-er
// nijer moddhe na.
function addAdminWatchSeasonRow(container, data, forcedSeason, fallbackPoster) {
    if (!container) return;
    data = data || {};
    let seasonVal = (data.season != null && data.season !== '') ? data.season : forcedSeason;
    if (seasonVal == null || seasonVal === '') seasonVal = 1;

    // Save kora row-e admin-er nijer lekha TEXT label (epLabel) thakle
    // seta-i input-e ferot dekhano hoy, na hole shudhu episode number.
    let episodeGuess = (data.epLabel != null && String(data.epLabel).trim()) ? String(data.epLabel).trim() : data.episode;
    if (episodeGuess == null || episodeGuess === '') {
        // Ei season-e already koyta episode row ache, tar modhye shobcheye
        // boro episode number-er porerta-i guess kora hoy (notun "+ Add
        // Episode" click-e sadharonoto eta-i cai).
        const existingRows = Array.from(container.querySelectorAll('.admin-season-watch-row'))
            .filter(r => r.getAttribute('data-season') === String(seasonVal));
        let maxEp = 0;
        existingRows.forEach(r => {
            const epVal = parseInt(r.querySelector('.admin-episode-watch-num').value, 10);
            if (Number.isFinite(epVal) && epVal > maxEp) maxEp = epVal;
        });
        episodeGuess = maxEp > 0 ? maxEp + 1 : '';
    }

    // Row-er bam-dik-e ekta choto "live preview" thumbnail thake - Thumbnail
    // link field-e ki deya ache (na dile, movie-r nijer poster fallback
    // hishebe) shei image-i eikhane dekhano hoy, r tar right-top corner-e
    // "EP {number}" badge-ta bosano thake - Episode number field change
    // korle shathe shathe (typing-er shomoyi) ei badge-o auto update hoy,
    // tai admin shathe shathe bujhte pare frontend-e eta exactly kemon
    // dekhabe.
    const previewFallback = (fallbackPoster && String(fallbackPoster).trim()) || ADMIN_POSTER_PLACEHOLDER;
    const initialPreviewSrc = (data.thumb && String(data.thumb).trim()) || previewFallback;

    const row = document.createElement('div');
    row.className = 'admin-link-row admin-season-watch-row';
    row.setAttribute('data-season', seasonVal);
    row.setAttribute('data-fallback-poster', previewFallback);
    row.innerHTML = `
        <div class="admin-episode-thumb-preview">
            <img class="admin-episode-thumb-preview-img" src="${escapeAttr(initialPreviewSrc)}" alt="" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${ADMIN_POSTER_PLACEHOLDER}';">
            <span class="admin-episode-thumb-badge" style="${episodeGuess ? '' : 'display:none;'}">EP ${escapeHtml(String(episodeGuess || ''))}</span>
        </div>
        <input type="number" min="1" class="admin-season-watch-num admin-watch-hidden-field" value="${escapeAttr(seasonVal)}" tabindex="-1" aria-hidden="true">
        <input type="text" class="admin-episode-watch-num" placeholder="Ep (number ba text)" value="${escapeAttr(episodeGuess)}">
        <input type="text" class="admin-season-watch-link" placeholder="Custom watch/embed link" value="${escapeAttr(data.link)}">
        <input type="text" class="admin-season-watch-thumb" placeholder="Thumbnail link (optional)" value="${escapeAttr(data.thumb)}"><button type="button" class="admin-img-upload-btn">📁 Upload thumbnail</button>
        <button type="button" class="admin-row-remove-btn">✕</button>
    `;
    row.querySelector('.admin-row-remove-btn').addEventListener('click', () => {
        const card = row.closest('.admin-db-card');
        const removedSeason = row.getAttribute('data-season');
        row.remove();
        if (card) {
            refreshAdminWatchSeasonSelect(card);
            const seasonSelectEl = card.querySelector('.admin-watch-season-select');
            const activeSeason = seasonSelectEl ? parseInt(seasonSelectEl.value, 10) : parseInt(removedSeason, 10);
            updateAdminWatchSeasonBadgeUI(card, activeSeason);
            updateAdminWatchSeasonLabelUI(card, activeSeason);
        }
    });

    // Thumbnail link field-e typing korar shathe shathe (khali korle
    // fallback poster-e ferot giye) preview image-o live update hoy.
    const previewImg = row.querySelector('.admin-episode-thumb-preview-img');
    row.querySelector('.admin-season-watch-thumb').addEventListener('input', (e) => {
        const val = e.target.value.trim();
        previewImg.src = val || row.getAttribute('data-fallback-poster') || ADMIN_POSTER_PLACEHOLDER;
    });

    // Episode number field-e typing korar shathe shathe badge-o live update
    // hoy - khali rakhle (gota-season-wide link) badge lukiye jay.
    const previewBadge = row.querySelector('.admin-episode-thumb-badge');
    row.querySelector('.admin-episode-watch-num').addEventListener('input', (e) => {
        const val = e.target.value.trim();
        if (val) {
            // Shudhu number dile age-r moto-i "EP 3" dekhay, kintu admin jodi
            // nijer kono TEXT (jemon "Finale", "EP 3 (Hindi)") likhe - tahole
            // shei lekha-take-i hubohu badge hishebe dekhano hoy.
            previewBadge.textContent = /^\d+$/.test(val) ? `EP ${val}` : val;
            previewBadge.style.display = '';
        } else {
            previewBadge.style.display = 'none';
        }
    });

    container.appendChild(row);
    return row;
}

// Season-er episode row-gular "Ep" number field theke (2-er beshi row thakle)
// min-max range ber kore "EP-(01-02)" moto ekta auto-suggested label banay -
// admin nijer kono custom label na dile, eta-i frontend-e byabohar hobe
// (getManualSeasonWatchBadge()-e ekই logic mirror kora ache).
function computeAutoWatchSeasonBadge(rowsContainer, seasonNum) {
    if (!rowsContainer || seasonNum == null || Number.isNaN(Number(seasonNum))) return '';
    const rows = Array.from(rowsContainer.querySelectorAll('.admin-season-watch-row'))
        .filter(r => r.getAttribute('data-season') === String(seasonNum));
    const epNums = rows
        .map(r => parseInt(r.querySelector('.admin-episode-watch-num').value, 10))
        .filter(n => Number.isFinite(n));
    if (epNums.length < 2) return '';
    const min = Math.min(...epNums);
    const max = Math.max(...epNums);
    const pad = n => String(n).padStart(2, '0');
    return min === max ? `EP-${pad(min)}` : `EP-(${pad(min)}-${pad(max)})`;
}

// "Poster label" input-take current-active season-er shathe sync rakhe -
// shudhu tokhon-i show kora hoy jokhon shei season-e 1-er beshi episode row
// thake (na hole - shingle episode/gota-season link-e alada label-er dorkar
// nei), ar value-o (admin-er save kora custom label thakle seta, na hole
// khali - auto-suggestion shudhu placeholder hishebe dekhano hoy) thik kore
// dey.
function updateAdminWatchSeasonBadgeUI(card, seasonNum) {
    if (!card) return;
    const badgeInput = card.querySelector('.admin-watch-season-badge-input');
    const rowsContainer = card.querySelector('.admin-watch-season-rows');
    if (!badgeInput) return;
    if (!rowsContainer || seasonNum == null || Number.isNaN(Number(seasonNum))) {
        badgeInput.style.display = 'none';
        return;
    }
    const rowCount = rowsContainer.querySelectorAll(`.admin-season-watch-row[data-season="${seasonNum}"]`).length;
    if (rowCount <= 1) {
        badgeInput.style.display = 'none';
        return;
    }
    const badges = card._watchSeasonBadges || (card._watchSeasonBadges = {});
    badgeInput.style.display = '';
    badgeInput.setAttribute('data-active-season', seasonNum);
    badgeInput.value = badges[seasonNum] || '';
    const autoSuggestion = computeAutoWatchSeasonBadge(rowsContainer, seasonNum);
    badgeInput.placeholder = autoSuggestion
        ? `Poster label (optional) — leave blank for auto "${autoSuggestion}"`
        : 'Poster label for this season (optional) — e.g. EP-(01-02)';
}

// "Season name" input-take current-active season-er shathe sync rakhe -
// (Episode field-e admin je-bhabe number-er bodole nijer kono TEXT likhte
// pare, ek-i rokom bhabe ei field-e Season-er jonno-o nijer kono custom
// nam/text likhte pare - jemon "Season 5" na likhe "সিজন ৫" ba "Bachelor
// Point S5" - Season dropdown-e Season number-er bodole eta-i dekhabe).
// Badge input-er ulTo - eta shobshomoy dekhano hoy (episode shonkha
// nirbishesheh), karon 1-ta episode thakleo season-er nijer ekTa nam thakte
// pare.
function updateAdminWatchSeasonLabelUI(card, seasonNum) {
    if (!card) return;
    const labelInput = card.querySelector('.admin-watch-season-label-input');
    if (!labelInput) return;
    if (seasonNum == null || Number.isNaN(Number(seasonNum))) {
        labelInput.style.display = 'none';
        return;
    }
    const labels = card._watchSeasonLabels || (card._watchSeasonLabels = {});
    labelInput.style.display = '';
    labelInput.setAttribute('data-active-season', seasonNum);
    labelInput.value = labels[seasonNum] || '';
    labelInput.placeholder = `Season name (optional) — leave blank for auto "Season ${seasonNum}"`;
}


// list ar proti-season-e koyta episode row ache seta ber kore, Season
// dropdown-take notun kore populate kore ("Season X (Y EP)" format-e) - ar
// tarpor shudhu currently-active season-er row-gula-i dekhay (baki-gula hide
// kore dey). Row add/remove hole, ba card prothom render howar shomoy - ei
// function-i call kora hoy, jate dropdown-ta shobshomoy actual row-data-r
// shathe sync-e thake.
function refreshAdminWatchSeasonSelect(card, preferredSeason) {
    const rowsContainer = card.querySelector('.admin-watch-season-rows');
    const selectEl = card.querySelector('.admin-watch-season-select');
    if (!rowsContainer || !selectEl) return;

    const rows = Array.from(rowsContainer.querySelectorAll('.admin-season-watch-row'));
    const seasonCounts = {};
    rows.forEach(r => {
        const s = r.getAttribute('data-season');
        if (!s) return;
        seasonCounts[s] = (seasonCounts[s] || 0) + 1;
    });
    const seasons = Object.keys(seasonCounts).map(Number).sort((a, b) => a - b);

    if (seasons.length === 0) {
        selectEl.innerHTML = '';
        return;
    }

    const wantedSeason = preferredSeason != null ? preferredSeason : parseInt(selectEl.value, 10);
    const activeSeason = seasons.includes(wantedSeason) ? wantedSeason : seasons[seasons.length - 1];

    selectEl.innerHTML = seasons.map(s =>
        `<option value="${s}" ${s === activeSeason ? 'selected' : ''}>Season ${s} (${seasonCounts[s]} EP)</option>`
    ).join('');

    filterAdminWatchRowsBySeason(rowsContainer, activeSeason);
}

// Shudhu "seasonNum"-er row-gula-i dekhay, baki shob season-er row-gula
// (DOM-e thekei jay, delete hoy na - collectAdminWatchSeasonRows()-e save
// korar shomoy shobkota-i porha hoy) hide kore dey.
function filterAdminWatchRowsBySeason(rowsContainer, seasonNum) {
    rowsContainer.querySelectorAll('.admin-season-watch-row').forEach(r => {
        r.style.display = (r.getAttribute('data-season') === String(seasonNum)) ? '' : 'none';
    });
}

// Card-er bhitorer season-watch row gula theke data collect kore -
// collectAdminTrailerSeasonRows()-er moto-i pattern, shudhu YouTube-video-ID
// validation nei (Watch link jekono embed URL hote pare, shudhu YouTube na).
// Link na diyeও shudhu Thumbnail-i deya jete pare (Trailer tab-er thumb-only
// support-er moto-i) - tokhon video-r jonno auto/global watch link-i use
// hobe, kintu thumbnail-ta shei season-er jonno custom-ta-i dekhabe. Episode
// field khali rakhle - eta shei GOTA season-er jonno (shob episode-e) kaj
// korbe; nirdishto episode number dile - shudhu shei episode-er jonno-i
// (onno episode-e noy) kaj korbe.
function collectAdminWatchSeasonRows(card) {
    const rows = card.querySelectorAll('.admin-watch-season-rows .admin-season-watch-row');
    const seasonBadges = card._watchSeasonBadges || {};
    const seasonLabels = card._watchSeasonLabels || {};
    const result = [];
    // Proti season-e kon kon episode number already byabohar hoye geche -
    // shudhu-text ("Finale" moto) row-e automatic number assign korar shomoy
    // eta lage, jate duiTa row-e ekই number na pore.
    const usedEpisodeNumbersBySeason = {};
    rows.forEach(row => {
        const seasonRaw = row.querySelector('.admin-season-watch-num').value.trim();
        const episodeRaw = row.querySelector('.admin-episode-watch-num').value.trim();
        const link = row.querySelector('.admin-season-watch-link').value.trim();
        const thumb = row.querySelector('.admin-season-watch-thumb').value.trim();

        // Link ar Thumbnail duitai khali - ei row-ta khali/unused (notun add
        // kora row hole "Season" number-o auto-fill kora thake, tao real
        // kono content na thakle chupchap skip - error dekhano hoy na).
        if (!link && !thumb) return;

        const seasonNum = parseInt(seasonRaw, 10);
        if (!seasonRaw || Number.isNaN(seasonNum) || seasonNum < 1) {
            throw new Error(`Please enter a valid "Season" number (1 or higher) for the Watch Link row - it is needed for the link/thumbnail "${link || thumb || '(empty)'}".`);
        }

        // "Episode" field-e ekhon shudhu number na - je kono TEXT-o lekha jay
        // (jemon "Finale", "EP 3 (Hindi)", "Special"). Bhitore-bhitore protiTa
        // episode-er ekTa unique NUMBER lage (oi number diye-i link/thumbnail
        // khuje ber kora hoy, ar dropdown-er order thik thake) - tai:
        //   - Text-er modhye kono number thakle (jemon "EP 3 (Hindi)" -> 3)
        //     shei number-take-i episode number dhora hoy.
        //   - Puro-i text hole (kono number nei) - oi season-e ekhono byabohar
        //     hoyni emon shobcheye choto number automatic assign kora hoy.
        //   - Admin jodi shudhu-i number likhe, age-r moto-i shob kaj kore.
        // Ar admin-er lekha mul text-ta "epLabel" hishebe save hoy - frontend-e
        // Episode dropdown ar poster-er badge-e hubohu ei lekha-i dekhabe.
        let episodeNum = null;
        let episodeLabel = null;
        if (episodeRaw) {
            const usedEpNums = usedEpisodeNumbersBySeason[seasonNum] || (usedEpisodeNumbersBySeason[seasonNum] = new Set());
            const numMatch = episodeRaw.match(/\d+/);
            if (numMatch) {
                const parsed = parseInt(numMatch[0], 10);
                if (Number.isFinite(parsed) && parsed >= 1) episodeNum = parsed;
            }
            if (episodeNum == null) {
                let next = 1;
                while (usedEpNums.has(next)) next++;
                episodeNum = next;
            }
            usedEpNums.add(episodeNum);
            if (!/^\d+$/.test(episodeRaw)) episodeLabel = episodeRaw;
        }

        // Admin ei season-er jonno kono custom "poster label" (jemon
        // "EP-(01-02)") diye thakle - shei season-er PROTI row-e-i eta
        // attach kore rakha hoy (redundant kintu simple), jate kono ekta
        // nirdishto episode-er link-o (jekhan theke-i frontend-e default
        // thumbnail resolve hoy) shei label-take khuje pete pare.
        const badge = seasonBadges[seasonNum] || null;

        // Thik ekই bhabe - kono custom "Season name" (jemon "সিজন ৫") deya
        // thakle, seta-o proti row-e attach kore rakha hoy.
        const seasonLabel = seasonLabels[seasonNum] || null;

        result.push({ season: seasonNum, episode: episodeNum, epLabel: episodeLabel, link: link || null, thumb: thumb || null, badge, seasonLabel });
    });
    return result;
}


// ---------- Watch Button tab: default server for ALL titles ----------
const WATCH_SERVER_SQL = 'alter table public.movies add column if not exists "watchServer" smallint; alter table public.movies add column if not exists "watchServerManual" boolean default false;';

function watchServerColumnExists() {
    return Array.isArray(allMovies) && allMovies.length > 0
        && Object.prototype.hasOwnProperty.call(allMovies[0], 'watchServer')
        && Object.prototype.hasOwnProperty.call(allMovies[0], 'watchServerManual');
}

function refreshWatchBulkServerUI() {
    const statusEl = document.getElementById('adminWatchBulkStatus');
    const btns = document.querySelectorAll('.admin-watch-bulk-server .admin-watch-server-btn');
    if (!statusEl) return;
    const list = Array.isArray(allMovies) ? allMovies : [];
    if (list.length && !watchServerColumnExists()) {
        statusEl.innerHTML = 'Run once in the Supabase SQL editor: <code>' + escapeHtml(WATCH_SERVER_SQL) + '</code>';
        statusEl.classList.add('warn');
        btns.forEach(b => b.classList.remove('active'));
        return;
    }
    statusEl.classList.remove('warn');
    const serverOf = m => [2, 3].includes(Number(m.watchServer)) ? Number(m.watchServer) : 1;
    const s2 = list.filter(m => serverOf(m) === 2).length;
    const s3 = list.filter(m => serverOf(m) === 3).length;
    const s1 = list.length - s2 - s3;
    const manual = list.filter(m => m.watchServerManual === true).length;
    statusEl.textContent = list.length
        ? ('Server 01: ' + s1 + '  |  Server 02: ' + s2 + '  |  Server 03: ' + s3 + (manual ? '  |  Manual: ' + manual : ''))
        : '';
    // Bulk button active = every NON-manual title is on that server (manual titles keep their own choice)
    const auto = list.filter(m => m.watchServerManual !== true);
    btns.forEach(b => {
        const n = parseInt(b.getAttribute('data-server'), 10);
        b.classList.toggle('active', auto.length > 0 && auto.every(m => serverOf(m) === n));
    });
}

async function setAllWatchDefaultServer(n) {
    n = (n === 2 || n === 3) ? n : 1;
    const list = Array.isArray(allMovies) ? allMovies : [];
    if (!list.length) return;
    const manualCount = list.filter(m => m.watchServerManual === true).length;
    const autoCount = list.length - manualCount;
    const noteHtml = manualCount
        ? manualCount + ' manually set title(s) will be skipped and keep their own server.'
        : 'You can still change any single title afterwards.';
    const ok = await showConfirmModal(
        '<div style="text-align:center;"><div style="font-size:16px;font-weight:700;color:#fff;margin-bottom:8px;">Set Server 0' + n + ' as default?</div>'
        + '<div>Do you want to make <b>Server 0' + n + '</b> the default server for ' + (manualCount ? 'all titles except the manually set ones (' + autoCount + ' titles)?' : 'all titles?') + '</div>'
        + '<div style="margin-top:8px;font-size:12px;color:#94a3b8;">' + noteHtml + '</div></div>',
        { confirmText: 'Yes, set Server 0' + n, cancelText: 'Cancel', danger: false, centerActions: true }
    );
    if (!ok) return;
    const statusEl = document.getElementById('adminWatchBulkStatus');
    if (statusEl) { statusEl.classList.remove('warn'); statusEl.textContent = 'Saving...'; }
    try {
        // Only titles that are NOT manually set follow the default.
        const { error } = await supabaseClient.from('movies').update({ watchServer: n })
            .not('id', 'is', null)
            .or('watchServerManual.is.null,watchServerManual.eq.false');
        if (error) throw error;
        list.forEach(m => { if (m.watchServerManual !== true) m.watchServer = n; });
        const q = (document.getElementById('adminServerSearchInput') || {}).value || '';
        renderAdminServerList(q.trim());
        showToast('Server 0' + n + ' is now the default for all titles');
    } catch (err) {
        console.error('Set all default server error:', err);
        if (/watchServer/i.test((err && err.message) || '')) {
            showToast('The "watchServer" / "watchServerManual" column is missing in the database - see the note at the top.', 'error');
        } else {
            showToast('Save failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
        }
        refreshWatchBulkServerUI();
    }
}

function renderAdminWatchList(filter) {
    const container = document.getElementById('adminWatchList');
    if (!container) return;
    container.innerHTML = '';

    const q = (filter || '').toLowerCase().trim();
    const source = Array.isArray(allMovies) ? allMovies : [];
    const filtered = q ? source.filter(m => {
        const t = (m.title || '').toLowerCase();
        const sn = (m.searchName || '').toLowerCase();
        return t.includes(q) || sn.includes(q);
    }) : source;

    if (filtered.length === 0) {
        container.innerHTML = moviesDataLoaded
            ? '<div class="admin-db-empty">No content found.</div>'
            : '<div class="admin-db-empty">Loading content...</div>';
        return;
    }

    filtered.forEach(movie => {
        const isTv = movie.tmdbType === 'tv';
        const isOn = !!movie.watchEnabled;
        const hasSeasonLinks = isTv && Array.isArray(movie.watchSeasonLinks) && movie.watchSeasonLinks.length > 0;
        const card = document.createElement('div');
        card.className = 'admin-db-card admin-trailer-card admin-watch-card';
        card.innerHTML = `
            <img class="admin-db-thumb" src="${movie.poster || ADMIN_POSTER_PLACEHOLDER}" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${ADMIN_POSTER_PLACEHOLDER}';">
            <div class="admin-db-info">
                <div class="admin-watch-card-head" role="button" tabindex="0" aria-expanded="false">
                    <div class="admin-watch-card-head-text">
                        <div class="admin-db-title">${escapeHtml(movie.title || 'Untitled')}</div>
                        <div class="admin-db-meta">${isTv ? 'TV Series' : 'Movie'}${movie.tmdbId ? ' • TMDB ' + escapeHtml(String(movie.tmdbId)) : ' • no TMDB match'}</div>
                    </div>
                    <button type="button" class="admin-watch-state-pill ${isOn ? 'on' : 'off'}" title="Watch Button On/Off toggle">${isOn ? '▶️ On' : '🚫 Off'}</button>
                    <span class="admin-watch-collapse-caret" aria-hidden="true">▾</span>
                </div>
                <button type="button" class="admin-watch-showhide-btn" aria-expanded="false">▾ Show</button>
                <div class="admin-watch-card-body">
                ${isTv ? `
                <label class="admin-watch-auto-toggle">
                    <input type="checkbox" class="admin-watch-auto-checkbox" ${hasSeasonLinks ? '' : 'checked'}>
                    <span>Auto (one link for all seasons)</span>
                </label>
                <div class="admin-watch-season-picker">
                    <select class="admin-watch-season-select"></select>
                    <button type="button" class="admin-mini-btn admin-watch-add-season-inline-btn" title="Add a new season">+ Season</button>
                </div>
                <input type="text" class="admin-watch-season-label-input" placeholder="Season name (optional) — e.g. Season 5">
                <input type="text" class="admin-watch-season-badge-input" placeholder="Poster label for this season (optional) — e.g. EP-(01-02)" style="display:none;">
                <div class="admin-watch-season-rows"></div>
                <button type="button" class="admin-add-row-btn admin-watch-add-season-btn">+ Add Episode</button>
                ` : ''}
                <input type="text" class="admin-watch-link-input" placeholder="Custom watch/embed link (optional — overrides the automatic TMDB embed)" value="${escapeAttr(movie.watchLink || '')}">
                <div class="admin-img-row"><input type="text" class="admin-watch-thumb-input" placeholder="Custom watch thumbnail (optional — otherwise the poster is shown automatically)" value="${escapeAttr(movie.watchThumb || '')}"><button type="button" class="admin-img-upload-btn">📁 Upload image</button></div>
                </div>
            </div>
            <div class="admin-db-actions">
                <span class="admin-mini-btn admin-watch-save-btn admin-autosave-status" aria-live="polite">Saved</span>
            </div>
        `;

        let watchOnState = isOn;
        const thumbInput = card.querySelector('.admin-watch-thumb-input');
        const linkInput = card.querySelector('.admin-watch-link-input');
        const saveBtn = card.querySelector('.admin-watch-save-btn');
        const statePill = card.querySelector('.admin-watch-state-pill');

        // ---------- Collapse / expand (dropdown-er moto) ----------
        // Prottek content-er card SHURU-te bondho (collapsed) thake - shudhu
        // title + type/TMDB line + ekta choto On/Off pill + caret (▾) dekha
        // jay. Header-e click (ba keyboard-e Enter/Space) korle shei ekta
        // content-er-i shob control (On/Off, Auto checkbox, Season dropdown,
        // episode row, link/thumbnail field) khule jay. ACCORDION behaviour:
        // ekta khullei baki khola card-gula apna-apni bondho hoye jay, tai
        // ek shomoy ekta-i content open thake ar list-ta choto/poriskar
        // thake. (Ek-shathe onekta khola rakhte chaile - nicher
        // "closeOtherWatchCards()" call-ta shudhu muche dile-i hobe.)
        const headEl = card.querySelector('.admin-watch-card-head');
        const showHideBtn = card.querySelector('.admin-watch-showhide-btn');
        card.classList.add('is-collapsed');

        const closeOtherWatchCards = () => {
            container.querySelectorAll('.admin-watch-card:not(.is-collapsed)').forEach(other => {
                if (other === card) return;
                other.classList.add('is-collapsed');
                const otherHead = other.querySelector('.admin-watch-card-head');
                if (otherHead) otherHead.setAttribute('aria-expanded', 'false');
            });
        };

        const toggleWatchCard = (forceOpen) => {
            const willOpen = (forceOpen != null) ? forceOpen : card.classList.contains('is-collapsed');
            if (willOpen) closeOtherWatchCards();
            card.classList.toggle('is-collapsed', !willOpen);
            headEl.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
            showHideBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
            showHideBtn.textContent = willOpen ? '▴ Hide' : '▾ Show';
        };

        // Show/Hide button-ta AGE-r boro "🚫 Off / ▶️ On" toggle-group-er
        // jaigay-i (title-er thik niche) boshe ache ar shob-shomoy-i dekha
        // jay - collapsed thakle "▾ Show", khola thakle "▴ Hide".
        showHideBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleWatchCard();
        });
        headEl.addEventListener('click', () => toggleWatchCard());
        headEl.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            toggleWatchCard();
        });

        // ---------- Header-er pill-i ekhon On/Off toggle ----------
        // Age-r boro dui-button-er group-ta shorie deya hoyeche (oi jaigay
        // ekhon Show/Hide button) - tar bodole header-er choto pill-ta-i
        // ekhon CLICK-able toggle: click korlei On <-> Off hoy ar shathe
        // shathe (Save button-e chapa chara-i) auto-save hoye jay. Card
        // bondho thakleo pill dekhe-i bojha jay kono content-er Watch
        // Button ekhon On na Off.
        const syncStatePill = (on) => {
            if (!statePill) return;
            statePill.textContent = on ? '▶️ On' : '🚫 Off';
            statePill.classList.toggle('on', !!on);
            statePill.classList.toggle('off', !on);
            statePill.setAttribute('aria-pressed', on ? 'true' : 'false');
        };
        syncStatePill(watchOnState);

        statePill.addEventListener('click', (e) => {
            // Pill-ta header-er BHITORE, tai stopPropagation na korle click-ta
            // header-e-o pouchhe giye card-ta khule/bondho kore felto.
            e.stopPropagation();
            watchOnState = !watchOnState;
            syncStatePill(watchOnState);
            saveAdminWatchSettings(movie, card, saveBtn, () => watchOnState);
        });

        // Custom watch thumbnail/link field-e likhe blur (field-er baire click)
        // korle othoba Enter chaplei — Save button-e chapa na diyeo —
        // auto-save hoye jabe. Value age theke jeta save kora chilo tar
        // shathe mile gele abar save hobe na. Thumbnail field khali rakhle
        // frontend-e automatic-bhabe movie-r nijer poster-i dekhano hoy (kono
        // kichu manually add korte hoy na).
        const makeFieldAutoSave = (inputEl, savedValueGetter) => {
            const trigger = () => {
                const newVal = inputEl.value.trim() || null;
                if (newVal === savedValueGetter()) return;
                saveAdminWatchSettings(movie, card, saveBtn, () => watchOnState);
            };
            inputEl.addEventListener('blur', trigger);
            inputEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    inputEl.blur();
                }
            });
        };
        makeFieldAutoSave(thumbInput, () => movie.watchThumb || null);
        makeFieldAutoSave(linkInput, () => movie.watchLink || null);

        if (isTv) {
            // TV series - "Auto" checkbox diye dui-rokom mode-er modhye
            // switch kora jay: (1) checked = Movie-r moto-i ekটাই shingle
            // Custom watch link field, shob season/episode-er jonno ekই link
            // - season picker/Add button hide thake. (2) unchecked =
            // Trailer tab-er Season Trailer-er moto-i proti season-er jonno
            // alada Watch link, kintu compact Season dropdown diye shudhu
            // ekta season-er episode-gula-i ekbar-e dekhano hoy - shingle
            // link field hide thake. Checkbox change korleo shathe shathe
            // auto-save hoy, jate database-o shothik mode onujayi update
            // hoy.
            const autoCheckbox = card.querySelector('.admin-watch-auto-checkbox');
            const rowsContainer = card.querySelector('.admin-watch-season-rows');
            const addSeasonBtn = card.querySelector('.admin-watch-add-season-btn');
            const seasonSelect = card.querySelector('.admin-watch-season-select');
            const addSeasonInlineBtn = card.querySelector('.admin-watch-add-season-inline-btn');

            // Episode row-er "live preview" thumbnail-er fallback (jokhon
            // shei row-e nijer kono Thumbnail link deya thake na) - frontend-e
            // "Online Watch"-e je-priority-e thumbnail resolve hoy (Custom
            // watch thumbnail field FIRST, tarpor movie/series-er nijer
            // poster) - eikhaneo ekই priority mena hoy, jate admin panel-er
            // preview-ta আসল frontend-er shathe mile jay. (TMDB backdrop eikhane
            // shamil kora hoyni - shudhu ekta choto preview, extra API call
            // lagbe na.)
            const resolveRowFallbackPoster = () => (thumbInput.value.trim() || movie.poster || '');

            const existingSw = Array.isArray(movie.watchSeasonLinks) ? movie.watchSeasonLinks : [];

            // Kono season-e admin age-i (kono ekta row-e) ekta custom "poster
            // label" (jemon "EP-(01-02)") save kore rekhe thakle - shei
            // value-gula season-number diye group kore ekta shadharon JS
            // object-e (card-er nijer upor-i, DOM-e na, karon eta persist
            // korte hobe season dropdown switch korar shomoy-o) rakha hoy -
            // collectAdminWatchSeasonRows() save korar shomoy eikhan theke-i
            // proti row-e abar attach kore dey.
            const seasonBadges = {};
            existingSw.forEach(sw => {
                if (sw && sw.badge && String(sw.badge).trim() && sw.season != null) {
                    const sNum = Number(sw.season);
                    if (Number.isFinite(sNum) && !seasonBadges[sNum]) seasonBadges[sNum] = String(sw.badge).trim();
                }
            });
            card._watchSeasonBadges = seasonBadges;

            // Thik shei-i bhabe - kono season-e admin age-i custom "Season
            // name" (jemon "সিজন ৫") save kore thakle, shei-o ekটা alada
            // map-e (season number -> label) group kore rakha hoy.
            const seasonLabels = {};
            existingSw.forEach(sw => {
                if (sw && sw.seasonLabel && String(sw.seasonLabel).trim() && sw.season != null) {
                    const sNum = Number(sw.season);
                    if (Number.isFinite(sNum) && !seasonLabels[sNum]) seasonLabels[sNum] = String(sw.seasonLabel).trim();
                }
            });
            card._watchSeasonLabels = seasonLabels;

            if (existingSw.length > 0) {
                existingSw.forEach(sw => addAdminWatchSeasonRow(rowsContainer, sw, sw.season, resolveRowFallbackPoster()));
            } else {
                addAdminWatchSeasonRow(rowsContainer, { episode: 1 }, 1, resolveRowFallbackPoster());
            }
            refreshAdminWatchSeasonSelect(card);
            updateAdminWatchSeasonBadgeUI(card, parseInt(seasonSelect.value, 10));
            updateAdminWatchSeasonLabelUI(card, parseInt(seasonSelect.value, 10));

            // Season dropdown-e onno season select korle - shudhu shei
            // season-er episode row-gula-i dekhano hoy, baki-gula hide
            // (DOM-e thekei jay, data hariye jay na).
            seasonSelect.addEventListener('change', () => {
                const activeSeason = parseInt(seasonSelect.value, 10);
                filterAdminWatchRowsBySeason(rowsContainer, activeSeason);
                updateAdminWatchSeasonBadgeUI(card, activeSeason);
                updateAdminWatchSeasonLabelUI(card, activeSeason);
            });

            // "+ Season" - shobcheye boro existing season number-er porerta
            // niye ekta notun season shuru kore, tar 1-nombor episode-er
            // jonno ekta khali row add kore, ar dropdown-take shei notun
            // season-e switch kore dey.
            addSeasonInlineBtn.addEventListener('click', () => {
                const rows = Array.from(rowsContainer.querySelectorAll('.admin-season-watch-row'));
                let maxSeason = 0;
                rows.forEach(r => {
                    const s = parseInt(r.getAttribute('data-season'), 10);
                    if (Number.isFinite(s) && s > maxSeason) maxSeason = s;
                });
                const newSeason = maxSeason + 1;
                addAdminWatchSeasonRow(rowsContainer, { episode: 1 }, newSeason, resolveRowFallbackPoster());
                refreshAdminWatchSeasonSelect(card, newSeason);
                updateAdminWatchSeasonBadgeUI(card, newSeason);
                updateAdminWatchSeasonLabelUI(card, newSeason);
            });

            // "+ Add Episode" - dropdown-e ekhon je season select kora ache,
            // shei season-e-i notun episode row add hoy (episode number
            // auto-increment hoy).
            addSeasonBtn.addEventListener('click', () => {
                const activeSeason = parseInt(seasonSelect.value, 10) || 1;
                addAdminWatchSeasonRow(rowsContainer, {}, activeSeason, resolveRowFallbackPoster());
                refreshAdminWatchSeasonSelect(card, activeSeason);
                updateAdminWatchSeasonBadgeUI(card, activeSeason);
                updateAdminWatchSeasonLabelUI(card, activeSeason);
            });

            const applyWatchModeVisibility = () => {
                const isAuto = autoCheckbox.checked;
                card.querySelector('.admin-watch-season-picker').style.display = isAuto ? 'none' : '';
                card.querySelector('.admin-watch-season-label-input').style.display = isAuto ? 'none' : '';
                card.querySelector('.admin-watch-season-badge-input').style.display = isAuto ? 'none' : '';
                rowsContainer.style.display = isAuto ? 'none' : '';
                addSeasonBtn.style.display = isAuto ? 'none' : '';
                linkInput.style.display = isAuto ? '' : 'none';
                if (!isAuto) {
                    updateAdminWatchSeasonBadgeUI(card, parseInt(seasonSelect.value, 10));
                    updateAdminWatchSeasonLabelUI(card, parseInt(seasonSelect.value, 10));
                }
            };
            applyWatchModeVisibility();
            autoCheckbox.addEventListener('change', () => {
                applyWatchModeVisibility();
                saveAdminWatchSettings(movie, card, saveBtn, () => watchOnState);
            });

            // Season watch row-gula dynamic-bhabe add/remove hoy, tai "blur"
            // (bubble kore na) er bodole "focusout" (bubble kore) event
            // delegation-e ekbar-i rowsContainer-e listener boshano hoy - notun
            // row add korleও alada kore attach korte hoy na. "Ep" (episode
            // number/label), Link ar Thumbnail - tinTA field-e-i (Season
            // number-e na, karon notun row-e seta age-thekei auto-fill kora
            // thake, chuye gele-i premature "link/thumbnail dao" error
            // dekhabe) blur/Enter korleই auto-save hoy - Save button-e alada
            // kore chapa lage na.
            rowsContainer.addEventListener('focusout', (e) => {
                if (!e.target.matches('.admin-episode-watch-num, .admin-season-watch-link, .admin-season-watch-thumb')) return;
                saveAdminWatchSettings(movie, card, saveBtn, () => watchOnState);
            });
            rowsContainer.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter') return;
                if (!e.target.matches('.admin-episode-watch-num, .admin-season-watch-link, .admin-season-watch-thumb')) return;
                e.preventDefault();
                e.target.blur();
            });
            rowsContainer.addEventListener('click', (e) => {
                if (!e.target.matches('.admin-row-remove-btn')) return;
                saveAdminWatchSettings(movie, card, saveBtn, () => watchOnState);
            });

            // Uporer "Custom watch thumbnail" (global) field-e admin typing
            // korar shathe shathe - jei row-gular NIJER kono Thumbnail link
            // deya nei, shei row-gular preview-o shathe shathe (live) ei
            // notun global thumbnail-e update hoy, jate admin field-ta blur
            // na kore-i (ba save na kore-i) shathe shathe bujhte pare eta
            // eikhon-i poster-er bodole ei link-take fallback hishebe
            // byabohar korbe.
            thumbInput.addEventListener('input', () => {
                const fallback = resolveRowFallbackPoster();
                rowsContainer.querySelectorAll('.admin-season-watch-row').forEach(row => {
                    row.setAttribute('data-fallback-poster', fallback);
                    const rowThumbInput = row.querySelector('.admin-season-watch-thumb');
                    const previewImg = row.querySelector('.admin-episode-thumb-preview-img');
                    if (rowThumbInput && !rowThumbInput.value.trim() && previewImg) {
                        previewImg.src = fallback || ADMIN_POSTER_PLACEHOLDER;
                    }
                });
            });

            // "Poster label" input (jemon "EP-(01-02)") - shudhu tokhon-i
            // dekhano hoy jokhon currently-selected season-e 1-er beshi
            // episode-specific row thake. Admin nijer moto likhle seta
            // seasonBadges map-e save hoy, r blur/Enter korleই auto-save
            // hoy - kono value na dile (khali), auto-computed range-i
            // (placeholder-e dekhano) frontend-e byabohar hobe.
            const seasonBadgeInput = card.querySelector('.admin-watch-season-badge-input');
            seasonBadgeInput.addEventListener('blur', () => {
                const activeSeason = parseInt(seasonBadgeInput.getAttribute('data-active-season'), 10);
                if (Number.isNaN(activeSeason)) return;
                const badges = card._watchSeasonBadges || (card._watchSeasonBadges = {});
                const newVal = seasonBadgeInput.value.trim() || null;
                if ((badges[activeSeason] || null) === newVal) return;
                if (newVal) badges[activeSeason] = newVal; else delete badges[activeSeason];
                saveAdminWatchSettings(movie, card, saveBtn, () => watchOnState);
            });
            seasonBadgeInput.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                seasonBadgeInput.blur();
            });

            // "Season name" input - Episode-er moto-i, admin nijer kono
            // custom nam/text (jemon "সিজন ৫") diye Season dropdown/label-er
            // default "Season 5" ke override korte pare - blur/Enter korleই
            // seasonLabels map-e save hoy ar auto-save hoy.
            const seasonLabelInput = card.querySelector('.admin-watch-season-label-input');
            seasonLabelInput.addEventListener('blur', () => {
                const activeSeason = parseInt(seasonLabelInput.getAttribute('data-active-season'), 10);
                if (Number.isNaN(activeSeason)) return;
                const labels = card._watchSeasonLabels || (card._watchSeasonLabels = {});
                const newVal = seasonLabelInput.value.trim() || null;
                if ((labels[activeSeason] || null) === newVal) return;
                if (newVal) labels[activeSeason] = newVal; else delete labels[activeSeason];
                saveAdminWatchSettings(movie, card, saveBtn, () => watchOnState);
            });
            seasonLabelInput.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                seasonLabelInput.blur();
            });
        }

        container.appendChild(card);

        if (!movie.poster) {
            const imgEl = card.querySelector('.admin-db-thumb');
            fetchTmdbPosterQuick(movie).then(url => {
                if (!url || !imgEl || !imgEl.isConnected) return;
                imgEl.src = url;
                movie.poster = url;
                // Poster ta age theke na thaka-y shuru-te episode row-gular
                // "EP" preview-o placeholder-i dekhiyechilo (kono custom
                // Thumbnail link deya na thakle) - poster-ta ekhon aslo bole,
                // shei row-gular preview-o (r data-fallback-poster) refresh
                // kore neya hoy - global "Custom watch thumbnail" field-e
                // ageই kichu deya thakle shei-tai priority pabe, notun
                // poster-ta na.
                if (!isTv) return;
                const thumbInputEl = card.querySelector('.admin-watch-thumb-input');
                const fallback = (thumbInputEl && thumbInputEl.value.trim()) || url;
                card.querySelectorAll('.admin-season-watch-row').forEach(row => {
                    row.setAttribute('data-fallback-poster', fallback);
                    const rowThumbInput = row.querySelector('.admin-season-watch-thumb');
                    const previewImg = row.querySelector('.admin-episode-thumb-preview-img');
                    if (rowThumbInput && !rowThumbInput.value.trim() && previewImg) previewImg.src = fallback;
                });
            });
        }
    });
}

// Card-er bhitorer On/Off + custom link (movie-r khetre, ba TV series-er
// "Auto" mode-e, shingle link; TV series-er "Season" mode-e per-season link
// list) theke data niye Supabase-e save kore, thik saveAdminTrailerSettings()-er
// moto-i pattern - local allMovies cache-o shathe shathe update kore dey jate
// list/modal notun data-i dekhay.
async function saveAdminWatchSettings(movie, card, btn, getOnState) {
    if (!movie || !movie.id) return;
    const isTv = movie.tmdbType === 'tv';
    // TV series-e "Auto" checkbox uncheck kora thakleই shudhu Season mode
    // (per-season row) active dhora hoy - checked thakle (ba movie hole,
    // checkbox-i thake na) shingle link field-i active.
    const autoCheckbox = isTv ? card.querySelector('.admin-watch-auto-checkbox') : null;
    const useSeasonMode = isTv && autoCheckbox && !autoCheckbox.checked;
    btn.disabled = true;
    btn.textContent = 'Saving...';

    try {
        const watchEnabled = !!(getOnState && getOnState());
        const thumbRaw = card.querySelector('.admin-watch-thumb-input').value.trim() || null;

        let payload;
        let parsedWatchSeasonLinks = null;
        let linkRaw = null;
        if (useSeasonMode) {
            parsedWatchSeasonLinks = collectAdminWatchSeasonRows(card);
            payload = { watchEnabled, watchSeasonLinks: JSON.stringify(parsedWatchSeasonLinks), watchThumb: thumbRaw };
        } else {
            linkRaw = card.querySelector('.admin-watch-link-input').value.trim() || null;
            payload = { watchEnabled, watchLink: linkRaw, watchThumb: thumbRaw };
        }

        // Content update (trailer/watch change) holeo content 1 no-te jabe, purono serial-er upor-er manual item-gulo ek ghar niche sorbe
        const stampTop = linkUpdatedColumnExists();
        const prevSerialTop = movie.display_order;
        if (stampTop) payload = { ...payload, linkUpdatedAt: new Date().toISOString(), display_order: 1 };

        const { error } = await supabaseClient.from('movies').update(payload).eq('id', movie.id);
        if (error) throw error;
        if (stampTop) {
            await shiftManualSerialsForTop(movie.id, null);
            movie.linkUpdatedAt = payload.linkUpdatedAt;
            movie.display_order = null;
        }

        movie.watchEnabled = watchEnabled;
        movie.watchThumb = thumbRaw;
        if (useSeasonMode) {
            movie.watchSeasonLinks = parsedWatchSeasonLinks;
        } else {
            movie.watchLink = linkRaw;
        }

        showToast('✅ Watch Button saved for "' + (movie.title || 'this item') + '"');
        btn.textContent = 'Saved';
        return true;
    } catch (err) {
        console.error('Save watch settings error:', err);
        showToast('❌ Save failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
        // Explicit "Save" button-er bodole ekhon ekta chhoto status indicator
        // (jeta klik-e save hoy na, karon shob field-i blur/change-e nijeই
        // auto-save hoy) - tai save fail korleo eikhane "Retry" showing kore
        // kono lav nei (click-e kichu hobe na), tai just error-state dekhano
        // hoy, textContent "Save" na reverting kore.
        btn.textContent = '⚠️ Save failed';
        return false;
    } finally {
        btn.disabled = false;
    }
}

// ---------- Server tab: default server (Server 01 / Server 02) for each title ----------
async function saveAdminServerSetting(movie, n, statusEl) {
    if (!movie || !movie.id) return false;
    if (statusEl) { statusEl.className = 'admin-server-save-status'; statusEl.textContent = 'Saving...'; }
    try {
        // A title set by hand is marked manual, so the "ALL titles" default no longer overwrites it.
        const { error } = await supabaseClient.from('movies').update({ watchServer: n, watchServerManual: true }).eq('id', movie.id);
        if (error) throw error;
        movie.watchServer = n;
        movie.watchServerManual = true;
        if (statusEl) { statusEl.classList.add('ok'); statusEl.textContent = 'Saved'; }
        showToast('Server 0' + n + ' is now the default for "' + (movie.title || 'this item') + '"');
        return true;
    } catch (err) {
        console.error('Save default server error:', err);
        const missing = /watchServer/i.test((err && err.message) || '');
        if (statusEl) { statusEl.classList.add('err'); statusEl.textContent = missing ? 'Column missing' : 'Save failed'; }
        showToast(missing
            ? 'The "watchServer" column is missing in the database - see the note at the top of the Server tab.'
            : 'Save failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
        return false;
    }
}

function renderAdminServerList(filter) {
    const container = document.getElementById('adminServerList');
    if (!container) return;
    container.innerHTML = '';

    const q = (filter || '').toLowerCase().trim();
    const source = Array.isArray(allMovies) ? allMovies : [];
    const filtered = q ? source.filter(m => {
        const t = (m.title || '').toLowerCase();
        const sn = (m.searchName || '').toLowerCase();
        return t.includes(q) || sn.includes(q);
    }) : source;

    if (filtered.length === 0) {
        container.innerHTML = moviesDataLoaded
            ? '<div class="admin-db-empty">No content found.</div>'
            : '<div class="admin-db-empty">Loading content...</div>';
        refreshWatchBulkServerUI();
        return;
    }

    filtered.forEach(movie => {
        const isTv = movie.tmdbType === 'tv';
        const hasTmdb = !!movie.tmdbId;
        const card = document.createElement('div');
        card.className = 'admin-db-card admin-server-card';
        const current = [2, 3].includes(Number(movie.watchServer)) ? Number(movie.watchServer) : 1;
        card.innerHTML = `
            <img class="admin-db-thumb" src="${movie.poster || ADMIN_POSTER_PLACEHOLDER}" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${ADMIN_POSTER_PLACEHOLDER}';">
            <div class="admin-db-info">
                <div class="admin-db-title">${escapeHtml(movie.title || 'Untitled')}</div>
                <div class="admin-db-meta">${isTv ? 'TV Series' : 'Movie'}${hasTmdb ? '  TMDB ' + escapeHtml(String(movie.tmdbId)) : '  no TMDB match (Server 02 needs one)'}</div>
            </div>
            <div class="admin-server-actions">
                <div class="admin-watch-server-seg" role="group" aria-label="Default server">
                    <button type="button" class="admin-watch-server-btn ${current === 1 ? 'active' : ''}" data-server="1">Server 01</button>
                    <button type="button" class="admin-watch-server-btn ${current === 2 ? 'active' : ''}" data-server="2">Server 02</button>
                    <button type="button" class="admin-watch-server-btn ${current === 3 ? 'active' : ''}" data-server="3">Server 03</button>
                </div>
                <span class="admin-server-save-status" aria-live="polite"></span>
            </div>
        `;
        const btns = card.querySelectorAll('.admin-watch-server-btn');
        const statusEl = card.querySelector('.admin-server-save-status');
        const sync = (n) => btns.forEach(b => b.classList.toggle('active', parseInt(b.getAttribute('data-server'), 10) === n));
        btns.forEach(btn => btn.addEventListener('click', async () => {
            const prev = [2, 3].includes(Number(movie.watchServer)) ? Number(movie.watchServer) : 1;
            const rawNext = parseInt(btn.getAttribute('data-server'), 10);
            const next = (rawNext === 2 || rawNext === 3) ? rawNext : 1;
            if (next === prev) return;
            sync(next);
            const ok = await saveAdminServerSetting(movie, next, statusEl);
            if (!ok) sync(prev);
            refreshWatchBulkServerUI();
        }));
        container.appendChild(card);
    });

    refreshWatchBulkServerUI();
}


// Original Title tab - content-er original title dekha, edit kora ar save kora
// ==================== Admin: Renumber all serials ====================
// Ekbar-e sob content-er Serial current homepage order onujayi 1,2,3... kore sajiye dey (duplicate/gap thakbe na)
async function renumberAllSerials(btn) {
    // Browser-er confirm() box app-er bhitore center-e ashe na, tai button-tai dui-bar click korle chalbe
    if (btn && !btn.dataset.armed) {
        btn.dataset.armed = '1';
        btn.textContent = '⚠️ Click again to renumber all serials';
        clearTimeout(btn._armTimer);
        btn._armTimer = setTimeout(() => {
            delete btn.dataset.armed;
            btn.textContent = '🔢 Renumber All Serials (match homepage order)';
        }, 5000);
        return;
    }
    if (btn) { clearTimeout(btn._armTimer); delete btn.dataset.armed; }
    const live = (Array.isArray(allMovies) ? allMovies : []).filter(m => !m.deleted_at);
    if (!live.length) { showToast('No content loaded yet. Please wait and try again.', 'error'); return; }
    const ordered = applyManualSerialPositions(live);
    if (btn) { btn.disabled = true; btn.textContent = 'Renumbering...'; }
    try {
        const CHUNK = 100;
        for (let i = 0; i < ordered.length; i += CHUNK) {
            const part = ordered.slice(i, i + CHUNK);
            const results = await Promise.all(part.map((m, j) =>
                supabaseClient.from('movies').update({ display_order: i + j + 1 }).eq('id', m.id)
            ));
            const failed = results.find(r => r.error);
            if (failed) throw failed.error;
        }
        // DB theke abar sob content tule anchhi, jate admin-e je number dekhay sheta DB-r asol value (local guess na)
        await fetchMoviesFromSupabase();
        moviesList = [...allMovies];
        reorderFilteredMoviesToMatchAllMovies();
        renderMoviesByPage(currentFilteredMovies, currentPage || 1);
        const searchInput = document.getElementById('adminSearchInput');
        renderAdminDatabaseList(searchInput ? searchInput.value.trim() : '');
        showToast('✅ ' + ordered.length + ' content renumbered (1 to ' + ordered.length + ')');
    } catch (err) {
        console.error('renumberAllSerials error:', err);
        showToast('❌ Renumber failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = '🔢 Renumber All Serials (match homepage order)'; }
    }
}

// ==================== Admin: Poster Label tab ====================
// Content-er jonno poster-e dekhanor chhoto text (jemon ONGOING pill). Khali rakhle kichhu dekhabe na.
// DB column: posterLabel (text) - Supabase SQL editor-e POSTER_LABEL_SQL run korte hobe.
const POSTER_LABEL_SQL = 'alter table public.movies add column if not exists "posterLabel" text; alter table public.movies add column if not exists "posterLabelStart" timestamptz; alter table public.movies add column if not exists "posterLabelEnd" timestamptz;';
const POSTER_LABEL_MAX = 30;

// datetime-local input-er jonno ISO -> "YYYY-MM-DDTHH:mm" (local time)
function toLocalInputValue(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function renderAdminPosterLabelList(filter) {
    const container = document.getElementById('adminPosterLabelList');
    if (!container) return;
    container.innerHTML = '';

    const q = (filter || '').toLowerCase().trim();
    const source = Array.isArray(allMovies) ? allMovies.filter(m => !m.deleted_at) : [];
    const filtered = q ? source.filter(m => {
        const t = (m.title || '').toLowerCase();
        const sn = (m.searchName || '').toLowerCase();
        const pl = (m.posterLabel || '').toLowerCase();
        return t.includes(q) || sn.includes(q) || pl.includes(q);
    }) : source;

    if (filtered.length === 0) {
        container.innerHTML = moviesDataLoaded
            ? '<div class="admin-db-empty">No content found.</div>'
            : '<div class="admin-db-empty">Loading content...</div>';
        return;
    }

    filtered.forEach(movie => {
        const isTv = movie.tmdbType === 'tv';
        const card = document.createElement('div');
        card.className = 'admin-db-card admin-original-card admin-posterlabel-card';
        card.innerHTML = `
            <img class="admin-db-thumb" src="${movie.poster || ADMIN_POSTER_PLACEHOLDER}" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${ADMIN_POSTER_PLACEHOLDER}';">
            <div class="admin-db-info">
                <div class="admin-db-title">${escapeHtml(stripYearSuffix(movie.title) || 'Untitled')}</div>
                <div class="admin-db-meta">${isTv ? 'TV Series' : 'Movie'}${movie.posterLabel ? '' : ' · no poster label'}</div>
            </div>
            <div class="admin-original-actions">
                <input type="text" class="admin-original-input admin-posterlabel-input" maxlength="${POSTER_LABEL_MAX}" placeholder="e.g. ONGOING, NEW, HD" value="${escapeAttr(movie.posterLabel || '')}">
                <div class="admin-posterlabel-times">
                    <label>From <input type="datetime-local" class="admin-posterlabel-from" value="${toLocalInputValue(movie.posterLabelStart)}"></label>
                    <label>Until (optional) <input type="datetime-local" class="admin-posterlabel-until" value="${toLocalInputValue(movie.posterLabelEnd)}"></label>
                </div>
                <div class="pl-row-glow">
                    <label class="pl-glow-auto"><input type="checkbox" class="admin-posterlabel-glow-on"> Own glow color</label>
                    <input type="color" class="admin-posterlabel-glow" value="${escapeAttr(/^#[0-9a-f]{6}$/i.test(movie.posterLabelGlow || '') ? movie.posterLabelGlow : '#ffb020')}">
                </div>
                <span class="admin-server-save-status" aria-live="polite"></span>
            </div>
        `;
        const glowOn = card.querySelector('.admin-posterlabel-glow-on');
        const glowInput = card.querySelector('.admin-posterlabel-glow');
        glowOn.checked = /^#[0-9a-f]{6}$/i.test(movie.posterLabelGlow || '');
        glowInput.disabled = !glowOn.checked;
        const textInput = card.querySelector('.admin-posterlabel-input');
        const fromInput = card.querySelector('.admin-posterlabel-from');
        const untilInput = card.querySelector('.admin-posterlabel-until');
        const statusEl = card.querySelector('.admin-server-save-status');
        const autoSave = () => {
            clearTimeout(timer);
            saveAdminPosterLabel(movie, {
                label: textInput.value.trim(),
                start: fromInput.value,
                until: untilInput.value,
                glow: glowOn.checked ? glowInput.value : null
            }, statusEl);
        };
        glowOn.addEventListener('change', () => { glowInput.disabled = !glowOn.checked; autoSave(); });
        glowInput.addEventListener('change', autoSave);
        // Text: type korar ektu pore (debounce) ba field chharle ba Enter chaple save. Time change holeo save.
        let timer = null;
        textInput.addEventListener('input', () => {
            clearTimeout(timer);
            if (statusEl) { statusEl.className = 'admin-server-save-status'; statusEl.textContent = 'Typing...'; }
            timer = setTimeout(autoSave, 900);
        });
        textInput.addEventListener('blur', autoSave);
        textInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); autoSave(); textInput.blur(); } });
        fromInput.addEventListener('change', autoSave);
        untilInput.addEventListener('change', autoSave);
        container.appendChild(card);

        // Poster save kora na thakle Database list-er moto TMDB/OMDb theke auto thumbnail anbo
        if (!movie.poster) {
            const imgEl = card.querySelector('.admin-db-thumb');
            fetchTmdbPosterQuick(movie).then(url => {
                if (url && imgEl && imgEl.isConnected) imgEl.src = url;
            });
        }
    });
}

async function saveAdminPosterLabel(movie, state, statusEl) {
    if (!movie || !movie.id) return false;
    const label = (state.label || '').slice(0, POSTER_LABEL_MAX) || null;
    // Label na thakle time-o rakha hobe na (label muchle time-o remove)
    const startIso = label && state.start ? new Date(state.start).toISOString() : null;
    const endIso = label && state.until ? new Date(state.until).toISOString() : null;
    const glow = /^#[0-9a-f]{6}$/i.test(state.glow || '') ? state.glow.toLowerCase() : null;
    if (startIso && endIso && Date.parse(endIso) <= Date.parse(startIso)) {
        if (statusEl) { statusEl.className = 'admin-server-save-status err'; statusEl.textContent = 'Until must be after From'; }
        return false;
    }
    const same = (movie.posterLabel || null) === label
        && (movie.posterLabelStart ? new Date(movie.posterLabelStart).toISOString() : null) === startIso
        && (movie.posterLabelEnd ? new Date(movie.posterLabelEnd).toISOString() : null) === endIso
        && (movie.posterLabelGlow || null) === glow;
    if (same) {
        if (statusEl) { statusEl.className = 'admin-server-save-status ok'; statusEl.textContent = 'Saved'; }
        return true;
    }
    if (statusEl) { statusEl.className = 'admin-server-save-status'; statusEl.textContent = 'Saving...'; }
    try {
        const { error } = await supabaseClient.from('movies')
            .update({ posterLabel: label, posterLabelStart: startIso, posterLabelEnd: endIso, posterLabelGlow: glow })
            .eq('id', movie.id);
        if (error) throw error;
        movie.posterLabel = label;
        movie.posterLabelStart = startIso;
        movie.posterLabelEnd = endIso;
        movie.posterLabelGlow = glow;
        if (statusEl) { statusEl.classList.add('ok'); statusEl.textContent = 'Saved'; }
        showToast('Poster label saved for "' + (movie.title || 'this item') + '"');
        return true;
    } catch (err) {
        console.error('Save poster label error:', err);
        if (statusEl) { statusEl.classList.add('err'); statusEl.textContent = 'Failed'; }
        showToast('Save failed. Run the poster label SQL first (columns posterLabel, posterLabelStart, posterLabelEnd). ' + (err && err.message ? err.message : ''), 'error');
        return false;
    }
}

function renderAdminOriginalList(filter) {
    const container = document.getElementById('adminOriginalList');
    if (!container) return;
    container.innerHTML = '';

    const q = (filter || '').toLowerCase().trim();
    const source = Array.isArray(allMovies) ? allMovies.filter(m => !m.deleted_at) : [];
    const filtered = q ? source.filter(m => {
        const t = (m.title || '').toLowerCase();
        const sn = (m.searchName || '').toLowerCase();
        const o = (m.originalTitle || '').toLowerCase();
        return t.includes(q) || sn.includes(q) || o.includes(q);
    }) : source;

    if (filtered.length === 0) {
        container.innerHTML = moviesDataLoaded
            ? '<div class="admin-db-empty">No content found.</div>'
            : '<div class="admin-db-empty">Loading content...</div>';
        return;
    }

    filtered.forEach(movie => {
        const isTv = movie.tmdbType === 'tv';
        const card = document.createElement('div');
        card.className = 'admin-db-card admin-original-card';
        card.innerHTML = `
            <img class="admin-db-thumb" src="${movie.poster || ADMIN_POSTER_PLACEHOLDER}" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${ADMIN_POSTER_PLACEHOLDER}';">
            <div class="admin-db-info">
                <div class="admin-db-title">${escapeHtml(stripYearSuffix(movie.title) || 'Untitled')}</div>
                <div class="admin-db-meta">${isTv ? 'TV Series' : 'Movie'}${movie.originalTitle ? '' : ' · original title not set'}</div>
            </div>
            <div class="admin-original-actions">
                <input type="text" class="admin-original-input" placeholder="Original title..." value="${escapeAttr(movie.originalTitle || '')}">
                <span class="admin-server-save-status" aria-live="polite"></span>
            </div>
        `;
        // Auto save: type korar ektu pore (debounce) ba field chharle ba Enter chaple nijei save hoy
        const input = card.querySelector('.admin-original-input');
        const statusEl = card.querySelector('.admin-server-save-status');
        let timer = null;
        const autoSave = () => {
            clearTimeout(timer);
            saveAdminOriginalTitle(movie, input.value.trim(), statusEl);
        };
        input.addEventListener('input', () => {
            clearTimeout(timer);
            if (statusEl) { statusEl.className = 'admin-server-save-status'; statusEl.textContent = 'Typing...'; }
            timer = setTimeout(autoSave, 900);
        });
        input.addEventListener('blur', autoSave);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); autoSave(); input.blur(); } });
        container.appendChild(card);
    });
}

async function saveAdminOriginalTitle(movie, value, statusEl) {
    if (!movie || !movie.id) return false;
    const next = value || null;
    if ((movie.originalTitle || null) === next) {
        if (statusEl) { statusEl.className = 'admin-server-save-status ok'; statusEl.textContent = 'Saved'; }
        return true;
    }
    if (statusEl) { statusEl.className = 'admin-server-save-status'; statusEl.textContent = 'Saving...'; }
    try {
        const { error } = await supabaseClient.from('movies').update({ originalTitle: next }).eq('id', movie.id);
        if (error) throw error;
        movie.originalTitle = next;
        if (statusEl) { statusEl.classList.add('ok'); statusEl.textContent = 'Saved'; }
        showToast('Original title saved for "' + (movie.title || 'this item') + '"');
        return true;
    } catch (err) {
        console.error('Save original title error:', err);
        if (statusEl) { statusEl.classList.add('err'); statusEl.textContent = 'Failed'; }
        showToast('Save failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
        return false;
    }
}

// Ongoing tab - content-er ongoing on/off + season set kora, status dekhano
function getOngoingStatusText(movie) {
    if (movie.ongoingOff === true) return 'Forced OFF (manual) - not ongoing';
    if (!movie.ongoing) {
        if (isAutoOngoing(movie)) {
            const st = tvStatusMap.get(movie.id);
            return 'Auto ongoing (TMDB) · Season ' + (st.nextSeason || st.lastSeason || '?') + ' · next episode ' + (st.nextAir || 'TBA');
        }
        return 'Not ongoing (auto)';
    }
    if (!ongoingInfoMap.has(movie.id)) return 'Ongoing · checking episodes...';
    const info = ongoingInfoMap.get(movie.id);
    if (!info) return 'Ongoing · manual (TMDB episode data not found)';
    const seasonLabel = 'Season ' + info.season;
    if (todayYMD() > info.finalAired) return 'Ended · ' + seasonLabel + ' finished on ' + info.finalAired;
    const lastText = info.lastAired ? ' · last episode ' + info.lastAired : ' · no episode out yet';
    return 'Ongoing · ' + seasonLabel + ' · ' + info.released + '/' + info.total + ' episodes out' + lastText + ' · ends ' + info.finalAired;
}

function renderAdminOngoingList(filter) {
    const container = document.getElementById('adminOngoingList');
    const warn = document.getElementById('adminOngoingWarn');
    if (!container) return;
    const list = Array.isArray(allMovies) ? allMovies.filter(m => !m.deleted_at && m.tmdbType === 'tv') : [];
    if (warn) {
        if (list.length && (!ongoingColumnExists() || !linkUpdatedColumnExists())) {
            warn.innerHTML = 'Run once in the Supabase SQL editor: <code>' + escapeHtml(ONGOING_SQL) + '</code>';
            warn.style.display = 'block';
        } else {
            warn.style.display = 'none';
        }
    }
    container.innerHTML = '';

    const q = (filter || '').toLowerCase().trim();
    const filtered = q ? list.filter(m => {
        const t = (m.title || '').toLowerCase();
        const sn = (m.searchName || '').toLowerCase();
        return t.includes(q) || sn.includes(q);
    }) : list;

    if (filtered.length === 0) {
        container.innerHTML = moviesDataLoaded
            ? '<div class="admin-db-empty">No content found.</div>'
            : '<div class="admin-db-empty">Loading content...</div>';
        return;
    }

    const rank = m => (isOngoingActive(m) ? 0 : (m.ongoing === true ? 1 : 2));
    const sortedFiltered = [...filtered].sort((a, b) => rank(a) - rank(b));

    sortedFiltered.forEach(movie => {
        const isTv = movie.tmdbType === 'tv';
        const state = movie.ongoingOff === true ? 'off' : (movie.ongoing === true ? 'on' : 'auto');
        const stateLabel = state === 'off' ? 'Ongoing: OFF (manual)' : (state === 'on' ? 'Ongoing: ON (manual)' : 'Auto (TMDB)');
        const card = document.createElement('div');
        card.className = 'admin-db-card admin-ongoing-card';
        card.innerHTML = `
            <img class="admin-db-thumb" src="${movie.poster || ADMIN_POSTER_PLACEHOLDER}" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${ADMIN_POSTER_PLACEHOLDER}';">
            <div class="admin-db-info">
                <div class="admin-db-title">${escapeHtml(stripYearSuffix(movie.title) || 'Untitled')}</div>
                <div class="admin-db-meta">${isTv ? 'TV Series' : 'Movie'} · <span class="admin-ongoing-status">${escapeHtml(getOngoingStatusText(movie))}</span></div>
            </div>
            <div class="admin-ongoing-actions">
                <div class="admin-ongoing-modes">
                    <button type="button" class="admin-ongoing-toggle ${state === 'auto' ? 'active' : ''}" data-mode="auto" title="TMDB automatic">Auto</button>
                    <button type="button" class="admin-ongoing-toggle on ${state === 'on' ? 'active' : ''}" data-mode="on" title="Force ongoing">ON</button>
                    <button type="button" class="admin-ongoing-toggle off ${state === 'off' ? 'active' : ''}" data-mode="off" title="Force NOT ongoing">OFF</button>
                </div>
                <button type="button" class="admin-ongoing-bump" title="Click to move to position 1">Update ↑</button>
                <input type="number" min="1" class="admin-ongoing-season" placeholder="Season (latest)" value="${movie.ongoingSeason != null ? escapeAttr(movie.ongoingSeason) : ''}">
                <span class="admin-server-save-status" aria-live="polite"></span>
            </div>
        `;
        const seasonInput = card.querySelector('.admin-ongoing-season');
        const statusEl = card.querySelector('.admin-server-save-status');
        card.querySelectorAll('.admin-ongoing-modes [data-mode]').forEach(btn => {
            btn.addEventListener('click', () => {
                const mode = btn.getAttribute('data-mode');
                if (mode === state) return;
                const patch = mode === 'on' ? { ongoing: true, ongoingOff: false }
                    : mode === 'off' ? { ongoing: false, ongoingOff: true }
                    : { ongoing: false, ongoingOff: false };
                saveAdminOngoing(movie, patch, statusEl);
            });
        });
        card.querySelector('.admin-ongoing-bump').addEventListener('click', () => bumpMovieToTop(movie, statusEl));
        let timer = null;
        const saveSeason = () => {
            clearTimeout(timer);
            const raw = parseInt(seasonInput.value, 10);
            const next = Number.isFinite(raw) && raw > 0 ? raw : null;
            if ((movie.ongoingSeason || null) === next) return;
            saveAdminOngoing(movie, { ongoingSeason: next }, statusEl);
        };
        seasonInput.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(saveSeason, 900); });
        seasonInput.addEventListener('blur', saveSeason);
        seasonInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveSeason(); seasonInput.blur(); } });
        container.appendChild(card);
    });
}

// Ekta content 1 no-te gele: jader manual serial (display_order) ei content-er purono serial-er cheye chhoto chhilo,
// tader prottekke 1 ghar niche sorano hoy (2 → 3, 1 → 2 ...), jate serial-er order thik thake.
// prevSerial = null (age Auto chhilo) hole sob manual item-i 1 ghar niche jabe.
async function shiftManualSerialsForTop(movieId, prevSerial) {
    const limit = (prevSerial == null) ? Infinity : Number(prevSerial);
    const targets = allMovies.filter(m =>
        String(m.id) !== String(movieId) && m.display_order != null && m.display_order < limit
    );
    if (!targets.length) return;
    const results = await Promise.all(targets.map(m =>
        supabaseClient.from('movies').update({ display_order: Number(m.display_order) + 1 }).eq('id', m.id)
    ));
    const failed = results.find(r => r.error);
    if (failed) throw failed.error;
    targets.forEach(m => { m.display_order = Number(m.display_order) + 1; });
}

// Manual Update: ei content ekhon 1 no position-e chole jabe
async function bumpMovieToTop(movie, statusEl) {
    if (!movie || !movie.id) return false;
    if (!linkUpdatedColumnExists()) {
        showToast('linkUpdatedAt column is missing in the database. Run the SQL first.', 'error');
        return false;
    }
    if (statusEl) { statusEl.className = 'admin-server-save-status'; statusEl.textContent = 'Updating...'; }
    try {
        const nowIso = new Date().toISOString();
        // Update chaple manual Serial (display_order) khali kore dey, jate content sotti 1 no-te jay
        const prevSerial = movie.display_order;
        const { error } = await supabaseClient.from('movies').update({ linkUpdatedAt: nowIso, display_order: 1 }).eq('id', movie.id);
        if (error) throw error;
        await shiftManualSerialsForTop(movie.id, null);
        movie.linkUpdatedAt = nowIso;
        movie.display_order = 1;
        if (statusEl) { statusEl.classList.add('ok'); statusEl.textContent = 'Moved to #1'; }
        showToast('"' + (movie.title || 'this item') + '" moved to position 1');
        // Update-er pore sorasori 1 no page-e niye jai, jate ei content-ta sheshe chokhe pore
        await refreshOngoingData();
        sortAllMoviesByDisplayOrder();
        reorderFilteredMoviesToMatchAllMovies();
        if (Array.isArray(currentFilteredMovies) && currentFilteredMovies.length) {
            renderMoviesByPage(currentFilteredMovies, 1);
        }
        return true;
    } catch (err) {
        console.error('Bump error:', err);
        if (statusEl) { statusEl.classList.add('err'); statusEl.textContent = 'Failed'; }
        showToast('Update failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
        return false;
    }
}

async function saveAdminOngoing(movie, patch, statusEl) {
    if (!movie || !movie.id) return false;
    if (!ongoingColumnExists()) {
        showToast('Ongoing column is missing in the database. Run the SQL above once.', 'error');
        return false;
    }
    if (statusEl) { statusEl.className = 'admin-server-save-status'; statusEl.textContent = 'Saving...'; }
    try {
        const { error } = await supabaseClient.from('movies').update(patch).eq('id', movie.id);
        if (error) throw error;
        Object.assign(movie, patch);
        ongoingInfoMap.delete(movie.id);
        ongoingPendingMap.delete(movie.id);
        if (statusEl) { statusEl.classList.add('ok'); statusEl.textContent = 'Saved'; }
        showToast('Ongoing updated for "' + (movie.title || 'this item') + '"');
        await refreshOngoingData(); // episode data abar load + order/homepage/admin list refresh
        return true;
    } catch (err) {
        console.error('Save ongoing error:', err);
        if (statusEl) { statusEl.classList.add('err'); statusEl.textContent = 'Failed'; }
        showToast('Save failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
        return false;
    }
}

function renderAdminBannerList(filter) {
    const container = document.getElementById('adminBannerList');
    if (!container) return;
    container.innerHTML = '';

    const q = (filter || '').toLowerCase().trim();
    const source = Array.isArray(allMovies) ? allMovies : [];
    const filtered = q ? source.filter(m => {
        const t = (m.title || '').toLowerCase();
        const sn = (m.searchName || '').toLowerCase();
        return t.includes(q) || sn.includes(q);
    }) : source;

    if (filtered.length === 0) {
        container.innerHTML = moviesDataLoaded
            ? '<div class="admin-db-empty">No content found.</div>'
            : '<div class="admin-db-empty">Loading content...</div>';
        return;
    }

    // যেগুলো এখন banner-এ featured আছে সেগুলো order অনুযায়ী উপরে, বাকিগুলো নিচে
    const sorted = [...filtered].sort((a, b) => {
        const af = a.featured === true, bf = b.featured === true;
        if (af && !bf) return -1;
        if (!af && bf) return 1;
        if (af && bf) return (a.featured_order ?? 999) - (b.featured_order ?? 999);
        return 0;
    });

    const featuredList = getFeaturedSortedMovies();
    const bannerCatOptions = getAllKnownCategories();

    sorted.forEach(movie => {
        const card = document.createElement('div');
        card.className = 'admin-db-card admin-banner-card';
        const typeLabel = movie.tmdbType === 'tv' ? 'TV Series' : 'Movie';
        const isFeatured = movie.featured === true;
        const posIndex = isFeatured ? featuredList.findIndex(m => m.id === movie.id) : -1;
        const posLabel = posIndex >= 0 ? `#${posIndex + 1}` : '';
        card.innerHTML = `
            <img class="admin-db-thumb" src="${movie.poster || ADMIN_POSTER_PLACEHOLDER}" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${ADMIN_POSTER_PLACEHOLDER}';">
            <div class="admin-db-info">
                <div class="admin-db-title">${escapeHtml(movie.title || 'Untitled')}</div>
                <div class="admin-db-meta">${typeLabel}</div>
                <div class="admin-banner-fields">
                    <label class="admin-banner-toggle">
                        <input type="checkbox" class="admin-banner-featured-cb" ${isFeatured ? 'checked' : ''}>
                        <span>Show in Banner</span>
                    </label>
                    ${isFeatured ? `
                    <span class="admin-banner-position">${posLabel}</span>
                    <button type="button" class="admin-banner-move-btn" data-dir="up" ${posIndex <= 0 ? 'disabled' : ''} title="Move earlier">▲</button>
                    <button type="button" class="admin-banner-move-btn" data-dir="down" ${posIndex >= featuredList.length - 1 ? 'disabled' : ''} title="Move later">▼</button>
                    ` : ''}
                    <select class="admin-banner-category-select" title="Category badge shown on this banner slide">
                        <option value="">Auto (from movie's category)</option>
                        ${bannerCatOptions.map(cat => `<option value="${escapeAttr(cat)}" ${movie.featured_category === cat ? 'selected' : ''}>${escapeHtml(cat)}</option>`).join('')}
                    </select>
                    <input type="text" class="admin-banner-label-input" placeholder="Custom badge text (optional, e.g. Marvel)" value="${escapeAttr(movie.featured_category_label || '')}">
                    <div class="admin-img-row"><input type="text" class="admin-banner-image-input" placeholder="Custom banner image URL (optional — overrides TMDB backdrop)" value="${movie.featured_image || ''}"><button type="button" class="admin-img-upload-btn">📁 Upload image</button></div>
                </div>
            </div>
            <div class="admin-db-actions">
                <span class="admin-mini-btn admin-banner-save-btn admin-banner-autosave-status" aria-live="polite">Saved</span>
            </div>
        `;
        const cb = card.querySelector('.admin-banner-featured-cb');
        const imageInput = card.querySelector('.admin-banner-image-input');
        const catSelect = card.querySelector('.admin-banner-category-select');
        const labelInput = card.querySelector('.admin-banner-label-input');
        const statusBtn = card.querySelector('.admin-banner-autosave-status');

        const doAutoSave = () => {
            statusBtn.disabled = true;
            statusBtn.textContent = 'Saving...';
            saveBannerSettings(movie, {
                featured: cb.checked,
                featured_image: imageInput.value.trim() || null,
                featured_category: catSelect.value.trim() || null,
                featured_category_label: labelInput.value.trim() || null
            }, statusBtn);
        };
        // চেকবক্স/ক্যাটাগরি বদলালেই সাথে সাথে auto-save হবে
        cb.addEventListener('change', doAutoSave);
        catSelect.addEventListener('change', doAutoSave);
        // টাইপ করার সময় প্রতি keystroke-এ save না করে, থামার একটু পর (debounce) auto-save হবে
        const debouncedSave = debounce(doAutoSave, 800);
        imageInput.addEventListener('input', debouncedSave);
        labelInput.addEventListener('input', debouncedSave);
        // Save ব্যর্থ হলে স্ট্যাটাসে ক্লিক করে আবার try করা যাবে
        statusBtn.style.cursor = 'pointer';
        statusBtn.addEventListener('click', () => {
            if (statusBtn.textContent.includes('Retry')) doAutoSave();
        });
        const upBtn = card.querySelector('.admin-banner-move-btn[data-dir="up"]');
        const downBtn = card.querySelector('.admin-banner-move-btn[data-dir="down"]');
        if (upBtn) upBtn.addEventListener('click', () => moveBannerItem(movie, -1));
        if (downBtn) downBtn.addEventListener('click', () => moveBannerItem(movie, 1));
        container.appendChild(card);

        if (!movie.poster) {
            const imgEl = card.querySelector('.admin-db-thumb');
            fetchTmdbPosterQuick(movie).then(url => {
                if (url && imgEl && imgEl.isConnected) imgEl.src = url;
            });
        }
    });
}

// ✔ order নাম্বার এখন অ্যাডমিনকে ম্যানুয়ালি টাইপ করতে হয় না (duplicate/ভুল নাম্বার বসার
// সুযোগ ছিল) — Save করার সাথে সাথে auto পরের available number বসে যায়, আর
// ▲ / ▼ বাটন দিয়ে পজিশন বদলালে বাকি সবগুলোর নাম্বার automatically re-sequence হয়ে যায়।
async function saveBannerSettings(movie, changes, btn) {
    if (!movie || !movie.id) return;
    try {
        let featuredOrder = movie.featured_order ?? null;

        if (changes.featured) {
            if (movie.featured !== true) {
                // নতুন করে banner-এ যোগ হচ্ছে - সবার শেষে (পরের available number) বসবে
                const featuredList = getFeaturedSortedMovies().filter(m => m.id !== movie.id);
                const maxOrder = featuredList.reduce((max, m) => Math.max(max, m.featured_order ?? -1), -1);
                featuredOrder = maxOrder + 1;
            }
        } else {
            featuredOrder = null;
        }

        const { error } = await supabaseClient
            .from('movies')
            .update({
                featured: changes.featured,
                featured_order: featuredOrder,
                featured_image: changes.featured_image,
                featured_category: changes.featured_category,
                featured_category_label: changes.featured_category_label
            })
            .eq('id', movie.id);
        if (error) throw error;

        movie.featured = changes.featured;
        movie.featured_order = featuredOrder;
        movie.featured_image = changes.featured_image;
        movie.featured_category = changes.featured_category;
        movie.featured_category_label = changes.featured_category_label;

        // remove করার পর বাকিগুলোর নাম্বার gap ছাড়া 0,1,2... করে re-sequence করে দাও
        if (!changes.featured) {
            await resequenceBannerOrder();
        }

        const searchInput = document.getElementById('adminBannerSearchInput');
        renderAdminBannerList(searchInput ? searchInput.value.trim() : '');
        if (typeof renderHeroSlides === 'function') renderHeroSlides();
        if (btn) { btn.disabled = false; btn.textContent = 'Saved'; }
        showToast('✅ Banner settings saved for "' + (movie.title || 'this item') + '"');
    } catch (err) {
        console.error('Save banner settings error:', err);
        showToast('❌ Save failed: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
        if (btn) { btn.disabled = false; btn.textContent = '⚠️ Retry'; }
    }
}

// ▲/▼ চাপলে নির্দিষ্ট movie-টা তার পাশের movie-র সাথে position swap করে (নাম্বার swap)
async function moveBannerItem(movie, direction) {
    const list = getFeaturedSortedMovies();
    const index = list.findIndex(m => m.id === movie.id);
    const targetIndex = index + direction;
    if (index === -1 || targetIndex < 0 || targetIndex >= list.length) return;

    const other = list[targetIndex];
    const thisOrder = movie.featured_order ?? index;
    const otherOrder = other.featured_order ?? targetIndex;

    try {
        const [{ error: err1 }, { error: err2 }] = await Promise.all([
            supabaseClient.from('movies').update({ featured_order: otherOrder }).eq('id', movie.id),
            supabaseClient.from('movies').update({ featured_order: thisOrder }).eq('id', other.id)
        ]);
        if (err1 || err2) throw (err1 || err2);

        movie.featured_order = otherOrder;
        other.featured_order = thisOrder;

        const searchInput = document.getElementById('adminBannerSearchInput');
        renderAdminBannerList(searchInput ? searchInput.value.trim() : '');
        if (typeof renderHeroSlides === 'function') renderHeroSlides();
    } catch (err) {
        console.error('Reorder banner error:', err);
        showNoticeModal('❌ Reorder failed: ' + (err && err.message ? err.message : 'Unknown error'));
    }
}

// Banner থেকে বাদ পড়ার পর বাকি featured item গুলোর নাম্বার 0,1,2... ধারাবাহিকভাবে বসিয়ে দাও
// (যাতে gap বা duplicate না থাকে)
async function resequenceBannerOrder() {
    const list = getFeaturedSortedMovies();
    const updates = [];
    list.forEach((m, i) => {
        if (m.featured_order !== i) {
            m.featured_order = i;
            updates.push(supabaseClient.from('movies').update({ featured_order: i }).eq('id', m.id));
        }
    });
    if (updates.length) {
        try { await Promise.all(updates); } catch (e) { console.error('Resequence error:', e); }
    }
}

// ---------- Recycle Bin (soft delete / restore / purge) ----------

function updateAdminTrashBadge() {
    const badge = document.getElementById('adminTrashCount');
    if (!badge) return;
    const count = Array.isArray(allDeletedMovies) ? allDeletedMovies.length : 0;
    if (count > 0) {
        badge.textContent = count;
        badge.style.display = 'inline-block';
    } else {
        badge.style.display = 'none';
    }
}

// ---------- Custom in-page confirm modal (replaces native browser confirm()) ----------

function showConfirmModal(message, options) {
    options = options || {};
    const confirmText = options.confirmText || 'OK';
    const cancelText = options.cancelText || 'Cancel';
    const danger = options.danger !== false;

    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.className = 'custom-confirm-overlay';
        overlay.innerHTML = `
            <div class="custom-confirm-box">
                <button type="button" class="custom-confirm-x-btn" aria-label="Close">×</button>
                <div class="custom-confirm-message">${message}</div>
                <div class="custom-confirm-actions${options.centerActions ? ' center' : ''}">
                    <button type="button" class="custom-confirm-cancel-btn">${cancelText}</button>
                    <button type="button" class="custom-confirm-ok-btn${danger ? ' danger' : ''}">${confirmText}</button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);

        const cleanup = (result) => {
            overlay.remove();
            resolve(result);
        };

        overlay.querySelector('.custom-confirm-ok-btn').addEventListener('click', () => cleanup(true));
        overlay.querySelector('.custom-confirm-cancel-btn').addEventListener('click', () => cleanup(false));
        overlay.querySelector('.custom-confirm-x-btn').addEventListener('click', () => cleanup(false));
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) cleanup(false);
        });

        requestAnimationFrame(() => overlay.classList.add('open'));
    });
}

// টেক্সট ইনপুট সহ প্রম্পট মডাল (যেমন category rename করার সময় ব্যবহার হয়)
function showPromptModal(message, defaultValue) {
    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.className = 'custom-confirm-overlay';
        overlay.innerHTML = `
            <div class="custom-confirm-box">
                <button type="button" class="custom-confirm-x-btn" aria-label="Close">×</button>
                <div class="custom-confirm-message">${message}</div>
                <input type="text" class="custom-confirm-prompt-input" value="${escapeAttr(defaultValue || '')}">
                <div class="custom-confirm-actions">
                    <button type="button" class="custom-confirm-cancel-btn">Cancel</button>
                    <button type="button" class="custom-confirm-ok-btn">Rename</button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);
        const input = overlay.querySelector('.custom-confirm-prompt-input');

        const cleanup = (result) => {
            overlay.remove();
            resolve(result);
        };

        overlay.querySelector('.custom-confirm-ok-btn').addEventListener('click', () => cleanup(input.value));
        overlay.querySelector('.custom-confirm-cancel-btn').addEventListener('click', () => cleanup(null));
        overlay.querySelector('.custom-confirm-x-btn').addEventListener('click', () => cleanup(null));
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) cleanup(null);
        });
        input.addEventListener('keyup', (e) => {
            if (e.key === 'Enter') cleanup(input.value);
            if (e.key === 'Escape') cleanup(null);
        });

        requestAnimationFrame(() => {
            overlay.classList.add('open');
            input.focus();
            input.select();
        });
    });
}

// ছোট, নিজে থেকে মিলিয়ে যাওয়া টোস্ট নোটিফিকেশন — বড় centered modal-এর বদলে
// দ্রুত inline feedback দেয়ার জন্য (যেমন Banner Save করার পর)
// options: { actionLabel, onAction, duration } — actionLabel/onAction thakle toast-e ekta
// extra button (jemon "Undo") dekhabe, click korle onAction call hoye toast bondho hoye jabe.
function showToast(message, type, options) {
    options = options || {};
    let wrap = document.getElementById('toastWrap');
    if (!wrap) {
        wrap = document.createElement('div');
        wrap.id = 'toastWrap';
        wrap.className = 'toast-wrap';
        document.body.appendChild(wrap);
    }
    const toast = document.createElement('div');
    toast.className = 'toast-item' + (type === 'error' ? ' toast-error' : '');

    const msgSpan = document.createElement('span');
    msgSpan.className = 'toast-msg';
    msgSpan.textContent = message;
    toast.appendChild(msgSpan);

    let autoHideTimer;
    const dismiss = () => {
        clearTimeout(autoHideTimer);
        toast.classList.remove('show');
        toast.addEventListener('transitionend', () => toast.remove(), { once: true });
        setTimeout(() => toast.remove(), 500);
    };

    if (options.actionLabel && typeof options.onAction === 'function') {
        const actionBtn = document.createElement('button');
        actionBtn.type = 'button';
        actionBtn.className = 'toast-action-btn';
        actionBtn.textContent = options.actionLabel;
        actionBtn.addEventListener('click', () => {
            dismiss();
            options.onAction();
        });
        toast.appendChild(actionBtn);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close-btn';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';
    toast.appendChild(closeBtn);

    wrap.appendChild(toast);

    closeBtn.addEventListener('click', dismiss);

    requestAnimationFrame(() => toast.classList.add('show'));

    autoHideTimer = setTimeout(dismiss, options.duration || 2500);
}

function showNoticeModal(message, options) {
    options = options || {};
    const confirmText = options.confirmText || 'OK';

    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.className = 'custom-confirm-overlay';
        overlay.innerHTML = `
            <div class="custom-confirm-box">
                <button type="button" class="custom-confirm-x-btn" aria-label="Close">×</button>
                <div class="custom-confirm-message">${message}</div>
                <div class="custom-confirm-actions">
                    <button type="button" class="custom-confirm-ok-btn">${confirmText}</button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);

        const cleanup = () => {
            overlay.remove();
            resolve();
        };

        overlay.querySelector('.custom-confirm-ok-btn').addEventListener('click', cleanup);
        overlay.querySelector('.custom-confirm-x-btn').addEventListener('click', cleanup);
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) cleanup();
        });

        requestAnimationFrame(() => overlay.classList.add('open'));
    });
}

async function deleteMovieToTrash(movie) {
    if (!movie || !movie.id) return;
    const ok = await showConfirmModal(`Delete "${movie.title || 'this item'}"? It will stay in the Recycle Bin for 30 days.`, { confirmText: 'Delete' });
    if (!ok) return;

    try {
        const nowIso = new Date().toISOString();
        const { error } = await supabaseClient.from('movies').update({ deleted_at: nowIso }).eq('id', movie.id);
        if (error) throw error;

        // Move locally without a full refetch
        allMovies = allMovies.filter(m => m.id !== movie.id);
        movie.deleted_at = nowIso;
        allDeletedMovies.unshift(movie);

        const searchInput = document.getElementById('adminSearchInput');
        renderAdminDatabaseList(searchInput ? searchInput.value.trim() : '');
        updateAdminTrashBadge();
    } catch (err) {
        console.error('Delete error:', err);
        showNoticeModal('❌ Delete failed: ' + (err && err.message ? err.message : 'Unknown error'));
    }
}

async function restoreMovieFromTrash(movie) {
    if (!movie || !movie.id) return;
    try {
        const { error } = await supabaseClient.from('movies').update({ deleted_at: null }).eq('id', movie.id);
        if (error) throw error;

        allDeletedMovies = allDeletedMovies.filter(m => m.id !== movie.id);
        delete movie.deleted_at;
        allMovies.unshift(movie);

        renderAdminTrashList();
        updateAdminTrashBadge();
    } catch (err) {
        console.error('Restore error:', err);
        showNoticeModal('❌ Restore failed: ' + (err && err.message ? err.message : 'Unknown error'));
    }
}

async function permanentlyDeleteMovie(movie, skipConfirm) {
    if (!movie || !movie.id) return;
    if (!skipConfirm) {
        const ok = await showConfirmModal(`Permanently delete "${movie.title || 'this item'}"? This cannot be undone.`, { confirmText: 'Delete Forever' });
        if (!ok) return;
    }

    try {
        const { error } = await supabaseClient.from('movies').delete().eq('id', movie.id);
        if (error) throw error;

        allDeletedMovies = allDeletedMovies.filter(m => m.id !== movie.id);
        if (!skipConfirm) {
            renderAdminTrashList();
            updateAdminTrashBadge();
        }
    } catch (err) {
        console.error('Permanent delete error:', err);
        if (!skipConfirm) showNoticeModal('❌ Permanent delete failed: ' + (err && err.message ? err.message : 'Unknown error'));
    }
}

// Silently hard-deletes any recycle bin item older than TRASH_RETENTION_DAYS
function purgeExpiredTrash() {
    if (!Array.isArray(allDeletedMovies) || allDeletedMovies.length === 0) return;
    const cutoff = Date.now() - TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const expired = allDeletedMovies.filter(m => {
        const t = m.deleted_at ? new Date(m.deleted_at).getTime() : 0;
        return t && t <= cutoff;
    });
    if (expired.length === 0) return;

    expired.forEach(movie => permanentlyDeleteMovie(movie, true));
    allDeletedMovies = allDeletedMovies.filter(m => {
        const t = m.deleted_at ? new Date(m.deleted_at).getTime() : 0;
        return !(t && t <= cutoff);
    });
    updateAdminTrashBadge();
}

function daysLeftInTrash(movie) {
    if (!movie.deleted_at) return TRASH_RETENTION_DAYS;
    const deletedTime = new Date(movie.deleted_at).getTime();
    const elapsedDays = (Date.now() - deletedTime) / (24 * 60 * 60 * 1000);
    return Math.max(0, Math.ceil(TRASH_RETENTION_DAYS - elapsedDays));
}

function renderAdminTrashList() {
    const container = document.getElementById('adminTrashList');
    if (!container) return;
    container.innerHTML = '';

    updateAdminTrashBadge();

    const source = Array.isArray(allDeletedMovies) ? allDeletedMovies : [];
    if (source.length === 0) {
        container.innerHTML = moviesDataLoaded
            ? '<div class="admin-db-empty">Recycle Bin is empty.</div>'
            : '<div class="admin-db-empty">Loading content...</div>';
        return;
    }

    source.forEach(movie => {
        const card = document.createElement('div');
        card.className = 'admin-db-card';
        const cats = Array.isArray(movie.category) ? movie.category.join(', ') : (movie.category || '');
        const typeLabel = movie.tmdbType === 'tv' ? 'TV Series' : 'Movie';
        const daysLeft = daysLeftInTrash(movie);
        card.innerHTML = `
            <img class="admin-db-thumb" src="${movie.poster || ADMIN_POSTER_PLACEHOLDER}" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${ADMIN_POSTER_PLACEHOLDER}';">
            <div class="admin-db-info">
                <div class="admin-db-title">${movie.title || 'Untitled'}</div>
                <div class="admin-db-meta">${typeLabel} · ${cats || 'No category'}</div>
                <div class="admin-db-days-left">🗑 ${daysLeft} day${daysLeft === 1 ? '' : 's'} left before permanent deletion</div>
            </div>
            <div class="admin-db-actions">
                <button type="button" class="admin-db-restore-btn">Restore</button>
                <button type="button" class="admin-db-perma-delete-btn">Delete Forever</button>
            </div>
        `;
        card.querySelector('.admin-db-restore-btn').addEventListener('click', () => restoreMovieFromTrash(movie));
        card.querySelector('.admin-db-perma-delete-btn').addEventListener('click', () => permanentlyDeleteMovie(movie));
        container.appendChild(card);

        // No poster saved manually — auto-fetch a small poster thumbnail from TMDB
        if (!movie.poster) {
            const imgEl = card.querySelector('.admin-db-thumb');
            fetchTmdbPosterQuick(movie).then(url => {
                if (url && imgEl && imgEl.isConnected) {
                    imgEl.src = url;
                }
            });
        }
    });
}

// ---------- 📥 Request Here (admin panel) ----------
// Reads the "requests" table, populated by the floating "Request Here" widget's submitChatRequest().
let allAdminRequests = [];
let lastAdminRequestsFetchError = null;

async function fetchAdminRequests() {
    try {
        const { data, error } = await supabaseClient
            .from('requests')
            .select('*')
            .order('created_at', { ascending: false });

        if (error) {
            console.error('Error fetching requests:', error.message);
            lastAdminRequestsFetchError = error.message;
            allAdminRequests = [];
            return;
        }
        lastAdminRequestsFetchError = null;
        allAdminRequests = data || [];
        updateAdminRequestsBadge();
    } catch (err) {
        console.error('Unexpected error loading requests:', err);
        lastAdminRequestsFetchError = err?.message || 'Unknown error';
        allAdminRequests = [];
    }
}

function updateAdminRequestsBadge() {
    const badge = document.getElementById('adminRequestsCount');
    if (!badge) return;
    const count = Array.isArray(allAdminRequests) ? allAdminRequests.length : 0;
    if (count > 0) { badge.textContent = count; badge.style.display = 'inline-block'; }
    else badge.style.display = 'none';
}

// রিকোয়েস্ট করা নামটা সাইটে আগে থেকেই আপলোড করা আছে কিনা — টাইটেল মিলিয়ে (বছর/স্পেস/কেস উপেক্ষা করে) auto-detect করে
function findMatchingMovieForRequest(requestTitle) {
    if (!requestTitle || !Array.isArray(allMovies)) return null;
    const normalize = (s) => String(s || '').toLowerCase().replace(/\(\d{4}(-\d{2,4})?\)/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const target = normalize(requestTitle);
    if (!target) return null;
    return allMovies.find(m => normalize(m.title) === target) || null;
}

// রিকোয়েস্টে দেওয়া reference_link ফিল্ডটা অনেক সময় শুধু IMDb/TMDB ID (যেমন tt8416494) অথবা প্লেইন লিংক হতে পারে।
// এই ফাংশনটা যেটাই থাকুক না কেন সেটাকে একটা ক্লিকযোগ্য, ওপেন করা যায় এমন URL-এ বদলে দেয়, যাতে অ্যাডমিন
// এক ক্লিকেই মুভি/সিরিজটা IMDb/TMDB-তে গিয়ে ভালোভাবে যাচাই করে নিতে পারে কোনটা রিকোয়েস্ট করা হয়েছে।
function buildRequestReferenceUrl(rawLink) {
    const link = String(rawLink || '').trim();
    if (!link) return null;

    // ইতিমধ্যে একটা পূর্ণ লিংক (IMDb/TMDB/অন্য যেকোনো URL) দেওয়া থাকলে সরাসরি সেটাই ব্যবহার হবে
    if (/^https?:\/\//i.test(link)) return link;

    // শুধু IMDb ID দেওয়া থাকলে (যেমন: tt8416494) সরাসরি IMDb টাইটেল পেজে নিয়ে যাবে
    const imdbMatch = link.match(/^(tt\d{5,9})$/i);
    if (imdbMatch) return `https://www.imdb.com/title/${imdbMatch[1].toLowerCase()}/`;

    // www./ছাড়া ডোমেইন-এর মত কিছু দেওয়া থাকলে (যেমন themoviedb.org/movie/...) তার আগে https:// বসিয়ে দেওয়া হবে
    if (/^[a-z0-9-]+\.[a-z]{2,}(\/|$)/i.test(link)) return `https://${link}`;

    // শুধু সংখ্যা দেওয়া থাকলে (TMDB ID) — মুভি নাকি সিরিজ নিশ্চিত না হওয়ায় TMDB সার্চ পেজে নিয়ে যাবে
    if (/^\d+$/.test(link)) return `https://www.themoviedb.org/search?query=${encodeURIComponent(link)}`;

    // অন্য যেকোনো টেক্সট হলে সেটা দিয়ে IMDb-তে সার্চ করে দেখাবে
    return `https://www.imdb.com/find/?q=${encodeURIComponent(link)}`;
}

function renderAdminRequestsList(filter) {
    const container = document.getElementById('adminRequestsList');
    if (!container) return;
    container.innerHTML = '';
    updateAdminRequestsBadge();

    if (lastAdminRequestsFetchError) {
        container.innerHTML = `<div class="admin-db-empty" style="color:#f87171;">⚠️ Could not load requests (${escapeHtml(lastAdminRequestsFetchError)}). This is usually a database permissions (RLS) issue — see fix-database-permissions.sql </div>`;
        return;
    }

    const q = (filter || '').trim().toLowerCase();
    const source = (Array.isArray(allAdminRequests) ? allAdminRequests : []).filter(r =>
        !q || (r.movie_title || '').toLowerCase().includes(q)
    );

    if (source.length === 0) {
        container.innerHTML = `<div class="admin-db-empty">${q ? 'No matching requests found.' : 'No requests yet.'}</div>`;
        return;
    }

    source.forEach(reqItem => {
        const card = document.createElement('div');
        card.className = 'admin-db-card';
        const timeAgo = formatTimeAgo(reqItem.created_at) || '';
        const yearPart = reqItem.release_year ? ` (${escapeHtml(String(reqItem.release_year))})` : '';
        const alreadyOnSite = !!findMatchingMovieForRequest(reqItem.movie_title); // টাইটেল মিলে গেলে auto-detect করে দেখায়
        const referenceUrl = buildRequestReferenceUrl(reqItem.reference_link); // IMDb/TMDB id/link -> ওপেন করা যায় এমন URL
        card.innerHTML = `
            <div class="admin-db-info">
                <div class="admin-db-title">${escapeHtml(reqItem.movie_title || 'Untitled')}${yearPart}</div>
                ${reqItem.reference_link ? `
                <div class="admin-alert-url admin-request-link-row">
                    <span class="admin-request-link-text" title="${escapeAttr(reqItem.reference_link)}">${escapeHtml(formatLinkForDisplay(reqItem.reference_link))}</span>
                    ${referenceUrl ? `<button type="button" class="admin-request-link-btn" title="Open on IMDb/TMDB">🔗 Open Link</button>` : ''}
                </div>` : ''}
                <div class="admin-alert-meta-row">${alreadyOnSite ? '<span class="admin-alert-source-tag auto">✅ Already on Site</span>' : ''}<span class="admin-alert-time">${timeAgo}</span></div>
            </div>
            <div class="admin-db-actions">
                <button type="button" class="admin-db-edit-btn admin-request-add-btn">🎬 Add to Site</button>
                <button type="button" class="admin-db-restore-btn admin-request-uploaded-btn">✅ Already Uploaded</button>
                <button type="button" class="admin-db-delete-btn admin-request-delete-btn">🗑 Delete</button>
            </div>
        `;
        const linkBtn = card.querySelector('.admin-request-link-btn');
        if (linkBtn) linkBtn.addEventListener('click', () => window.open(referenceUrl, '_blank', 'noopener'));
        card.querySelector('.admin-request-add-btn').addEventListener('click', () => addRequestToSite(reqItem));
        card.querySelector('.admin-request-uploaded-btn').addEventListener('click', () => deleteAdminRequest(reqItem));
        card.querySelector('.admin-request-delete-btn').addEventListener('click', () => deleteAdminRequest(reqItem));
        container.appendChild(card);
    });
}

// রিকোয়েস্ট করা নামটা সরাসরি Add/Edit Content ফর্মে বসিয়ে দেয়, যাতে দ্রুত আপলোড করা যায়
function addRequestToSite(reqItem) {
    switchAdminTab('add');
    resetAdminForm();
    const titleInput = document.getElementById('adminTitle');
    if (titleInput) {
        let prefill = reqItem.movie_title || '';
        if (reqItem.release_year) prefill += ` (${reqItem.release_year})`;
        titleInput.value = prefill;
        titleInput.focus();
    }
}

async function deleteAdminRequest(reqItem) {
    if (!reqItem || !reqItem.id) return;
    try {
        const { error } = await supabaseClient.from('requests').delete().eq('id', reqItem.id);
        if (error) throw error;
        allAdminRequests = allAdminRequests.filter(r => r.id !== reqItem.id);
        const searchInput = document.getElementById('adminRequestSearchInput');
        renderAdminRequestsList(searchInput ? searchInput.value.trim() : '');
    } catch (err) {
        console.error('Delete request error:', err);
        showNoticeModal('❌ Could not delete request: ' + (err && err.message ? err.message : 'Unknown error'));
    }
}

// ---------- ✉️ Messages (admin panel) ----------
// Reads the "support_messages" table, populated by the floating widget's "Chat with support" tab.
let allAdminMessages = [];
let lastAdminMessagesFetchError = null;

async function fetchAdminMessages() {
    try {
        const { data, error } = await supabaseClient
            .from('support_messages')
            .select('*')
            .order('created_at', { ascending: false });

        if (error) {
            console.error('Error fetching messages:', error.message);
            lastAdminMessagesFetchError = error.message;
            allAdminMessages = [];
            return;
        }
        lastAdminMessagesFetchError = null;
        allAdminMessages = data || [];
        updateAdminMessagesBadge();
    } catch (err) {
        console.error('Unexpected error loading messages:', err);
        lastAdminMessagesFetchError = err?.message || 'Unknown error';
        allAdminMessages = [];
    }
}

function updateAdminMessagesBadge() {
    const badge = document.getElementById('adminMessagesCount');
    if (!badge) return;
    const count = Array.isArray(allAdminMessages) ? allAdminMessages.filter(m => m.sender !== 'admin').length : 0;
    if (count > 0) { badge.textContent = count; badge.style.display = 'inline-block'; }
    else badge.style.display = 'none';
}

function renderAdminMessagesList() {
    const container = document.getElementById('adminMessagesList');
    if (!container) return;
    container.innerHTML = '';
    updateAdminMessagesBadge();

    if (lastAdminMessagesFetchError) {
        container.innerHTML = `<div class="admin-db-empty" style="color:#f87171;">⚠️ Could not load messages (${escapeHtml(lastAdminMessagesFetchError)}). This is usually a database permissions (RLS) issue — see fix-database-permissions.sql </div>`;
        return;
    }

    const source = Array.isArray(allAdminMessages) ? allAdminMessages : [];
    if (source.length === 0) {
        container.innerHTML = '<div class="admin-db-empty">No messages yet.</div>';
        return;
    }

    source.forEach(msg => {
        const card = document.createElement('div');
        card.className = 'admin-db-card';
        const isAdminMsg = msg.sender === 'admin';
        const timeAgo = formatTimeAgo(msg.created_at) || '';
        card.innerHTML = `
            <div class="admin-db-info">
                <div class="admin-db-title">${isAdminMsg ? '🛠 Admin (You)' : '👤 Visitor'}</div>
                <div class="admin-db-meta">${escapeHtml(msg.message || '')}</div>
                ${msg.image_url ? `<a href="${escapeHtml(msg.image_url)}" target="_blank" rel="noopener"><img src="${escapeHtml(msg.image_url)}" alt="Attached image" loading="lazy" style="max-width:180px;max-height:180px;border-radius:8px;margin-top:8px;display:block;"></a>` : ''}
                <div class="admin-alert-meta-row"><span class="admin-alert-time">${timeAgo}</span></div>
            </div>
            <div class="admin-db-actions">
                <button type="button" class="admin-db-delete-btn admin-message-delete-btn">🗑 Delete</button>
            </div>
        `;
        card.querySelector('.admin-message-delete-btn').addEventListener('click', () => deleteAdminMessage(msg));
        container.appendChild(card);
    });
}

async function deleteAdminMessage(msg) {
    if (!msg || !msg.id) return;
    try {
        const { error } = await supabaseClient.from('support_messages').delete().eq('id', msg.id);
        if (error) throw error;
        allAdminMessages = allAdminMessages.filter(m => m.id !== msg.id);
        renderAdminMessagesList();
    } catch (err) {
        console.error('Delete message error:', err);
        showNoticeModal('❌ Could not delete message: ' + (err && err.message ? err.message : 'Unknown error'));
    }
}

// ---------- 🔔 Broken Link Alerts (admin panel) ----------
// Requires the "link_alerts" table. See link_alerts_schema.sql for the one-time database setup.

let lastLinkAlertsFetchError = null; // fetch সত্যিই ফেইল করলে সেটা যেন "সব ঠিক আছে ✅" থেকে আলাদা দেখায়

async function fetchLinkAlerts() {
    try {
        const { data, error } = await supabaseClient
            .from('link_alerts')
            .select('*')
            .eq('status', 'open')
            .order('created_at', { ascending: false });

        if (error) {
            console.error('Error fetching link alerts:', error.message);
            lastLinkAlertsFetchError = error.message;
            allLinkAlerts = [];
            return;
        }
        lastLinkAlertsFetchError = null;
        allLinkAlerts = data || [];
        updateAdminAlertsBadge();
    } catch (err) {
        console.error('Unexpected error loading link alerts:', err);
        lastLinkAlertsFetchError = err?.message || 'Unknown error';
        allLinkAlerts = [];
    }
}

function updateAdminAlertsBadge() {
    const badge = document.getElementById('adminAlertsCount');
    if (!badge) return;
    const count = Array.isArray(allLinkAlerts) ? allLinkAlerts.length : 0;
    if (count > 0) {
        badge.textContent = count;
        badge.style.display = 'inline-block';
    } else {
        badge.style.display = 'none';
    }
}

function renderAdminAlertsList() {
    const container = document.getElementById('adminAlertsList');
    if (!container) return;
    container.innerHTML = '';

    updateAdminAlertsBadge();

    // fetch টাই ব্যর্থ হলে (যেমন RLS SELECT policy না থাকলে) সেটা "সব ঠিক আছে ✅" এর
    // বদলে স্পষ্ট এরর হিসেবে দেখাও, নাহলে আসল রিপোর্ট থাকলেও admin বুঝতে পারবে না
    if (lastLinkAlertsFetchError) {
        container.innerHTML = `<div class="admin-db-empty" style="color:#f87171;">⚠️ Could not load reports (${escapeHtml(lastLinkAlertsFetchError)}). This is usually a database permissions (RLS) issue — see fix-database-permissions.sql.</div>`;
        return;
    }

    const source = Array.isArray(allLinkAlerts) ? allLinkAlerts : [];
    if (source.length === 0) {
        container.innerHTML = '<div class="admin-db-empty">No Broken Link Alerts. All links are working fine ✅</div>';
        return;
    }

    source.forEach(alert => {
        const card = document.createElement('div');
        card.className = 'admin-db-card admin-alert-card';
        const isAuto = alert.source === 'auto_check';
        const sourceTag = isAuto ? '<span class="admin-alert-source-tag auto">🤖 Auto-Check</span>' : '<span class="admin-alert-source-tag">👤 Visitor Report</span>';
        const timeAgo = formatTimeAgo(alert.created_at) || '';
        const reporterAvatar = alert.reporter_avatar_url
            ? `<img class="admin-db-thumb" src="${escapeHtml(alert.reporter_avatar_url)}" referrerpolicy="no-referrer" style="border-radius:50%;" onerror="this.style.display='none';">`
            : '';
        card.innerHTML = `
            ${reporterAvatar}
            <div class="admin-db-info">
                <div class="admin-db-title">${escapeHtml(alert.movie_title || 'Untitled')}</div>
                <div class="admin-db-meta">${escapeHtml(alert.link_label || 'Download Link')}</div>
                <div class="admin-alert-url" title="${escapeAttr(alert.link_url || '')}">${escapeHtml(formatLinkForDisplay(alert.link_url || ''))}</div>
                <div class="admin-alert-meta-row">${sourceTag}<span class="admin-alert-time">${timeAgo}</span></div>
            </div>
            <div class="admin-db-actions admin-alert-actions">
                <button type="button" class="admin-db-edit-btn admin-alert-update-btn">🖊 Update Link</button>
                <button type="button" class="admin-db-restore-btn admin-alert-resolve-btn">✅ Resolved</button>
                <button type="button" class="admin-db-delete-btn admin-alert-dismiss-btn">🗑 Dismiss</button>
            </div>
        `;
        card.querySelector('.admin-alert-update-btn').addEventListener('click', () => openLinkAlertInEditor(alert));
        card.querySelector('.admin-alert-resolve-btn').addEventListener('click', () => resolveLinkAlert(alert));
        card.querySelector('.admin-alert-dismiss-btn').addEventListener('click', () => resolveLinkAlert(alert, true));
        container.appendChild(card);
    });
}

async function resolveLinkAlert(alert, isDismiss) {
    if (!alert || !alert.id) return;
    try {
        const nowIso = new Date().toISOString();
        const { error } = await supabaseClient.from('link_alerts').update({ status: 'resolved', resolved_at: nowIso }).eq('id', alert.id);
        if (error) throw error;

        allLinkAlerts = allLinkAlerts.filter(a => a.id !== alert.id);
        renderAdminAlertsList();
    } catch (err) {
        console.error('Resolve alert error:', err);
        showNoticeModal('❌ Could not update alert: ' + (err && err.message ? err.message : 'Unknown error'));
    }
}

function openLinkAlertInEditor(alert) {
    if (!alert || !alert.movie_id) return;
    const movie = (Array.isArray(allMovies) ? allMovies.find(m => m.id === alert.movie_id) : null)
        || (Array.isArray(allDeletedMovies) ? allDeletedMovies.find(m => m.id === alert.movie_id) : null);

    if (!movie) {
        showNoticeModal('This content was not found in the database — it may have been permanently deleted.');
        return;
    }

    switchAdminTab('add');
    loadMovieIntoAdminForm(movie);

    const msgEl = document.getElementById('adminFormMsg');
    if (msgEl) {
        msgEl.textContent = `🔔 Reported link: "${alert.link_label || 'Download Link'}" — check the links below and enter a new link, then click Update Content.`;
        msgEl.className = 'admin-form-msg error';
    }
}

// ==================== COMMENTS SYSTEM ====================
// No login required — everything (name + comment) is typed straight
// into the box and saved to the database. Nothing is kept in the
// browser (no localStorage) — the name field is just remembered
// in memory for this page view so replies don't need retyping it.
// Requires the "comments" table. See comments_schema_v2_no_login.sql
// for the one-time database setup.

const QUICK_EMOJIS = ['😀','😂','😍','😮','😢','😡','👍','🔥','❤️','🎬'];
const REACTION_OPTIONS = ['❤️','👍','😂','😮','🔥'];
let myCommentIdentityCache = null; // লগইন করা ইউজারের নাম+ছবি ক্যাশ করে রাখে, বারবার প্রোফাইল ফেচ করতে হয় না

// লগইন করা ইউজার থাকলে তার আসল নাম আর প্রোফাইল ছবি (profiles টেবিল থেকে) নিয়ে আসে -
// comment box এ এখন আর কেউ নিজের নাম টাইপ করে না, এখান থেকেই বসে যায়
async function getMyCommentIdentity() {
    if (!currentAuthSession?.user) return null;
    if (myCommentIdentityCache && myCommentIdentityCache.userId === currentAuthSession.user.id) return myCommentIdentityCache;

    const isAdmin = isCurrentUserAdmin(currentAuthSession);
    // Admin logs in with a synthetic "702640shamil@admin.com" address that has no real
    // profile — falling back to the email's local-part would show "702640shamil" as the
    // name, so admin always displays simply as "Admin" instead.
    let name = isAdmin ? 'Admin' : (currentAuthSession.user.user_metadata?.full_name || getDisplayUsername(currentAuthSession));
    let avatarUrl = '';
    if (!isAdmin) {
        try {
            const { data, error } = await supabaseClient
                .from('profiles')
                .select('username, full_name, avatar_url')
                .eq('id', currentAuthSession.user.id)
                .maybeSingle();
            if (!error && data) {
                name = data.full_name || data.username || name;
                avatarUrl = data.avatar_url || '';
            }
        } catch (e) {
            console.error('Could not load comment identity:', e);
        }
    }

    myCommentIdentityCache = { userId: currentAuthSession.user.id, name, avatarUrl, isAdmin };
    return myCommentIdentityCache;
}

function renderCommentsSectionShell() {
    const isCollapsed = localStorage.getItem('commentsCollapsed') === 'true';
    return `
    <div class="comments-section${isCollapsed ? ' collapsed' : ''}" id="commentsSectionWrap">
        <div class="comments-header" id="commentsHeaderToggle" onclick="toggleCommentsSection()">
            <div class="comments-header-left">
                <span class="comments-title">Comments</span>
                <span class="comments-count-badge" id="commentsCountBadge">0</span>
            </div>
            <div class="comments-header-right">
                <div class="comments-sort-tabs" id="commentsSortTabs" onclick="event.stopPropagation()">
                    <button type="button" class="comments-sort-btn" data-sort="top" onclick="setCommentsSortMode('top')">Top</button>
                    <button type="button" class="comments-sort-btn active" data-sort="newest" onclick="setCommentsSortMode('newest')">Newest</button>
                </div>
                <span class="comments-collapse-chevron">▾</span>
            </div>
        </div>
        <div class="comments-body" id="commentsBody">
            <div class="comment-composer" id="commentComposerWrap"></div>
            <div class="comments-list" id="commentsList">
                <div class="comments-loading">Loading comments…</div>
            </div>
        </div>
    </div>`;
}

function toggleCommentsSection() {
    const wrap = document.getElementById('commentsSectionWrap');
    if (!wrap) return;
    const collapsedNow = wrap.classList.toggle('collapsed');
    localStorage.setItem('commentsCollapsed', collapsedNow ? 'true' : 'false');
}

function initCommentsSection(movie) {
    if (!movie || movie.id === undefined || movie.id === null) return;
    commentsCurrentMovieId = movie.id;
    renderCommentComposer();
    loadComments(movie.id);
}

function scrollToComments() {
    const wrap = document.getElementById('commentsSectionWrap');
    if (!wrap) return;
    if (wrap.classList.contains('collapsed')) toggleCommentsSection();
    wrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---------------- Composer (top comment box) ----------------
// কমেন্ট করতে হলে অবশ্যই লগইন থাকতে হবে - লগইন না থাকলে "Please login" prompt দেখায়,
// লগইন থাকলে ইউজারের আসল প্রোফাইল ছবি আর নাম বসিয়ে দেয় (আর কোনো নাম টাইপ করার বক্স থাকে না)।
function renderCommentComposer() {
    const wrap = document.getElementById('commentComposerWrap');
    if (!wrap) return;

    if (!currentAuthSession?.user) {
        wrap.innerHTML = `
        <div class="comment-login-prompt">
            <span>Please login to leave a comment.</span>
            <button type="button" onclick="openAuthModal('signin')">Login</button>
        </div>`;
        return;
    }

    // আগে একটা lightweight loading state দেখাও, প্রোফাইল ফেচ শেষ হলে আসল avatar+নাম বসবে
    wrap.innerHTML = `
    <div class="comment-input-row">
        <div class="comment-avatar" id="commentComposerAvatar">…</div>
        <div class="comment-input-box">
            <div class="comment-composer-identity">
                <span class="comment-composer-name" id="commentComposerName">Loading…</span>
            </div>
            <textarea id="commentMainInput" class="comment-textarea" placeholder="Share your thoughts..." rows="1" oninput="autoGrowTextarea(this)"></textarea>
            <div class="comment-input-actions">
                <span class="comment-emoji-btn" onclick="toggleEmojiPicker('commentMainInput', this)">🙂</span>
                <span></span>
                <button type="button" class="comment-submit-btn" onclick="submitTopLevelComment()">COMMENT</button>
            </div>
        </div>
    </div>`;

    getMyCommentIdentity().then(identity => {
        if (!identity) return; // ততক্ষণে হয়তো sign out হয়ে গেছে
        renderComposerIdentity('commentComposerAvatar', 'commentComposerName', identity);
    });
}

// অ্যাভাটার box টাকে ছবি (থাকলে) অথবা নামের প্রথম অক্ষর দিয়ে ভরে দেয়, আর পাশে আসল নাম বসায়
function renderComposerIdentity(avatarElId, nameElId, identity) {
    const avatarEl = document.getElementById(avatarElId);
    const nameEl = document.getElementById(nameElId);
    if (avatarEl) {
        avatarEl.innerHTML = identity.avatarUrl
            ? `<img src="${escapeHtml(identity.avatarUrl)}" class="comment-composer-avatar-img" alt="">`
            : '';
        if (!identity.avatarUrl) avatarEl.textContent = commentInitial(identity.name);
        avatarEl.classList.toggle('admin-avatar', !!identity.isAdmin);
    }
    if (nameEl) {
        nameEl.textContent = identity.name;
        const existingBadge = nameEl.parentElement?.querySelector('.comment-admin-badge');
        if (existingBadge) existingBadge.remove();
        if (identity.isAdmin) {
            nameEl.insertAdjacentHTML('afterend', '<span class="comment-admin-badge">👑 Admin</span>');
        }
    }
}

// ---------------- Fetching & rendering comments ----------------

function commentInitial(name) {
    return (name || '?').trim().charAt(0).toUpperCase() || '?';
}

function escapeHtml(str) {
    return String(str == null ? '' : str).replace(/[&<>"']/g, s => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[s]));
}

async function loadComments(movieId) {
    if (movieId === undefined || movieId === null) return;
    const listEl = document.getElementById('commentsList');
    if (!listEl) return;

    const { data, error } = await supabaseClient
        .from('comments')
        .select('*')
        .eq('movie_id', movieId)
        .order('created_at', { ascending: false });

    if (error) {
        console.error('Load comments error:', error);
        listEl.innerHTML = `<div class="comments-loading">Couldn't load comments.</div>`;
        return;
    }

    const all = data || [];
    const topLevel = all.filter(c => !c.parent_id);
    const repliesByParent = {};
    all.filter(c => c.parent_id).forEach(r => {
        (repliesByParent[r.parent_id] = repliesByParent[r.parent_id] || []).push(r);
    });
    Object.values(repliesByParent).forEach(arr => arr.sort((a, b) => new Date(a.created_at) - new Date(b.created_at)));

    const countBadge = document.getElementById('commentsCountBadge');
    if (countBadge) countBadge.textContent = all.length;

    const commentsStatVal = document.getElementById('modalCommentsCountVal');
    if (commentsStatVal) commentsStatVal.textContent = `${all.length} comment${all.length === 1 ? '' : 's'}`;

    let sorted;
    if (commentsSortMode === 'top') {
        sorted = [...topLevel].sort((a, b) => {
            const aScore = (repliesByParent[a.id] ? repliesByParent[a.id].length : 0) + totalReactionCount(a);
            const bScore = (repliesByParent[b.id] ? repliesByParent[b.id].length : 0) + totalReactionCount(b);
            if (bScore !== aScore) return bScore - aScore;
            return new Date(b.created_at) - new Date(a.created_at);
        });
    } else {
        sorted = [...topLevel].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    }

    if (sorted.length === 0) {
        listEl.innerHTML = `<div class="comments-empty">No comments yet. Be the first to share your thoughts!</div>`;
        return;
    }

    listEl.innerHTML = sorted.map(c => renderCommentNode(c, repliesByParent[c.id] || [])).join('');
}

function setCommentsSortMode(mode) {
    commentsSortMode = mode;
    document.querySelectorAll('.comments-sort-btn').forEach(b => b.classList.toggle('active', b.dataset.sort === mode));
    loadComments(commentsCurrentMovieId);
}

function totalReactionCount(comment) {
    const r = comment.reactions || {};
    return Object.values(r).reduce((sum, n) => sum + (n || 0), 0);
}

function myReactionFor(commentId) {
    return localStorage.getItem(`commentReaction_${commentId}`);
}

function renderReactionControls(comment) {
    const entries = Object.entries(comment.reactions || {}).filter(([, count]) => count > 0);
    const reactionBadge = entries.length ? `
        <div class="comment-reactions-row" onclick="toggleReactionPicker(${comment.id})">
            ${entries
                .sort((a, b) => b[1] - a[1])
                .map(([emoji, count]) => `<span class="comment-reaction-pill${myReactionFor(comment.id) === emoji ? ' picked' : ''}">${emoji} ${count}</span>`)
                .join('')}
        </div>` : '';

    const myEmoji = myReactionFor(comment.id);
    const reactPicker = `
        <span class="comment-react-btn${myEmoji ? ' picked' : ''}" onclick="toggleReactionPicker(${comment.id})" title="React">🙂+</span>
        <div class="comment-reaction-picker" id="reactionPicker-${comment.id}" style="display:none;">
            ${REACTION_OPTIONS.map(e => `<span class="${myEmoji === e ? 'picked' : ''}" onclick="setCommentReaction(${comment.id}, '${e}')">${e}</span>`).join('')}
        </div>`;

    return { reactionBadge, reactPicker };
}

function renderSingleCommentHTML(comment, isReply) {
    const isAdminViewer = isCurrentUserAdmin(currentAuthSession);
    const name = comment.guest_name || 'Guest';
    const isAdminComment = !!comment.is_admin;
    const timeLabel = formatTimeAgo(comment.created_at) || 'just now';
    const { reactionBadge, reactPicker } = renderReactionControls(comment);
    const deleteBtn = isAdminViewer
        ? `<span class="comment-delete-btn" onclick="deleteCommentInline(${comment.id})" title="Delete comment">🗑</span>` : '';
    const avatarInner = comment.avatar_url
        ? `<img src="${escapeHtml(comment.avatar_url)}" class="comment-avatar-img" alt="">`
        : commentInitial(name);

    return `
        <div class="comment-avatar${isAdminComment ? ' admin-avatar' : ''}">${avatarInner}</div>
        <div class="comment-content-col">
            <div class="comment-meta-row">
                <span class="comment-author-name">${escapeHtml(name)}</span>
                ${isAdminComment ? '<span class="comment-admin-badge">👑 Admin</span>' : ''}
                <span class="comment-dot">•</span>
                <span class="comment-time">${timeLabel}</span>
            </div>
            <div class="comment-text">${escapeHtml(comment.content)}</div>
            ${reactionBadge}
            <div class="comment-actions-row">
                ${reactPicker}
                ${!isReply ? `<span class="comment-reply-link" onclick="toggleReplyBox(${comment.id})">Reply</span>` : ''}
                ${deleteBtn}
            </div>
        </div>`;
}

function renderCommentNode(comment, replies) {
    const repliesHTML = replies.map(r => `<div class="comment-node comment-reply-node">${renderSingleCommentHTML(r, true)}</div>`).join('');

    return `
    <div class="comment-node" id="comment-${comment.id}">
        ${renderSingleCommentHTML(comment, false)}
    </div>
    <div class="comment-reply-form-wrap" id="replyForm-${comment.id}" style="display:none;"></div>
    ${replies.length ? `<div class="comment-replies-list">${repliesHTML}</div>` : ''}
    `;
}

// ---------------- Posting comments & replies ----------------

function toggleReplyBox(commentId) {
    const wrap = document.getElementById(`replyForm-${commentId}`);
    if (!wrap) return;

    if (wrap.style.display === 'block') {
        wrap.style.display = 'none';
        wrap.innerHTML = '';
        return;
    }

    if (!currentAuthSession?.user) {
        openAuthModal('signin'); // reply দিতে হলেও লগইন লাগবে
        return;
    }

    wrap.style.display = 'block';
    wrap.innerHTML = `
        <div class="comment-input-row reply-input-row">
            <div class="comment-avatar" id="replyAvatar-${commentId}">…</div>
            <div class="comment-input-box">
                <div class="comment-composer-identity">
                    <span class="comment-composer-name" id="replyName-${commentId}">Loading…</span>
                </div>
                <textarea id="replyInput-${commentId}" class="comment-textarea" placeholder="Reply…" rows="1" oninput="autoGrowTextarea(this)"></textarea>
                <div class="comment-input-actions">
                    <span class="comment-emoji-btn" onclick="toggleEmojiPicker('replyInput-${commentId}', this)">🙂</span>
                    <span></span>
                    <button type="button" class="comment-cancel-btn" onclick="toggleReplyBox(${commentId})">Cancel</button>
                    <button type="button" class="comment-submit-btn" onclick="submitReply(${commentId})">REPLY</button>
                </div>
            </div>
        </div>`;
    const input = document.getElementById(`replyInput-${commentId}`);
    if (input) input.focus();

    getMyCommentIdentity().then(identity => {
        if (!identity) return;
        renderComposerIdentity(`replyAvatar-${commentId}`, `replyName-${commentId}`, identity);
    });
}

async function submitTopLevelComment() {
    if (!currentAuthSession?.user) { openAuthModal('signin'); return; }
    const input = document.getElementById('commentMainInput');
    const text = (input?.value || '').trim();
    if (!text) return;
    const identity = await getMyCommentIdentity();
    if (!identity) { openAuthModal('signin'); return; }
    postComment(text, null, identity.name, identity.avatarUrl);
}

async function submitReply(parentId) {
    if (!currentAuthSession?.user) { openAuthModal('signin'); return; }
    const input = document.getElementById(`replyInput-${parentId}`);
    const text = (input?.value || '').trim();
    if (!text) return;
    const identity = await getMyCommentIdentity();
    if (!identity) { openAuthModal('signin'); return; }
    postComment(text, parentId, identity.name, identity.avatarUrl);
}

async function postComment(content, parentId, name, avatarUrl) {
    if (!currentAuthSession?.user) { openAuthModal('signin'); return; }
    if (!name || commentsCurrentMovieId === null) return;

    const { error } = await supabaseClient.from('comments').insert([{
        movie_id: commentsCurrentMovieId,
        parent_id: parentId || null,
        guest_name: name.slice(0, 40),
        content: content.slice(0, 1000),
        is_admin: isCurrentUserAdmin(currentAuthSession),
        avatar_url: avatarUrl || null
    }]);

    if (error) {
        console.error('Comment post error:', error);
        showNoticeModal('❌ Could not post comment: ' + error.message);
        return;
    }

    if (parentId) {
        const wrap = document.getElementById(`replyForm-${parentId}`);
        if (wrap) { wrap.style.display = 'none'; wrap.innerHTML = ''; }
    } else {
        const input = document.getElementById('commentMainInput');
        if (input) { input.value = ''; input.style.height = 'auto'; }
    }
    loadComments(commentsCurrentMovieId);
}

// ---------------- Reactions (everyone: guests + admin) ----------------

function toggleReactionPicker(commentId) {
    document.querySelectorAll('.comment-reaction-picker').forEach(p => {
        if (p.id !== `reactionPicker-${commentId}`) p.style.display = 'none';
    });
    const picker = document.getElementById(`reactionPicker-${commentId}`);
    if (picker) picker.style.display = (picker.style.display === 'flex') ? 'none' : 'flex';
}

// Anyone (guest or admin) can react. One emoji per comment per browser —
// clicking the same emoji again removes it; clicking a different one swaps it.
// Reactions are stored as counts in a jsonb column (e.g. {"❤️": 3, "👍": 1}),
// matching the same open, no-login trust model as the rest of the comments
// system — there's no server-side check stopping someone from clearing
// localStorage and reacting again.
async function setCommentReaction(commentId, emoji) {
    const storageKey = `commentReaction_${commentId}`;
    const prevEmoji = localStorage.getItem(storageKey);
    const newEmoji = (prevEmoji === emoji) ? null : emoji;

    const { data: row, error: fetchError } = await supabaseClient
        .from('comments')
        .select('reactions')
        .eq('id', commentId)
        .single();

    if (fetchError) {
        console.error('Reaction fetch error:', fetchError);
        showNoticeModal('❌ Could not react: ' + fetchError.message);
        return;
    }

    const reactions = { ...(row.reactions || {}) };
    if (prevEmoji) reactions[prevEmoji] = Math.max(0, (reactions[prevEmoji] || 0) - 1);
    if (newEmoji) reactions[newEmoji] = (reactions[newEmoji] || 0) + 1;
    Object.keys(reactions).forEach(k => { if (!reactions[k]) delete reactions[k]; });

    const { error } = await supabaseClient.from('comments').update({ reactions }).eq('id', commentId);
    if (error) { console.error('Reaction error:', error); showNoticeModal('❌ Could not react: ' + error.message); return; }

    if (newEmoji) localStorage.setItem(storageKey, newEmoji); else localStorage.removeItem(storageKey);

    loadComments(commentsCurrentMovieId);
}

// ---------------- Admin: delete comments ----------------

async function deleteCommentInline(commentId) {
    if (!isCurrentUserAdmin(currentAuthSession)) return;
    const ok = await showConfirmModal('Delete this comment? This cannot be undone.', { confirmText: 'Delete' });
    if (!ok) return;

    const { error } = await supabaseClient.from('comments').delete().eq('id', commentId);
    if (error) { console.error('Delete comment error:', error); showNoticeModal('❌ Could not delete comment: ' + error.message); return; }

    loadComments(commentsCurrentMovieId);
    const commentsTab = document.getElementById('adminTabComments');
    if (commentsTab && commentsTab.style.display !== 'none') {
        const s = document.getElementById('adminCommentSearchInput');
        renderAdminCommentsList(s ? s.value.trim() : '');
    }
}

function findMovieTitleById(movieId) {
    const inLists = [].concat(allMovies || [], allDeletedMovies || []);
    const m = inLists.find(mv => mv.id === movieId);
    return m ? (m.title || 'Untitled') : `Movie #${movieId}`;
}

async function renderAdminCommentsList(filter) {
    const container = document.getElementById('adminCommentsList');
    if (!container) return;
    container.innerHTML = '<div class="admin-db-empty">Loading comments…</div>';

    const { data, error } = await supabaseClient
        .from('comments')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(300);

    if (error) {
        console.error('Admin comments load error:', error);
        container.innerHTML = '<div class="admin-db-empty">Could not load comments.</div>';
        return;
    }

    const q = (filter || '').toLowerCase().trim();
    let list = data || [];
    if (q) {
        list = list.filter(c =>
            (c.content || '').toLowerCase().includes(q) ||
            (c.guest_name || '').toLowerCase().includes(q) ||
            findMovieTitleById(c.movie_id).toLowerCase().includes(q)
        );
    }

    if (list.length === 0) {
        container.innerHTML = '<div class="admin-db-empty">No comments found.</div>';
        return;
    }

    // build a quick lookup so reply rows can show "Replying to <name>"
    const byId = {};
    (data || []).forEach(c => { byId[c.id] = c; });

    container.innerHTML = '';
    list.forEach(c => {
        const isReply = !!c.parent_id;
        const parent = isReply ? byId[c.parent_id] : null;

        const row = document.createElement('div');
        row.className = 'admin-db-card admin-comment-card';
        row.innerHTML = `
            <div class="admin-db-info">
                <div class="admin-db-title">
                    ${escapeHtml(c.guest_name || 'Guest')}${c.is_admin ? ' <span class="comment-admin-badge">👑 Admin</span>' : ''}
                    <span class="admin-comment-on">on ${escapeHtml(findMovieTitleById(c.movie_id))}</span>
                </div>
                ${parent ? `<div class="admin-comment-replying-to">↳ replying to ${escapeHtml(parent.guest_name || 'Guest')}</div>` : ''}
                <div class="admin-comment-text">${escapeHtml(c.content || '')}</div>
                <div class="admin-db-meta">${formatTimeAgo(c.created_at) || ''}</div>
                <div class="admin-comment-reply-box" id="adminReplyBox-${c.id}" style="display:none;">
                    <textarea id="adminReplyInput-${c.id}" class="comment-textarea" placeholder="Reply as Admin…" rows="1" oninput="autoGrowTextarea(this)"></textarea>
                    <div class="comment-form-actions">
                        <button type="button" class="comment-cancel-btn" onclick="toggleAdminReplyBox(${c.id})">Cancel</button>
                        <button type="button" class="comment-submit-btn">REPLY</button>
                    </div>
                </div>
            </div>
            <div class="admin-db-actions">
                ${!isReply ? '<button type="button" class="admin-db-reply-btn">Reply</button>' : ''}
                <button type="button" class="admin-db-delete-btn">Delete</button>
            </div>
        `;
        if (!isReply) {
            row.querySelector('.admin-db-reply-btn').addEventListener('click', () => toggleAdminReplyBox(c.id));
            row.querySelector('.comment-submit-btn').addEventListener('click', () => submitAdminReplyFromPanel(c.id, c.movie_id));
        }
        row.querySelector('.admin-db-delete-btn').addEventListener('click', () => deleteCommentFromAdminList(c.id));
        container.appendChild(row);
    });
}

function toggleAdminReplyBox(commentId) {
    document.querySelectorAll('.admin-comment-reply-box').forEach(b => {
        if (b.id !== `adminReplyBox-${commentId}`) b.style.display = 'none';
    });
    const box = document.getElementById(`adminReplyBox-${commentId}`);
    if (!box) return;
    box.style.display = (box.style.display === 'block') ? 'none' : 'block';
    if (box.style.display === 'block') {
        const input = document.getElementById(`adminReplyInput-${commentId}`);
        if (input) input.focus();
    }
}

async function submitAdminReplyFromPanel(parentId, movieId) {
    const input = document.getElementById(`adminReplyInput-${parentId}`);
    const text = (input && input.value || '').trim();
    if (!text) { if (input) input.focus(); return; }

    const { error } = await supabaseClient.from('comments').insert([{
        movie_id: movieId,
        parent_id: parentId,
        guest_name: 'Admin',
        content: text.slice(0, 1000),
        is_admin: true
    }]);

    if (error) {
        console.error('Admin reply error:', error);
        showNoticeModal('❌ Could not post reply: ' + error.message);
        return;
    }

    const s = document.getElementById('adminCommentSearchInput');
    renderAdminCommentsList(s ? s.value.trim() : '');
    if (commentsCurrentMovieId === movieId) loadComments(movieId);
}

async function deleteCommentFromAdminList(commentId) {
    const ok = await showConfirmModal('Delete this comment? This cannot be undone.', { confirmText: 'Delete' });
    if (!ok) return;

    const { error } = await supabaseClient.from('comments').delete().eq('id', commentId);
    if (error) { console.error('Delete comment error:', error); showNoticeModal('❌ Could not delete comment: ' + error.message); return; }

    const s = document.getElementById('adminCommentSearchInput');
    renderAdminCommentsList(s ? s.value.trim() : '');
    if (commentsCurrentMovieId !== null) loadComments(commentsCurrentMovieId);
}

// ---------------- Small helpers: textarea grow, emoji picker ----------------

function autoGrowTextarea(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 160) + 'px';
}

function toggleEmojiPicker(targetInputId, btnEl) {
    const existing = document.getElementById('quickEmojiPicker');
    if (existing) {
        const wasForSameInput = existing.dataset.for === targetInputId;
        existing.remove();
        if (wasForSameInput) return;
    }
    const picker = document.createElement('div');
    picker.id = 'quickEmojiPicker';
    picker.className = 'comment-emoji-picker';
    picker.dataset.for = targetInputId;
    picker.innerHTML = QUICK_EMOJIS.map(e => `<span onclick="insertEmoji('${targetInputId}','${e}')">${e}</span>`).join('');
    btnEl.parentElement.style.position = 'relative';
    btnEl.parentElement.appendChild(picker);
}

function insertEmoji(inputId, emoji) {
    const input = document.getElementById(inputId);
    if (input) {
        input.value += emoji;
        input.focus();
        autoGrowTextarea(input);
    }
    const picker = document.getElementById('quickEmojiPicker');
    if (picker) picker.remove(); 
}

// Close open emoji/reaction pickers when clicking elsewhere
document.addEventListener('click', (e) => {
    if (!e.target.closest('.comment-emoji-btn') && !e.target.closest('.comment-emoji-picker')) {
        const p = document.getElementById('quickEmojiPicker');
        if (p) p.remove();
    }
    if (!e.target.closest('.comment-react-btn') && !e.target.closest('.comment-reaction-picker')) {
        document.querySelectorAll('.comment-reaction-picker').forEach(p => p.style.display = 'none');
    }
});

// ==================== VISITOR COUNTRY BADGE (auto, above logo) ====================
// Logo-r pashe chhoto country badge, visitor-er IP theke desh detect kore.
// Fail hole ba API slow hole badge simply hidden/ager moto thake - eta kono
// blocking call na, tai page/logo load-e kono delay hoy na.
//
// VPN / proxy bodlale-o badge ager moto fixed thake na: page load-er por-o
// abar check kora hoy -
//   - tab-e fire ashle / window focus pele (VPN extension popup bondho korle-i)
//   - network bodlale (online / connection change)
//   - tab khola thakle protibar 15 second-e
// Notun country pele-i badge bodle jay. Check fail korle ager badge-ta thake.
(function () {
    var currentCode = null;
    var inFlight = false;
    var checkCount = 0;

    var providers = [
        { url: 'https://get.geojs.io/v1/ip/country.json', extract: function (d) { return d && d.country; } },
        { url: 'https://ipwho.is/', extract: function (d) { return d && d.country_code; } },
        { url: 'https://ipapi.co/json/', extract: function (d) { return d && d.country_code; } }
    ];

    function showBadge(countryCode) {
        // header-er logo + auth page-er logo
        var badges = document.querySelectorAll('.logo-country-badge');
        if (!badges.length || !countryCode) return;
        var code = String(countryCode).toUpperCase();
        badges.forEach(function (badge) {
            badge.textContent = code;
            badge.title = code;
            badge.classList.add('show');
        });
        currentCode = code;
        // Traffic tracking-er jonno: visitor-er country
        window.bmCountryCode = code;
        window.dispatchEvent(new Event('bm-country-ready'));
    }

    // order[] = kon provider-er por kon provider try hobe. Protibar shuru-r provider
    // ghure jay, jate ager keep-alive connection (purono IP-te) bar bar reuse na hoy.
    function tryFetchCountry(order, index, done) {
        if (index >= order.length) { done(null); return; }
        var provider = providers[order[index]];
        var bustParam = (provider.url.indexOf('?') === -1 ? '?' : '&') + '_t=' + Date.now();
        var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        var timer = controller ? setTimeout(function () { controller.abort(); }, 6000) : null;
        fetch(provider.url + bustParam, {
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
            signal: controller ? controller.signal : undefined
        })
            .then(function (res) { return res.ok ? res.json() : Promise.reject(); })
            .then(function (data) {
                if (timer) clearTimeout(timer);
                var code = provider.extract(data);
                if (!code) { tryFetchCountry(order, index + 1, done); return; }
                done(code);
            })
            .catch(function () {
                if (timer) clearTimeout(timer);
                tryFetchCountry(order, index + 1, done);
            });
    }

    function checkCountry() {
        if (inFlight) return;
        inFlight = true;
        var order = [];
        for (var i = 0; i < providers.length; i++) order.push((checkCount + i) % providers.length);
        checkCount++;
        tryFetchCountry(order, 0, function (code) {
            inFlight = false;
            if (code && String(code).toUpperCase() !== currentCode) showBadge(code);
        });
    }

    function init() {
        checkCountry();

        // VPN extension popup theke fire ashle / tab-e fire ashle
        window.addEventListener('focus', checkCountry);
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) checkCountry();
        });
        // network / VPN connect-disconnect
        window.addEventListener('online', checkCountry);
        if (navigator.connection && navigator.connection.addEventListener) {
            navigator.connection.addEventListener('change', checkCountry);
        }
        // tab khola thakle protibar 15 second-e (hidden tab-e kono request jay na)
        setInterval(function () {
            if (!document.hidden) checkCountry();
        }, 15000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();

// ==================== Search boxes: one style everywhere + clear (x) button ====================
// The header search and the "500K+" search already have their own clear button. Every other
// search box (admin tabs, user dashboard tabs, category search) is wrapped here in the same
// pill style (search icon on the left, green/orange focus ring) and gets a clear button that
// appears as soon as something is typed. Clearing fires a normal "input" event, so the list
// below re-renders exactly as if the text had been deleted by hand.
(function () {
    var SEARCH_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.2" y2="16.2"/></svg>';
    var CLEAR_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>';
    var SELECTOR = '.admin-manage-search input[type="text"], #adminCategorySearchInput';

    function enhance(input) {
        if (!input || input.dataset.searchEnhanced === '1' || !input.parentNode) return;
        input.dataset.searchEnhanced = '1';

        // the magnifier emoji in the placeholder is replaced by the real icon
        if (input.placeholder) input.placeholder = input.placeholder.replace(/^[\s\u{1F50D}\u{1F50E}]+/u, '');

        var wrap = document.createElement('div');
        wrap.className = 'site-search-box';
        var icon = document.createElement('span');
        icon.className = 'site-search-icon';
        icon.innerHTML = SEARCH_ICON;
        var clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'site-search-clear';
        clear.title = 'Clear';
        clear.setAttribute('aria-label', 'Clear search');
        clear.innerHTML = CLEAR_ICON;

        input.parentNode.insertBefore(wrap, input);
        wrap.appendChild(icon);
        wrap.appendChild(input);
        wrap.appendChild(clear);

        function sync() { wrap.classList.toggle('has-value', input.value.length > 0); }
        input.addEventListener('input', sync);
        input.addEventListener('change', sync);

        // keep the button right even when the page sets input.value from code
        var desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
        if (desc && desc.get && desc.set) {
            Object.defineProperty(input, 'value', {
                configurable: true,
                get: function () { return desc.get.call(this); },
                set: function (v) { desc.set.call(this, v); sync(); }
            });
        }

        clear.addEventListener('mousedown', function (e) { e.preventDefault(); }); // keep focus in the box
        clear.addEventListener('click', function () {
            input.value = '';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
        });
        sync();
    }

    function enhanceAll() { document.querySelectorAll(SELECTOR).forEach(enhance); }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', enhanceAll);
    else enhanceAll();
})();

// ==================== "Browse by genre" + "Browse by OTT" (TMDB) ====================
// Homepage-er 500K+ section-er nicheo. Genre/OTT chip select korle TMDB discover
// API theke oi genre/platform-er content ane. Ekadhik select korle "ya" (OR) logic.
const BROWSE_OTT_PROVIDERS = [
    { id: 283,  name: 'Crunchyroll' },
    { id: 8,    name: 'Netflix' },
    { id: 9,    name: 'Amazon Prime Video' },
    { id: 337,  name: 'Disney+' },
    { id: 350,  name: 'Apple TV+' },
    { id: 15,   name: 'Hulu' },
    { id: 1899, name: 'Max' },
    { id: 386,  name: 'Peacock' },
    { id: 531,  name: 'Paramount+' }
];
const BROWSE_WATCH_REGION = 'US'; // OTT provider ID-gulo region onujayi alada, tai ekhane region ekta-i rakha holo
const BROWSE_GENRE_COLLAPSED_COUNT = 10;
const BROWSE_TYPE_OPTIONS = [
    { key: 'all',   label: 'All' },
    { key: 'movie', label: 'Movies' },
    { key: 'tv',    label: 'Series' }
];
const BROWSE_ANIME_COLOR = '#fb923c';
const BROWSE_SORT_OPTIONS = [
    { key: 'popular', label: 'Most popular' },
    { key: 'top',     label: 'Top rated' }
];
// Sort chip-er source: IMDb list (imdb-lists.json) na TMDB discover
const BROWSE_SOURCE_OPTIONS = [
    { key: 'imdb', label: 'IMDb' },
    { key: 'tmdb', label: 'TMDB' }
];
// Genre jeta TMDB-te ei type-e nei, tar bodole keyword ID (TMDB keyword: horror = 10292)
const BROWSE_KEYWORD_FALLBACK = { 'Horror': 10292, 'Romance': 9799 };
const BROWSE_CHIP_COLORS = ['#ef4444', '#a78bfa', '#f59e0b', '#22c55e', '#f472b6', '#38bdf8', '#fb7185', '#60a5fa', '#2dd4bf', '#c084fc', '#facc15', '#34d399', '#f97316', '#818cf8'];

const browseState = {
    genres: [],          // [{ name, movieId, tvId }]
    genreSel: new Set(), // genre name-er set
    ottSel: new Set(),   // provider ID-er set
    typeSel: 'all',      // 'all' | 'movie' | 'tv'
    sortSel: null,       // null | 'popular' | 'top' (Sort by chip; null = kono sort select kora nai)
    sourceSel: 'imdb',   // 'imdb' | 'tmdb' (Sort by-er source; default IMDb)
    animeSel: false,     // Anime filter (Japanese-language Animation)
    page: 1,
    items: [],
    seen: new Set(),
    loading: false,
    hasMore: false,
    requestId: 0,
    genreExpanded: false,
    autoPages: 0         // khali page-e auto next-page load-er count
};

function initBrowseTmdbSection() {
    if (!document.getElementById('browseTmdbSection')) return;
    renderBrowseTypeChips();
    renderBrowseOttChips();
    renderBrowseSortChips();
    renderBrowseResults();
    loadBrowseGenres();
    setupBrowseInfiniteScroll();
}

// "Load more" button screen-e aste-i porer page auto load hoy (infinite scroll),
// jate content grid-er shesh row-e faka jaiga bhashi thake na.
function setupBrowseInfiniteScroll() {
    const btn = document.getElementById('browseLoadMore');
    if (!btn || !('IntersectionObserver' in window)) return;
    const observer = new IntersectionObserver(entries => {
        entries.forEach(entry => {
            if (entry.isIntersecting && btn.style.display !== 'none' && !browseState.loading) {
                loadBrowseResults(false);
            }
        });
    }, { rootMargin: '400px 0px' });
    observer.observe(btn);
}

async function loadBrowseGenres() {
    if (!TMDB_API_KEY) return;
    try {
        const [movieRes, tvRes] = await Promise.all([
            fetch(`${TMDB_BASE_URL}/genre/movie/list?api_key=${TMDB_API_KEY}`),
            fetch(`${TMDB_BASE_URL}/genre/tv/list?api_key=${TMDB_API_KEY}`)
        ]);
        if (!movieRes.ok || !tvRes.ok) throw new Error('genre list failed');
        const movieData = await movieRes.json();
        const tvData = await tvRes.json();
        const byName = new Map();
        (movieData.genres || []).forEach(g => byName.set(g.name, { name: g.name, movieId: g.id, tvId: null }));
        (tvData.genres || []).forEach(g => {
            const existing = byName.get(g.name);
            if (existing) existing.tvId = g.id;
            else byName.set(g.name, { name: g.name, movieId: null, tvId: g.id });
        });
        browseState.genres = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
        renderGenreChips();
    } catch (err) {
        console.error('Browse genre load error:', err);
        const row = document.getElementById('browseGenreChips');
        if (row) row.innerHTML = '<div class="browse-status">Could not load genres.</div>';
    }
}

function browseChipColor(index) {
    return BROWSE_CHIP_COLORS[index % BROWSE_CHIP_COLORS.length];
}

function renderGenreChips() {
    const row = document.getElementById('browseGenreChips');
    if (!row) return;
    const total = browseState.genres.length;
    const showAll = browseState.genreExpanded || total <= BROWSE_GENRE_COLLAPSED_COUNT;
    const visible = showAll ? browseState.genres : browseState.genres.slice(0, BROWSE_GENRE_COLLAPSED_COUNT);
    let html = `<button type="button" class="browse-chip${browseState.animeSel ? ' is-active' : ''}" style="--c:${BROWSE_ANIME_COLOR}" aria-pressed="${browseState.animeSel}" onclick="toggleBrowseAnime()">Anime</button>`;
    html += visible.map((g, i) => {
        const selected = browseState.genreSel.has(g.name);
        return `<button type="button" class="browse-chip" style="--c:${browseChipColor(i)}" aria-pressed="${selected}" data-genre="${escapeAttr(g.name)}" onclick="toggleBrowseGenre(this.dataset.genre)">${escapeHtml(g.name)}</button>`;
    }).join('');
    if (total > BROWSE_GENRE_COLLAPSED_COUNT) {
        const label = browseState.genreExpanded ? 'Show less ▴' : `+ ${total - BROWSE_GENRE_COLLAPSED_COUNT} more ▾`;
        html += `<button type="button" class="browse-chip browse-more-btn" onclick="toggleBrowseGenreExpand()">${label}</button>`;
    }
    row.innerHTML = html;
}

function renderBrowseTypeChips() {
    const row = document.getElementById('browseTypeChips');
    if (!row) return;
    row.innerHTML = BROWSE_TYPE_OPTIONS.map((t, i) => {
        const selected = browseState.typeSel === t.key;
        return `<button type="button" class="browse-chip" style="--c:${browseChipColor(i + 12)}" aria-pressed="${selected}" onclick="toggleBrowseType('${t.key}')">${escapeHtml(t.label)}</button>`;
    }).join('');
}

function toggleBrowseType(key) {
    browseState.typeSel = key;
    renderBrowseTypeChips();
    onBrowseFilterChanged();
}

function renderBrowseSortChips() {
    const row = document.getElementById('browseSortChips');
    if (row) {
        row.innerHTML = BROWSE_SORT_OPTIONS.map((o, i) => {
            const selected = browseState.sortSel === o.key;
            return `<button type="button" class="browse-chip" style="--c:${browseChipColor(i + 16)}" aria-pressed="${selected}" onclick="toggleBrowseSort('${o.key}')">${escapeHtml(o.label)}</button>`;
        }).join('');
    }
    renderBrowseSourceChips();
}

// Source chip (IMDb / TMDB) shudhu Sort by select thakle dekhay
function renderBrowseSourceChips() {
    const row = document.getElementById('browseSourceChips');
    if (!row) return;
    if (browseState.sortSel === null) {
        row.style.display = 'none';
        row.innerHTML = '';
        return;
    }
    row.style.display = '';
    row.innerHTML = BROWSE_SOURCE_OPTIONS.map((o, i) => {
        const selected = browseState.sourceSel === o.key;
        return `<button type="button" class="browse-chip" style="--c:${browseChipColor(i + 19)}" aria-pressed="${selected}" onclick="toggleBrowseSource('${o.key}')">${escapeHtml(o.label)}</button>`;
    }).join('');
}

function toggleBrowseSource(key) {
    browseState.sourceSel = key;
    renderBrowseSourceChips();
    onBrowseFilterChanged();
}

function toggleBrowseSort(key) {
    browseState.sortSel = browseState.sortSel === key ? null : key;
    renderBrowseSortChips();
    onBrowseFilterChanged();
}

function toggleBrowseAnime() {
    browseState.animeSel = !browseState.animeSel;
    renderGenreChips();
    onBrowseFilterChanged();
}

function browseHasFilter() {
    return browseState.genreSel.size > 0 || browseState.ottSel.size > 0
        || browseState.animeSel || browseState.typeSel !== 'all' || browseState.sortSel !== null;
}

function renderBrowseOttChips() {
    const row = document.getElementById('browseOttChips');
    if (!row) return;
    row.innerHTML = BROWSE_OTT_PROVIDERS.map((p, i) => {
        const selected = browseState.ottSel.has(p.id);
        return `<button type="button" class="browse-chip" style="--c:${browseChipColor(i + 5)}" aria-pressed="${selected}" onclick="toggleBrowseOtt(${p.id})">${escapeHtml(p.name)}</button>`;
    }).join('');
}

function toggleBrowseGenreExpand() {
    browseState.genreExpanded = !browseState.genreExpanded;
    renderGenreChips();
}

function toggleBrowseGenre(name) {
    if (browseState.genreSel.has(name)) browseState.genreSel.delete(name);
    else browseState.genreSel.add(name);
    renderGenreChips();
    onBrowseFilterChanged();
}

function toggleBrowseOtt(id) {
    if (browseState.ottSel.has(id)) browseState.ottSel.delete(id);
    else browseState.ottSel.add(id);
    renderBrowseOttChips();
    onBrowseFilterChanged();
}

function clearBrowseFilters() {
    browseState.genreSel.clear();
    browseState.ottSel.clear();
    browseState.animeSel = false;
    browseState.typeSel = 'all';
    browseState.sortSel = null;
    browseState.sourceSel = 'imdb';
    renderBrowseSortChips();
    renderBrowseTypeChips();
    renderGenreChips();
    renderBrowseOttChips();
    onBrowseFilterChanged();
}

function onBrowseFilterChanged() {
    const summary = document.getElementById('browseSelectedLabel');
    const clearBtn = document.getElementById('browseClearBtn');
    const parts = [];
    if (browseState.typeSel !== 'all') {
        parts.push(BROWSE_TYPE_OPTIONS.find(t => t.key === browseState.typeSel).label);
    }
    if (browseState.animeSel) parts.push('Anime');
    if (browseState.sortSel) {
        const src = BROWSE_SOURCE_OPTIONS.find(o => o.key === browseState.sourceSel).label;
        parts.push(BROWSE_SORT_OPTIONS.find(o => o.key === browseState.sortSel).label + ' (' + src + ')');
    }
    if (browseState.genreSel.size) parts.push([...browseState.genreSel].join(', '));
    if (browseState.ottSel.size) {
        parts.push(BROWSE_OTT_PROVIDERS.filter(p => browseState.ottSel.has(p.id)).map(p => p.name).join(', '));
    }
    if (summary) summary.textContent = parts.length ? 'Selected: ' + parts.join(' · ') : '';
    if (clearBtn) clearBtn.style.display = parts.length ? 'inline-flex' : 'none';
    loadBrowseResults(true);
}

// Ekta type (movie/tv)-er jonno discover URL banay. Genre select thakle oi type-er
// jonno genre ID na thakle type-ta skip kora hoy (na hole sob content chole ashe).
function buildBrowseQuery(type, page) {
    // Type chip (Movies/Series) select korle onno type-er URL skip hoy
    if (browseState.typeSel !== 'all' && browseState.typeSel !== type) return null;
    const params = new URLSearchParams({
        api_key: TMDB_API_KEY,
        page: String(page),
        include_adult: 'false',
        sort_by: 'popularity.desc'
    });
    if (browseState.genreSel.size) {
        // TMDB-te kichu genre shudhu movie-te (jemon Horror) ba shudhu series-te ache.
        // Jei type-e genre ID nei, tar jonno keyword diye filter kora hoy.
        const ids = [];
        const kws = [];
        [...browseState.genreSel].forEach(name => {
            const g = browseState.genres.find(x => x.name === name);
            const id = g ? (type === 'movie' ? g.movieId : g.tvId) : null;
            if (id) ids.push(id);
            else if (BROWSE_KEYWORD_FALLBACK[name]) kws.push(BROWSE_KEYWORD_FALLBACK[name]);
        });
        if (!ids.length && !kws.length) return null;
        if (ids.length) params.set('with_genres', ids.join('|'));
        else params.set('with_keywords', kws.join('|'));
    }
    // Anime = Japanese-language Animation (TMDB-te alada "anime" genre nei)
    // Sort: Top rated hole vote_average diye, kom vote-er content bad diye (na hole ajob rating-er content aashe)
    if (browseState.sortSel === 'top') {
        params.set('sort_by', 'vote_average.desc');
        params.set('vote_count.gte', '200');
    }
    if (browseState.animeSel) {
        params.set('with_original_language', 'ja');
        if (!browseState.genreSel.size) params.set('with_genres', '16');
    }
    if (browseState.ottSel.size) {
        params.set('with_watch_providers', [...browseState.ottSel].join('|'));
        params.set('watch_region', BROWSE_WATCH_REGION);
        params.set('with_watch_monetization_types', 'flatrate');
    }
    return `${TMDB_BASE_URL}/discover/${type}?${params.toString()}`;
}

// ===== IMDb list (Most Popular / Top Rated) =====
// build-imdb-lists.js diye banano imdb-lists.json theke list nei. File na thakle TMDB discover-e fallback.
const IMDB_LISTS_URL = '/imdb-lists.json';
const IMDB_PAGE_SIZE = 20;
let imdbListsCache = undefined; // undefined = ekhono load hoy ni, null = file nei, object = loaded

function getImdbLists() {
    if (imdbListsCache !== undefined) return Promise.resolve(imdbListsCache);
    return fetch(IMDB_LISTS_URL, { cache: 'no-cache' })
        .then(r => { if (!r.ok) throw new Error('imdb-lists.json ' + r.status); return r.json(); })
        .then(data => { imdbListsCache = data; return data; })
        .catch(() => { imdbListsCache = null; return null; });
}

// Sort by select thakle ar source IMDb hole IMDb list-i byabohar hobe.
// OTT / Anime filter IMDb list-e nei, tai oi khetre TMDB discover-e fallback hoy.
function browseImdbEligible() {
    return browseState.sortSel !== null
        && browseState.sourceSel === 'imdb'
        && browseState.ottSel.size === 0
        && !browseState.animeSel;
}

function browseUsesImdbList() {
    return browseImdbEligible() && !!imdbListsCache;
}

// TMDB genre name -> IMDb genre name (IMDb dataset-e naam alada)
const IMDB_GENRE_MAP = {
    'Science Fiction': ['Sci-Fi'],
    'Sci-Fi & Fantasy': ['Sci-Fi', 'Fantasy'],
    'Action & Adventure': ['Action', 'Adventure'],
    'War & Politics': ['War'],
    'Kids': ['Family'],
    'Reality': ['Reality-TV'],
    'Soap': ['Drama'],
    'Talk': ['Talk-Show']
};

function imdbGenresForSelection() {
    const want = new Set();
    browseState.genreSel.forEach(name => {
        (IMDB_GENRE_MAP[name] || [name]).forEach(g => want.add(g));
    });
    return want;
}

function imdbItemToBrowseItem(x) {
    const date = x.year ? String(x.year) + '-01-01' : '';
    return {
        id: x.tmdbId,
        media_type: x.type === 'tv' ? 'tv' : 'movie',
        title: x.title,
        name: x.title,
        release_date: x.type === 'movie' ? date : '',
        first_air_date: x.type === 'tv' ? date : '',
        poster_path: x.poster_path,
        backdrop_path: x.backdrop_path || null,
        vote_average: x.rating,
        popularity: x.votes
    };
}

function loadBrowseFromImdbList(reqId) {
    const key = browseState.sortSel === 'top' ? 'topRated' : 'mostPopular';
    const list = (imdbListsCache && imdbListsCache[key]) || [];
    const wantGenres = browseState.genreSel.size ? imdbGenresForSelection() : null;
    const filtered = list.filter(x => {
        if (browseState.typeSel === 'movie' && x.type !== 'movie') return false;
        if (browseState.typeSel === 'tv' && x.type !== 'tv') return false;
        if (wantGenres && !(x.genres || []).some(g => wantGenres.has(g))) return false;
        return true;
    });
    const start = (browseState.page - 1) * IMDB_PAGE_SIZE;
    const pageItems = filtered.slice(start, start + IMDB_PAGE_SIZE);
    if (reqId !== browseState.requestId) return;
    pageItems.map(imdbItemToBrowseItem).forEach(r => {
        const k = r.media_type + ':' + r.id;
        if (browseState.seen.has(k)) return;
        browseState.seen.add(k);
        browseState.items.push(r);
    });
    browseState.hasMore = start + IMDB_PAGE_SIZE < filtered.length;
    browseState.page++;
    browseState.loading = false;
    renderBrowseResults();
}

async function loadBrowseResults(reset) {
    const hasFilter = browseHasFilter();
    if (reset) {
        browseState.requestId++;
        browseState.page = 1;
        browseState.items = [];
        browseState.seen = new Set();
        browseState.hasMore = false;
        browseState.loading = false;
        browseState.autoPages = 0;
        renderBrowseResults();
    }
    if (!hasFilter) return;
    if (browseState.loading || !browseState.hasMore && !reset) return;
    // IMDb list ekhono load hoy ni: load kore abar load korbo
    if (browseImdbEligible() && imdbListsCache === undefined) {
        getImdbLists().then(() => loadBrowseResults(true));
        return;
    }
    // IMDb select kora but imdb-lists.json nei: TMDB content dekhano jabe na, clear message dekhabo
    if (browseImdbEligible() && imdbListsCache === null) {
        browseState.hasMore = false;
        renderBrowseResults();
        const status = document.getElementById('browseStatus');
        if (status) status.textContent = 'IMDb list is not available yet. Run scripts/build-imdb-lists.js to create imdb-lists.json.';
        return;
    }
    if (!TMDB_API_KEY) return;

    const reqId = browseState.requestId;
    if (browseUsesImdbList()) {
        browseState.loading = true;
        renderBrowseResults();
        loadBrowseFromImdbList(reqId);
        return;
    }
    const types = ['movie', 'tv'].map(t => ({ type: t, url: buildBrowseQuery(t, browseState.page) })).filter(x => x.url);
    if (!types.length) {
        browseState.hasMore = false;
        renderBrowseResults();
        return;
    }

    browseState.loading = true;
    renderBrowseResults();
    try {
        const responses = await Promise.all(types.map(x => fetch(x.url).then(r => {
            if (!r.ok) throw new Error('TMDB discover failed: ' + r.status);
            return r.json();
        })));
        if (reqId !== browseState.requestId) return;

        let merged = [];
        responses.forEach((data, i) => {
            (data.results || []).forEach(r => merged.push({ ...r, media_type: types[i].type }));
        });
        merged = merged.filter(r => r.poster_path);
        if (browseState.sortSel === 'top') merged.sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0));
        else merged.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
        merged.forEach(r => {
            const key = r.media_type + ':' + r.id;
            if (browseState.seen.has(key)) return;
            browseState.seen.add(key);
            browseState.items.push(r);
        });
        browseState.hasMore = responses.some(d => (d.page || 0) < (d.total_pages || 0));
        browseState.page++;
    } catch (err) {
        if (reqId !== browseState.requestId) return;
        console.error('Browse discover error:', err);
        browseState.hasMore = false;
        const status = document.getElementById('browseStatus');
        if (status) status.textContent = 'Could not load content, please try again.';
    } finally {
        if (reqId === browseState.requestId) {
            browseState.loading = false;
            renderBrowseResults();
            // Ei page-e poster-wala result na paoa gele (filter-er jonno) porer page-e auto
            // chole jai, jate "not found" ekhane bhul kore na dekhay. Ektu limit rakha hoyeche.
            if (!browseState.items.length && browseState.hasMore && browseHasFilter() && browseState.autoPages < 5) {
                browseState.autoPages++;
                loadBrowseResults(false);
            } else if (browseState.items.length) {
                browseState.autoPages = 0;
            }
        }
    }
}

function renderBrowseResults() {
    const grid = document.getElementById('browseResults');
    const status = document.getElementById('browseStatus');
    const more = document.getElementById('browseLoadMore');
    if (!grid) return;

    const hasFilter = browseHasFilter();
    grid.innerHTML = browseState.items.map(item => {
        const title = item.title || item.name || 'Untitled';
        const fullRelease = item.release_date || item.first_air_date || '';
        const year = fullRelease.slice(0, 4);
        const type = item.media_type === 'tv' ? 'tv' : 'movie';
        const poster = `https://image.tmdb.org/t/p/w342${item.poster_path}`;
        const backdrop = item.backdrop_path ? `https://image.tmdb.org/t/p/w780${item.backdrop_path}` : '';
        return `
            <div class="browse-card" role="button" tabindex="0" data-id="${item.id}" data-type="${type}" data-title="${escapeAttr(title)}" data-poster="${escapeAttr(poster)}" data-backdrop="${escapeAttr(backdrop)}" data-release="${escapeAttr(fullRelease)}" onclick="selectBrowseResult(this)">
                <img src="${poster}" alt="${escapeAttr(title)}" loading="lazy" onerror="handlePosterImgError(this)">
                <div class="browse-card-title">${escapeHtml(title)}</div>
                <div class="browse-card-meta">${type === 'tv' ? 'TV Series' : 'Movie'}${year ? ' • ' + year : ''}</div>
            </div>`;
    }).join('');

    if (status) {
        if (!hasFilter) status.textContent = '';
        else if ((browseState.loading || browseState.hasMore) && !browseState.items.length) status.textContent = 'Loading...';
        else if (!browseState.loading && !browseState.hasMore && !browseState.items.length) status.textContent = 'No content found for this selection.';
        else status.textContent = '';
    }
    if (more) more.style.display = (hasFilter && browseState.hasMore && !browseState.loading && browseState.items.length) ? 'block' : 'none';
}

// Card-e click korle 500K+ section-er shei watch player-i khule
function selectBrowseResult(el) {
    const holder = document.createElement('div');
    ['data-id', 'data-type', 'data-title', 'data-poster', 'data-backdrop', 'data-release'].forEach(attr => {
        holder.setAttribute(attr, el.getAttribute(attr) || '');
    });
    selectMassiveWatchResult(holder);
}

document.addEventListener('DOMContentLoaded', initBrowseTmdbSection);

// Admin panel-er link text-ke chhoto kore dekhay.
// - Bottmovies-er link (?movie=<id>) hole: movie -> https://bottmovies-zone.vercel.app/movie/<name>
//   series (tv) hole: https://bottmovies-zone.vercel.app/series/<name>
// - Onno link hole: https:// ar www. baad diye dekhay (jemon crunchyroll.com/series/hana-kimi)
// Asol href-e kono change hoy na, shudhu screen-e dekhanor text-i bodle jay.
function slugForLink(title) {
    return String(title || '')
        .toLowerCase()
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

function formatLinkForDisplay(url) {
    const raw = String(url || '').trim();
    if (!raw) return '';

    const siteMatch = raw.match(/^(?:https?:\/\/)?(?:www\.)?bottmovies-zone\.vercel\.app\/?\?movie=([^&#\s]+)/i);
    if (siteMatch) {
        const id = decodeURIComponent(siteMatch[1]);
        const movie = (Array.isArray(allMovies) ? allMovies : []).find(m => String(m.id) === id);
        if (movie) {
            const { kind, slug } = getMovieUrlPath(movie);
            return `https://bottmovies-zone.vercel.app/${kind}/${slug}`;
        }
        return `https://bottmovies-zone.vercel.app/movie/${id}`;
    }

    let text = raw.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
    text = text.replace(/\/?\?/, '/').replace(/=/g, '/');
    text = text.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
    return text;
}

// ==================== Offline mini game (net disconnect hole) ====================
// Internet na thakle site-er upor chhoto ekta game dekhay: popcorn bucket clapperboard 🎬 er
// upor diye lafiye jay. Level badhe, game over hole popcorn chhitiye porbe, tarpor score dekhabe.
// Puropuri browser-e cholo, kono network request lage na.
(function initOfflineGame() {
    const W = 600, H = 200, GROUND = 160;
    const BUCKET_W = 30, BUCKET_H = 36;
    const DEAD_WAIT = 55; // game over-er por kotokkhon animation dekhabe, tarpor restart kora jabe
    let overlay = null, canvas = null, ctx = null;
    let running = false, over = true, started = false;
    let score = 0, best = 0, level = 1, speed = 6;
    let y = GROUND, vy = 0, obstacles = [], particles = [];
    let spawnIn = 0, deadT = 0, levelFlash = 0, lastT = 0, rafId = 0;
    // Movie-themed obstacles: prottek spawn-e ekta random icon
    const OBSTACLE_ICONS = ['🎬', '🎥', '📽️', '🎞️', '🎟️', '📼', '📀', '🎦'];

    // Ekbar-e ekta group (1, 2, 3 ba 5 ta obstacle ek line-e) spawn kore; group-er span return kore
    function spawnGroup(x0, sizes) {
        const n = sizes[Math.floor(Math.random() * sizes.length)];
        const spacing = 34 + Math.random() * 4;
        for (let i = 0; i < n; i++) {
            obstacles.push({
                x: x0 + i * spacing,
                w: 26 + Math.random() * 14,
                h: 26 + Math.random() * 18,
                icon: OBSTACLE_ICONS[Math.floor(Math.random() * OBSTACLE_ICONS.length)]
            });
        }
        return (n - 1) * spacing + 40;
    }
    // Group size speed onujayi: beshi icon-er jonno beshi window (player-er reaction time) dorkar
    function groupSizes() {
        if (speed >= 9) return [1, 1, 2, 2, 3, 4, 5];
        if (speed >= 7.8) return [1, 1, 2, 2, 3, 4];
        return [1, 1, 2, 2, 3];
    }
    // Notun group spawn korar age: agerta-r sobcheye dan-er obstacle kotto dur-e gese (player land korar somoy)
    let pendingBurst = false;
    function gateOK() {
        let maxX = -Infinity;
        for (const o of obstacles) if (o.x > maxX) maxX = o.x;
        return maxX <= W + 20 - (speed * 32 + 40);
    }
    // Light mode check (draw-er rong theme onujayi)
    function isLight() { return document.documentElement.classList.contains('light-mode'); }

    try { best = Number(localStorage.getItem('bm_offline_game_best')) || 0; } catch (e) { best = 0; }

    function build() {
        overlay = document.createElement('div');
        overlay.id = 'offlineOverlay';
        overlay.className = 'offline-overlay';
        overlay.style.display = 'none';
        overlay.innerHTML = `
            <div class="offline-box" role="dialog" aria-modal="true" aria-labelledby="offlineTitle">
                <div class="offline-head">
                    <div>
                        <div class="offline-title" id="offlineTitle">📡 No internet connection</div>
                        <div class="offline-sub">Play until your connection returns - jump the popcorn over the clapperboards 🍿🎬</div>
                    </div>
                    <button type="button" class="offline-close" aria-label="Hide">✕</button>
                </div>
                <canvas class="offline-canvas" width="${W}" height="${H}"></canvas>
                <div class="offline-hud">
                    <span class="offline-score">Score: 0</span>
                    <span class="offline-level">Level: 1</span>
                    <span class="offline-best">Best: ${best}</span>
                </div>
                <div class="offline-hint">Space / ↑ / tap = jump</div>
            </div>`;
        document.body.appendChild(overlay);
        canvas = overlay.querySelector('.offline-canvas');
        ctx = canvas.getContext('2d');
        overlay.querySelector('.offline-close').addEventListener('click', hide);
        canvas.addEventListener('pointerdown', (e) => { e.preventDefault(); act(); });
        document.addEventListener('keydown', (e) => {
            if (!overlay || overlay.style.display === 'none') return;
            if (e.code === 'Space' || e.code === 'ArrowUp') { e.preventDefault(); act(); }
            if (e.key === 'Escape') hide();
        });
    }

    function reset() {
        score = 0; level = 1; speed = 6; y = GROUND; vy = 0;
        obstacles = []; particles = []; spawnIn = 60; over = false; deadT = 0; levelFlash = 0; pendingBurst = false;
    }

    function act() {
        if (over) {
            if (deadT < DEAD_WAIT) return; // popcorn animation sheshe na holei restart na
            reset(); started = true; return;
        }
        if (y >= GROUND - 0.5) vy = -11.5; // jump
    }

    function explodePopcorn() {
        const cx = 40 + BUCKET_W / 2, cy = GROUND + 6 - BUCKET_H + 6;
        for (let k = 0; k < 26; k++) {
            particles.push({
                x: cx + (Math.random() - 0.5) * 18,
                y: cy + (Math.random() - 0.5) * 8,
                vx: (Math.random() - 0.5) * 9,
                vy: -(3 + Math.random() * 7),
                r: 3 + Math.random() * 2.5,
                life: 70 + Math.random() * 40,
                rot: Math.random() * 6
            });
        }
    }

    function step(dt) {
        vy += 0.62 * dt;
        y += vy * dt;
        if (y > GROUND) { y = GROUND; vy = 0; }

        spawnIn -= dt;
        if (spawnIn <= 0) {
            if (gateOK()) {
                spawnGroup(W + 20, groupSizes());
                spawnIn = Math.max(32, 62 - level * 2) + Math.random() * 60;
            } else {
                spawnIn = 4; // ager obstacle ekhono kache, ektu pore abar check
            }
        }
        if (pendingBurst && gateOK()) {
            spawnGroup(W + 20, [2, 3]);
            pendingBurst = false;
        }
        obstacles.forEach(o => { o.x -= speed * dt; });
        obstacles = obstacles.filter(o => o.x + o.w > -10);

        // Popcorn bucket-er hitbox (ektu chhoto kore dhora)
        const bx = 40 + 4, bw = BUCKET_W - 8;
        const bTop = y + 6 - BUCKET_H + 6, bBot = y + 6;
        for (const o of obstacles) {
            const oTop = GROUND + 4 - o.h + 4;
            if (bx + bw > o.x + 4 && bx < o.x + o.w - 4 && bBot > oTop + 4 && bTop < GROUND + 4) {
                over = true;
                deadT = 0;
                explodePopcorn();
                if (Math.floor(score) > best) {
                    best = Math.floor(score);
                    try { localStorage.setItem('bm_offline_game_best', String(best)); } catch (e) { /* skip */ }
                }
                return;
            }
        }

        score += dt * 0.12;
        const newLevel = Math.floor(score / 50) + 1;
        if (newLevel > level) { level = newLevel; levelFlash = 90; pendingBurst = true; }
        speed = Math.min(14, 6 + (level - 1) * 0.9);
    }

    function stepParticles(dt) {
        particles.forEach(p => {
            p.vy += 0.35 * dt;
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.rot += 0.2 * dt;
            p.life -= dt;
            if (p.y > GROUND + 4) { p.y = GROUND + 4; p.vy *= -0.35; p.vx *= 0.7; }
        });
        particles = particles.filter(p => p.life > 0);
    }

    function drawBucket(x, bottom) {
        const top = bottom - BUCKET_H;
        const wTop = BUCKET_W, wBot = BUCKET_W - 8;
        const stripes = 5;
        const yTop = top + 12;
        for (let k = 0; k < stripes; k++) {
            const t0 = k / stripes, t1 = (k + 1) / stripes;
            ctx.fillStyle = k % 2 === 0 ? '#e11d48' : '#f8fafc';
            ctx.beginPath();
            ctx.moveTo(x + t0 * wTop, yTop);
            ctx.lineTo(x + t1 * wTop, yTop);
            ctx.lineTo(x + 4 + t1 * wBot, bottom);
            ctx.lineTo(x + 4 + t0 * wBot, bottom);
            ctx.closePath();
            ctx.fill();
        }
        // Bucket-er upper rim
        ctx.fillStyle = '#fde68a';
        ctx.fillRect(x - 1, top + 10, wTop + 2, 3);
        // Popcorn kernels upore
        ctx.fillStyle = '#fff7d6';
        ctx.strokeStyle = '#f5d68a';
        ctx.lineWidth = 1;
        [[6, 7, 4], [13, 4, 4.5], [20, 7, 4], [10, 0, 4], [17, 1, 4]].forEach(([dx, dy, r]) => {
            ctx.beginPath();
            ctx.arc(x + dx, top + 9 - dy * 0.6, r, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
        });
    }

    function draw() {
        ctx.clearRect(0, 0, W, H);
        const L = isLight();
        ctx.fillStyle = L ? '#f1f5f9' : '#111827';
        ctx.fillRect(0, 0, W, H);
        ctx.strokeStyle = L ? '#94a3b8' : '#334155';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(0, GROUND + 4);
        ctx.lineTo(W, GROUND + 4);
        ctx.stroke();

        // Popcorn bucket (player) - game over hole ar draw hobe na (popcorn chhitiye geche)
        if (!over) drawBucket(40, y + 6);
        else drawBucket(40, GROUND + 6);

        // Clapperboard obstacles
        ctx.textBaseline = 'bottom';
        obstacles.forEach(o => {
            ctx.font = Math.round(o.h + 6) + 'px serif';
            ctx.fillText(o.icon || '🎬', o.x, GROUND + 4);
        });

        // Popcorn kernel animation
        particles.forEach(p => {
            ctx.globalAlpha = Math.max(0, Math.min(1, p.life / 40));
            ctx.fillStyle = '#fff7d6';
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#f5d68a';
            ctx.beginPath();
            ctx.arc(p.x + 1, p.y - 1, p.r * 0.45, 0, Math.PI * 2);
            ctx.fill();
        });
        ctx.globalAlpha = 1;

        ctx.textBaseline = 'alphabetic';
        if (levelFlash > 0 && !over) {
            ctx.globalAlpha = Math.min(1, levelFlash / 30);
            ctx.fillStyle = L ? '#b45309' : '#facc15';
            ctx.font = 'bold 26px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText('Level ' + level + '!', W / 2, 46);
            ctx.textAlign = 'left';
            ctx.globalAlpha = 1;
        }

        if (over && deadT >= 20) {
            const a = Math.min(1, (deadT - 20) / 25);
            ctx.globalAlpha = a;
            ctx.fillStyle = L ? 'rgba(255,255,255,.6)' : 'rgba(0,0,0,.45)';
            ctx.fillRect(0, 0, W, H);
            ctx.textAlign = 'center';
            ctx.fillStyle = L ? '#0f172a' : '#f8fafc';
            ctx.font = 'bold 22px sans-serif';
            ctx.fillText('Game Over', W / 2, 62);
            ctx.font = 'bold 30px sans-serif';
            ctx.fillStyle = L ? '#b45309' : '#facc15';
            ctx.fillText('Score: ' + Math.floor(score), W / 2, 104);
            ctx.font = '14px sans-serif';
            ctx.fillStyle = L ? '#334155' : '#e2e8f0';
            ctx.fillText('Level ' + level + '  ·  Best ' + best, W / 2, 128);
            if (deadT >= DEAD_WAIT) {
                ctx.fillStyle = L ? '#475569' : '#cbd5e1';
                ctx.fillText('Press Space / tap to play again', W / 2, 160);
            }
            ctx.textAlign = 'left';
            ctx.globalAlpha = 1;
        } else if (!started && over) {
            ctx.textAlign = 'center';
            ctx.fillStyle = L ? '#0f172a' : '#f8fafc';
            ctx.font = 'bold 20px sans-serif';
            ctx.fillText('Press Space / tap to start', W / 2, H / 2 + 26);
            ctx.textAlign = 'left';
        }

        const scoreEl = overlay.querySelector('.offline-score');
        const levelEl = overlay.querySelector('.offline-level');
        const bestEl = overlay.querySelector('.offline-best');
        if (scoreEl) scoreEl.textContent = 'Score: ' + Math.floor(score);
        if (levelEl) levelEl.textContent = 'Level: ' + level;
        if (bestEl) bestEl.textContent = 'Best: ' + Math.max(best, Math.floor(score));
    }

    function loop(t) {
        if (!running) return;
        const dt = Math.min(3, (t - (lastT || t)) / 16.67);
        lastT = t;
        if (!over) step(dt);
        else { deadT += dt; }
        if (levelFlash > 0) levelFlash -= dt;
        stepParticles(dt);
        draw();
        rafId = requestAnimationFrame(loop);
    }

    function show() {
        if (!overlay) build();
        overlay.style.display = 'flex';
        if (!running) {
            running = true;
            started = false;
            reset();
            over = true; // prothome "Shuru korte" dekhabe
            deadT = DEAD_WAIT;
            lastT = 0;
            rafId = requestAnimationFrame(loop);
        }
    }

    function hide() {
        if (overlay) overlay.style.display = 'none';
        running = false;
        cancelAnimationFrame(rafId);
    }

    window.addEventListener('offline', show);
    window.addEventListener('online', hide);
    const startIfOffline = () => { if (navigator.onLine === false) show(); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startIfOffline);
    else startIfOffline();
})();
