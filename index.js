require("dotenv").config();
const { Telegraf, Markup, session } = require("telegraf");
const { google } = require("googleapis");
const fs = require("fs");
const axios = require("axios");
const path = require("path");
const gTranslate = require("@iamtraction/google-translate");
const AdmZip = require("adm-zip");

const bot = new Telegraf(process.env.BOT_TOKEN);
const MY_TELEGRAM_ID = parseInt(process.env.MY_TELEGRAM_ID);
const TMDB_KEY = process.env.TMDB_API_KEY;
const TMDB_BASE = "https://api.themoviedb.org/3";

// OMDb (IMDb / Rotten Tomatoes / Metacritic ratings) - optional
const OMDB_API_KEY = process.env.OMDB_API_KEY;

// Trakt (community ratings) - optional
const TRAKT_CLIENT_ID = process.env.TRAKT_CLIENT_ID;

// SubDL (Persian subtitles)
const SUBDL_API_KEY = process.env.SUBDL_API_KEY;
const SUBDL_API_BASE = "https://api.subdl.com/api/v1";
const SUBDL_DOWNLOAD_BASE = "https://dl.subdl.com";

// Google Drive setup
const credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS);
const token = JSON.parse(process.env.GOOGLE_TOKEN);
const auth = new google.auth.OAuth2(
  credentials.installed.client_id,
  credentials.installed.client_secret,
  credentials.installed.redirect_uris[0]
);
auth.setCredentials(token);
const drive = google.drive({ version: "v3", auth });

// Access control middleware
bot.use((ctx, next) => ctx.from.id === MY_TELEGRAM_ID ? next() : ctx.reply("❌ دسترسی غیرمجاز"));
bot.use(session({ defaultSession: () => ({}) }));

// Utility functions
const escapeHTML = (text) => text ? text.toString()
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#x27;") : "";

const truncateText = (text, maxLength = 700) => 
  !text || text.length <= maxLength ? text : text.slice(0, maxLength) + "...";

// ---------- Translation (multiple free services with fallback) ----------

const TRANSLATE_TIMEOUT = 8000;
const LLM_TIMEOUT = 15000;

// Microsoft Edge Translator (no API key) - token is cached
let edgeToken = null;
let edgeTokenTime = 0;
async function getEdgeToken() {
  // token is valid ~10 minutes, refresh every 8
  if (edgeToken && Date.now() - edgeTokenTime < 8 * 60 * 1000) return edgeToken;
  const res = await axios.get("https://edge.microsoft.com/translate/auth", {
    timeout: TRANSLATE_TIMEOUT,
    headers: { "User-Agent": "Mozilla/5.0" },
    responseType: "text"
  });
  edgeToken = String(res.data).trim();
  edgeTokenTime = Date.now();
  return edgeToken;
}

const LINGVA_INSTANCES = [
  "https://lingva.ml",
  "https://lingva.lunar.icu",
  "https://translate.plausibility.cloud"
];

function buildTranslationMethods(targetLang) {
  const methods = [];

  // 0) LLM-based translators with free API keys (OpenAI-compatible chat API).
  //    Each one is skipped automatically if its key is not set.
  const llmProviders = [
    {
      name: "groq",
      key: process.env.GROQ_API_KEY,
      url: "https://api.groq.com/openai/v1/chat/completions",
      model: process.env.GROQ_MODEL || "openai/gpt-oss-120b"
    },
    {
      name: "cerebras",
      key: process.env.CEREBRAS_API_KEY,
      url: "https://api.cerebras.ai/v1/chat/completions",
      model: process.env.CEREBRAS_MODEL || "gpt-oss-120b"
    },
    {
      name: "mistral",
      key: process.env.MISTRAL_API_KEY,
      url: "https://api.mistral.ai/v1/chat/completions",
      model: process.env.MISTRAL_MODEL || "mistral-small-latest"
    }
  ];

  llmProviders.filter(p => p.key).forEach((p) => {
    methods.push({
      name: `${p.name}(${p.model})`,
      run: async (text) => {
        const res = await axios.post(
          p.url,
          {
            model: p.model,
            temperature: 0.2,
            messages: [
              {
                role: "system",
                content: "You are a professional English-to-Persian (Farsi) translator for movie and TV synopses. Translate the user's text into fluent, natural Persian. Output ONLY the Persian translation, with no explanations, notes, or quotation marks."
              },
              { role: "user", content: text }
            ]
          },
          {
            headers: {
              Authorization: `Bearer ${p.key}`,
              "Content-Type": "application/json"
            },
            timeout: LLM_TIMEOUT
          }
        );
        return res.data?.choices?.[0]?.message?.content?.trim();
      }
    });
  });

  // 1) Google gtx (unofficial, no key)
  methods.push({
    name: "google-gtx",
    run: (text) => axios.get("https://translate.googleapis.com/translate_a/single", {
      params: { client: "gtx", sl: "en", tl: targetLang, dt: "t", q: text },
      timeout: TRANSLATE_TIMEOUT,
      headers: { "User-Agent": "Mozilla/5.0" }
    }).then(res => (res.data?.[0] || []).map(part => part[0]).join(""))
  });

  // 2) Microsoft Edge Translator (no key)
  methods.push({
    name: "edge-translator",
    run: async (text) => {
      const jwt = await getEdgeToken();
      const res = await axios.post(
        "https://api-edge.cognitive.microsofttranslator.com/translate",
        [{ Text: text }],
        {
          params: { from: "en", to: targetLang, "api-version": "3.0", includeSentenceLength: true },
          headers: {
            Authorization: `Bearer ${jwt}`,
            "Content-Type": "application/json",
            "User-Agent": "Mozilla/5.0"
          },
          timeout: TRANSLATE_TIMEOUT
        }
      );
      return res.data?.[0]?.translations?.[0]?.text;
    }
  });

  // 3) Lingva Translate (public instances, no key)
  LINGVA_INSTANCES.forEach((base) => {
    methods.push({
      name: `lingva(${base.replace("https://", "")})`,
      run: (text) => axios.get(`${base}/api/v1/en/${targetLang}/${encodeURIComponent(text)}`, {
        timeout: TRANSLATE_TIMEOUT
      }).then(res => res.data?.translation)
    });
  });

  // 4) Official Google Cloud Translation (only if key is set)
  if (process.env.GOOGLE_TRANSLATE_API_KEY) {
    methods.push({
      name: "google-official",
      run: (text) => axios.post(
        "https://translation.googleapis.com/language/translate/v2",
        { q: text, target: targetLang, source: "en" },
        { params: { key: process.env.GOOGLE_TRANSLATE_API_KEY }, timeout: TRANSLATE_TIMEOUT }
      ).then(res => res.data.data.translations[0].translatedText)
    });
  }

  // 5) MyMemory
  methods.push({
    name: "mymemory",
    run: (text) => axios.get("https://api.mymemory.translated.net/get", {
      params: { q: text.slice(0, 500), langpair: `en|${targetLang}`, de: process.env.MY_EMAIL || "user@example.com" },
      timeout: TRANSLATE_TIMEOUT
    }).then(res => res.data.responseStatus === 200 ? res.data.responseData.translatedText : null)
  });

  // 6) @iamtraction/google-translate library
  methods.push({
    name: "google-lib",
    run: (text) => gTranslate(text, { to: targetLang }).then(res => res.text)
  });

  return methods;
}

async function translateText(text, targetLang = "fa") {
  if (!text?.length) return text;
  if (text.length > 5000) text = text.substring(0, 5000) + "...";

  const methods = buildTranslationMethods(targetLang);

  for (const method of methods) {
    try {
      const result = await method.run(text);
      if (result && result.trim() && result !== text) {
        console.log(`Translation OK via ${method.name}`);
        return result;
      }
    } catch (err) {
      console.error(`Translation failed (${method.name}), trying next...`, err.response?.status || err.message);
    }
  }
  return text;
}

// ---------- TMDB API calls ----------
const tmdbRequest = async (endpoint, params = {}) => {
  try {
    const res = await axios.get(`${TMDB_BASE}${endpoint}`, {
      params: { api_key: TMDB_KEY, language: "en-US", ...params }
    });
    return res.data;
  } catch (error) {
    console.error(`TMDB API error for ${endpoint}:`, error.message);
    return null;
  }
};

const searchMovie = (query) => tmdbRequest('/search/movie', { query });
const searchTVSeries = (query) => tmdbRequest('/search/tv', { query });
const getMovieDetails = (id) => tmdbRequest(`/movie/${id}`, { append_to_response: "videos,similar,reviews,external_ids,credits" });
const getTVSeriesDetails = (id) => tmdbRequest(`/tv/${id}`, { append_to_response: "videos,similar,reviews,credits,external_ids" });
const getPersonDetails = (id) => tmdbRequest(`/person/${id}`, { append_to_response: "combined_credits" });

// Trending / popular / cinema
const getTrendingMovies = (timeWindow = 'week') => tmdbRequest(`/trending/movie/${timeWindow}`);
const getTrendingTV = (timeWindow = 'week') => tmdbRequest(`/trending/tv/${timeWindow}`);
const getPopularMovies = () => tmdbRequest('/movie/popular');
const getPopularTV = () => tmdbRequest('/tv/popular');
const getTopRatedMovies = () => tmdbRequest('/movie/top_rated');
const getTopRatedTV = () => tmdbRequest('/tv/top_rated');
const getNowPlayingMovies = () => tmdbRequest('/movie/now_playing');
const getUpcomingMovies = () => tmdbRequest('/movie/upcoming');

// Same-genre recommendations: at least ONE of the genres ("|" = OR), highest rated first
const discoverByGenres = (type, genreIds, page = 1) => tmdbRequest(`/discover/${type}`, {
  with_genres: genreIds.join("|"),
  sort_by: "vote_average.desc",
  "vote_count.gte": 500,
  include_adult: false,
  page
});

// ---------- OMDb ratings (IMDb / Rotten Tomatoes / Metacritic) ----------
async function getOmdbRatings(imdbId) {
  if (!OMDB_API_KEY || !imdbId) return null;
  try {
    const res = await axios.get("https://www.omdbapi.com/", {
      params: { apikey: OMDB_API_KEY, i: imdbId },
      timeout: 8000
    });
    const d = res.data;
    if (!d || d.Response === "False") return null;

    const rt = d.Ratings?.find(r => r.Source === "Rotten Tomatoes")?.Value || null;
    const imdb = d.imdbRating && d.imdbRating !== "N/A" ? d.imdbRating : null;
    const meta = d.Metascore && d.Metascore !== "N/A" ? d.Metascore : null;
    const imdbVotes = d.imdbVotes && d.imdbVotes !== "N/A"
      ? parseInt(d.imdbVotes.replace(/,/g, ""), 10) || null
      : null;

    const awards = d.Awards && d.Awards !== "N/A" ? d.Awards : null;
    const rated = d.Rated && !["N/A", "Not Rated", "Unrated"].includes(d.Rated) ? d.Rated : null;

    if (!imdb && !rt && !meta && !awards && !rated) return null;
    return { imdb, rt, meta, imdbVotes, awards, rated };
  } catch (err) {
    console.error("OMDb error:", err.response?.status || err.message);
    return null;
  }
}

// ---------- Trakt ratings (community) ----------
// Trakt accepts an IMDb id directly in the ratings endpoint.
async function getTraktRating(imdbId, isMovie) {
  if (!TRAKT_CLIENT_ID || !imdbId) return null;
  try {
    const res = await axios.get(
      `https://api.trakt.tv/${isMovie ? "movies" : "shows"}/${imdbId}/ratings`,
      {
        headers: {
          "Content-Type": "application/json",
          "trakt-api-version": "2",
          "trakt-api-key": TRAKT_CLIENT_ID
        },
        timeout: 8000
      }
    );
    const { rating, votes } = res.data || {};
    if (!rating || !votes) return null;
    return { rating: Number(rating).toFixed(1), votes };
  } catch (err) {
    console.error("Trakt error:", err.response?.status || err.message);
    return null;
  }
}

// ---------- Bot verdict (average of all available ratings, scale 0-100) ----------
function computeVerdict(omdb, trakt) {
  const scores = [];

  if (omdb?.imdb) scores.push(parseFloat(omdb.imdb) * 10);
  if (omdb?.meta) scores.push(parseFloat(omdb.meta));
  if (omdb?.rt) scores.push(parseFloat(omdb.rt)); // "87%" -> 87
  if (trakt?.rating) scores.push(parseFloat(trakt.rating) * 10);

  const valid = scores.filter(n => Number.isFinite(n));
  if (!valid.length) return null;

  const avg = valid.reduce((a, b) => a + b, 0) / valid.length;

  let label;
  if (avg >= 75) label = "🔥 حتماً ببین";
  else if (avg >= 65) label = "👍 ارزش دیدن داره";
  else if (avg >= 55) label = "😐 متوسط، اگه ژانرش رو دوست داری";
  else label = "👎 پیشنهاد نمی‌شه";

  const lowConfidence = valid.length < 2 || (omdb?.imdbVotes && omdb.imdbVotes < 1000);

  return { avg: Math.round(avg), label, lowConfidence };
}

// ---------- Audience reviews (TMDB user reviews) ----------
async function buildReviewsMessage(details) {
  const reviews = (details.reviews?.results || [])
    .filter(r => r.content?.trim())
    .sort((a, b) => (b.author_details?.rating || 0) - (a.author_details?.rating || 0))
    .slice(0, 3);

  if (!reviews.length) return null;

  const items = await Promise.all(reviews.map(async (r) => {
    const clean = r.content.replace(/\s+/g, " ").replace(/[*_#>`]/g, "").trim();
    const short = truncateText(clean, 200);
    let fa = short;
    try {
      fa = await translateText(short);
    } catch (err) {
      console.error("Review translation error:", err.message);
    }
    const rate = r.author_details?.rating ? ` (⭐ ${r.author_details.rating}/10)` : "";
    return `«${escapeHTML(fa)}»\n— ${escapeHTML(r.author || "ناشناس")}${rate}`;
  }));

  return `💬 <b>نظر مخاطبان:</b>\n\n${items.map((t, i) => `${i + 1}. ${t}`).join("\n\n")}`;
}

// Trailer search functions (simplified)
const searchTrailers = async (details) => {
  const title = details.title || details.name;
  const year = (details.release_date || details.first_air_date)?.slice(0, 4);
  const searchQuery = `${title} ${year} trailer`;

  const trailers = { youtube: null, vimeo: null, dailymotion: null, aparat: null };

  // TMDB YouTube trailer
  const youtubeTrailer = details.videos?.results?.find(v => v.site === "YouTube" && (v.type === "Trailer" || v.type === "Teaser"));
  if (youtubeTrailer) trailers.youtube = `https://www.youtube.com/watch?v=${youtubeTrailer.key}`;

  // Additional searches (simplified)
  if (!trailers.youtube && process.env.YOUTUBE_API_KEY) {
    try {
      const res = await axios.get('https://www.googleapis.com/youtube/v3/search', {
        params: { part: 'snippet', q: searchQuery, type: 'video', maxResults: 1, key: process.env.YOUTUBE_API_KEY }
      });
      if (res.data.items?.[0]) trailers.youtube = `https://www.youtube.com/watch?v=${res.data.items[0].id.videoId}`;
    } catch (err) { console.error('YouTube search error:', err.message); }
  }

  return trailers;
};

// Persian subtitle search (SubDL)
async function searchPersianSubtitles(imdbId) {
  if (!SUBDL_API_KEY || !imdbId) return [];

  try {
    const res = await axios.get(`${SUBDL_API_BASE}/subtitles`, {
      params: { api_key: SUBDL_API_KEY, imdb_id: imdbId, languages: "FA", type: "movie" }
    });

    const results = res.data?.subtitles || [];
    return results.slice(0, 8).map(item => ({
      url: item.url,
      release: item.release_name || item.name || "زیرنویس فارسی"
    })).filter(s => s.url);
  } catch (err) {
    console.error("SubDL search error:", err.response?.status, err.response?.data || err.message);
    return [];
  }
}

// Download the subtitle zip from SubDL and extract the .srt file inside it
async function downloadSubtitleFile(relativeUrl) {
  try {
    const zipRes = await axios.get(`${SUBDL_DOWNLOAD_BASE}${relativeUrl}`, {
      responseType: "arraybuffer"
    });

    const zip = new AdmZip(Buffer.from(zipRes.data));
    const entry = zip.getEntries().find(e => e.entryName.toLowerCase().endsWith(".srt"))
      || zip.getEntries()[0];

    if (!entry) return null;
    return { buffer: entry.getData(), filename: entry.entryName };
  } catch (err) {
    console.error("SubDL download/extract error:", err.response?.status || err.message);
    return null;
  }
}

// ---------- Display functions ----------

// Country names in Persian (production countries; for TV falls back to origin_country)
function getCountriesFa(details) {
  let codes = (details.production_countries || []).map(c => c.iso_3166_1).filter(Boolean);
  if (!codes.length) codes = details.origin_country || [];
  if (!codes.length) return "";

  let names;
  try {
    const dn = new Intl.DisplayNames(["fa"], { type: "region" });
    names = codes.slice(0, 4).map(c => dn.of(c) || c);
  } catch (err) {
    names = codes.slice(0, 4);
  }
  return names.join("، ");
}

// Next episode line for TV series (empty if none is scheduled)
function getNextEpisodeLine(details) {
  const ep = details.next_episode_to_air;
  if (!ep?.air_date) return "";
  const code = `S${String(ep.season_number).padStart(2, "0")}E${String(ep.episode_number).padStart(2, "0")}`;
  let when = ep.air_date;
  try {
    when = new Date(ep.air_date).toLocaleDateString("fa-IR", { day: "numeric", month: "long", timeZone: "UTC" });
  } catch (err) { /* keep ISO date */ }
  return `\n📅 قسمت بعدی: ${code} — ${escapeHTML(when)}`;
}

// Build the cast/crew buttons (director or creator + top 5 actors)
function buildPeopleButtons(details, isMovie) {
  const people = [];
  const seen = new Set();
  const add = (p, icon) => {
    if (!p?.id || !p?.name || seen.has(p.id)) return;
    seen.add(p.id);
    people.push({ id: p.id, name: p.name, icon });
  };

  if (isMovie) {
    (details.credits?.crew || []).filter(c => c.job === "Director").slice(0, 2).forEach(d => add(d, "🎬"));
  } else {
    (details.created_by || []).slice(0, 2).forEach(c => add(c, "✍️"));
  }
  (details.credits?.cast || []).slice(0, 5).forEach(a => add(a, "🎭"));

  const rows = [];
  for (let i = 0; i < people.length; i += 2) {
    const row = [Markup.button.callback(`${people[i].icon} ${truncateText(people[i].name, 25)}`, `person_${people[i].id}`)];
    if (people[i + 1]) {
      row.push(Markup.button.callback(`${people[i + 1].icon} ${truncateText(people[i + 1].name, 25)}`, `person_${people[i + 1].id}`));
    }
    rows.push(row);
  }
  return rows;
}

async function showContentDetails(ctx, details, isMovie = true) {
  const title = details.title || details.name;
  const year = (details.release_date || details.first_air_date)?.slice(0, 4) || "نامشخص";
  const rating = details.vote_average?.toFixed(1) || "ناموجود";
  const genres = details.genres?.map(g => g.name).join(" | ") || "نامشخص";
  
  const type = isMovie ? "🎬" : "📺";
  const runtime = isMovie ? 
    `⏱ زمان: ${details.runtime || "ناموجود"} دقیقه` :
    `📅 وضعیت: ${details.status || "نامشخص"}\n📡 شبکه: ${details.networks?.[0]?.name || "نامشخص"}\n🎬 فصل‌ها: ${details.number_of_seasons || "نامشخص"}`;

  // External ratings (IMDb / Rotten Tomatoes / Metacritic / Trakt)
  const imdbId = details.external_ids?.imdb_id;
  const [omdb, trakt] = await Promise.all([
    getOmdbRatings(imdbId),
    getTraktRating(imdbId, isMovie)
  ]);

  const ratingParts = [];
  if (omdb?.imdb) ratingParts.push(`⭐ IMDb: ${omdb.imdb}`);
  if (omdb?.rt) ratingParts.push(`🍅 RT: ${omdb.rt}`);
  if (omdb?.meta) ratingParts.push(`Ⓜ️ Metacritic: ${omdb.meta}`);
  if (trakt?.rating) ratingParts.push(`🎞 Trakt: ${trakt.rating}`);
  const externalRatings = ratingParts.length ? `\n${ratingParts.join("  |  ")}` : "";

  // Bot verdict
  const verdict = computeVerdict(omdb, trakt);
  let verdictText = "";
  if (verdict) {
    verdictText = `\n🤖 <b>ارزیابی ربات:</b> ${verdict.label} (${verdict.avg}/100)`;
    if (verdict.lowConfidence) verdictText += "\n⚠️ اعتبار این ارزیابی کمه (امتیاز یا رأی کافی نیست)";
  }

  // Extra info lines: country, age rating, awards, next episode
  const countries = getCountriesFa(details);
  const countryLine = countries ? `\n🌍 کشور: ${escapeHTML(countries)}` : "";
  const ratedLine = omdb?.rated ? `\n🔞 رده‌بندی سنی: ${escapeHTML(omdb.rated)}` : "";
  const awardsLine = omdb?.awards ? `\n🏆 جوایز: ${escapeHTML(truncateText(omdb.awards, 120))}` : "";
  const nextEpLine = !isMovie ? getNextEpisodeLine(details) : "";

  let caption = `${type} <b>${escapeHTML(title)}</b> (${year})
⭐ امتیاز TMDB: ${rating}/10${externalRatings}${verdictText}
${runtime}
🏷 ژانر: ${escapeHTML(genres)}${countryLine}${ratedLine}${nextEpLine}${awardsLine}`;

  // Telegram photo captions are limited to 1024 characters: drop optional lines if too long
  if (caption.length > 1024) {
    caption = caption.replace(awardsLine, "");
  }
  if (caption.length > 1024) {
    caption = caption.replace(verdictText, "");
  }

  // "Same genre" button under the poster (up to the first 3 genres)
  const genreIds = (details.genres || []).slice(0, 3).map(g => g.id).filter(Boolean);
  const captionOptions = { caption, parse_mode: "HTML" };
  if (genreIds.length) {
    captionOptions.reply_markup = Markup.inlineKeyboard([[
      Markup.button.callback("🎯 هم‌ژانرها", `gen_${isMovie ? "m" : "t"}_${genreIds.join("-")}_${details.id}_1`)
    ]]).reply_markup;
  }

  // Send poster with caption
  if (details.poster_path) {
    await ctx.replyWithPhoto(`https://image.tmdb.org/t/p/w500${details.poster_path}`, 
      captionOptions);
  } else {
    await ctx.reply(caption, captionOptions);
  }

  // Cast & crew buttons
  const peopleRows = buildPeopleButtons(details, isMovie);
  if (peopleRows.length > 0) {
    const label = isMovie ? "کارگردان و بازیگران" : "سازنده و بازیگران";
    await ctx.reply(`👥 <b>${label}:</b>\nروی هر اسم بزن تا بقیه آثارش را ببینی 👇`, {
      parse_mode: "HTML",
      reply_markup: Markup.inlineKeyboard(peopleRows).reply_markup
    });
  }

  // Overview with translation
  if (details.overview?.trim()) {
    await ctx.reply(`📜 <b>خلاصه اصلی:</b>\n\n${escapeHTML(details.overview)}`, { parse_mode: "HTML" });
    
    try {
      const translated = await translateText(details.overview);
      if (translated && translated !== details.overview) {
        await ctx.reply(`📜 <b>خلاصه ترجمه شده:</b>\n\n${escapeHTML(translated)}`, { parse_mode: "HTML" });
      } else {
        await ctx.reply("⚠️ ترجمه در حال حاضر در دسترس نیست.");
      }
    } catch (err) {
      console.error("Translation error:", err);
      await ctx.reply("⚠️ ترجمه در حال حاضر در دسترس نیست.");
    }
  }

  // Audience reviews (TMDB user reviews, translated)
  try {
    const reviewsMessage = await buildReviewsMessage(details);
    if (reviewsMessage) await ctx.reply(reviewsMessage, { parse_mode: "HTML" });
  } catch (err) {
    console.error("Reviews error:", err.message);
  }

  // Similar content
  const similar = details.similar?.results?.slice(0, 5) || [];
  if (similar.length > 0) {
    const list = similar.map((item, i) => 
      `${i + 1}. ${escapeHTML(item.title || item.name)} (${(item.release_date || item.first_air_date)?.slice(0,4) || "نامشخص"})`
    ).join("\n");
    await ctx.reply(`${type} <b>محتوای مشابه:</b>\n\n${list}`, { parse_mode: "HTML" });
  }

  // Trailers
  const trailers = await searchTrailers(details);
  const availableTrailers = Object.entries(trailers).filter(([, url]) => url);

  if (availableTrailers.length > 0) {
    ctx.session.allTrailers = trailers;
    const platformEmojis = { youtube: "📺 یوتیوب", vimeo: "🎬 ویمیو", dailymotion: "📹 دیلی موشن", aparat: "🇮🇷 آپارات" };
    
    let message = "🎥 <b>تریلرهای موجود:</b>\n\n";
    const buttons = availableTrailers.map(([platform, url]) => {
      message += `${platformEmojis[platform]}: ${url}\n\n`;
      return [
        Markup.button.callback(`${platformEmojis[platform]} - انتخاب کیفیت`, `select_${platform}`),
        Markup.button.url('مشاهده مستقیم', url)
      ];
    });

    await ctx.reply(message, {
      parse_mode: "HTML",
      reply_markup: Markup.inlineKeyboard([...buttons, [Markup.button.callback("📥 راهنمای دانلود", "download_help")]]).reply_markup
    });
  } else {
    await ctx.reply("🚫 متاسفانه تریلری پیدا نشد.");
  }

  // Persian subtitles (movies only)
  if (isMovie) {
    if (imdbId && SUBDL_API_KEY) {
      const subtitles = await searchPersianSubtitles(imdbId);
      if (subtitles.length > 0) {
        ctx.session.persianSubtitles = subtitles;
        const subButtons = subtitles.map((sub, i) => [
          Markup.button.callback(`📝 ${truncateText(sub.release, 40)}`, `sub_${i}`)
        ]);
        await ctx.reply("📝 <b>زیرنویس فارسی موجود:</b>\nیکی را برای دانلود انتخاب کن 👇", {
          parse_mode: "HTML",
          reply_markup: Markup.inlineKeyboard(subButtons).reply_markup
        });
      } else {
        await ctx.reply("🚫 زیرنویس فارسی برای این فیلم پیدا نشد.");
      }
    }
  }
}

// ---------- Same-genre recommendations ----------
const GENRES_FA = {
  28: "اکشن", 12: "ماجرایی", 16: "انیمیشن", 35: "کمدی", 80: "جنایی", 99: "مستند",
  18: "درام", 10751: "خانوادگی", 14: "فانتزی", 36: "تاریخی", 27: "ترسناک", 10402: "موسیقی",
  9648: "رازآلود", 10749: "عاشقانه", 878: "علمی‌تخیلی", 10770: "فیلم تلویزیونی",
  53: "هیجانی", 10752: "جنگی", 37: "وسترن",
  10759: "اکشن و ماجرایی", 10762: "کودکان", 10763: "اخبار", 10764: "واقعیت",
  10765: "علمی‌تخیلی و فانتزی", 10766: "سریال روزانه", 10767: "گفتگو", 10768: "جنگ و سیاست"
};

// Each of our pages shows 10 items; a TMDB page has 20, so two of our pages share one TMDB page.
async function showGenreRecommendations(ctx, shortType, genreIds, excludeId, page = 1) {
  const type = shortType === "m" ? "movie" : "tv";
  const typeText = type === "movie" ? "فیلم" : "سریال";

  if (!genreIds.length) return ctx.reply("❌ ژانری برای جستجو پیدا نشد.");

  const data = await discoverByGenres(type, genreIds, Math.ceil(page / 2));
  if (!data?.results?.length) return ctx.reply("❌ خطا در دریافت پیشنهادها.");

  const offset = ((page - 1) % 2) * 10;
  const items = data.results
    .slice(offset, offset + 10)
    .filter(item => String(item.id) !== String(excludeId));
  if (!items.length) return ctx.reply("🚫 مورد دیگری پیدا نشد.");

  const genreNames = genreIds.map(id => GENRES_FA[id]).filter(Boolean).join(" | ");
  let message = `🎯 <b>${typeText}های هم‌ژانر</b>${genreNames ? ` (${escapeHTML(genreNames)})` : ""}\n📄 صفحه ${page}\n\n`;
  const buttons = [];

  items.forEach((item, i) => {
    const title = item.title || item.name;
    const yr = (item.release_date || item.first_air_date || "").slice(0, 4) || "نامشخص";
    const rate = item.vote_average ? item.vote_average.toFixed(1) : "N/A";

    message += `${i + 1}. <b>${escapeHTML(title)}</b> (${yr}) ⭐${rate}\n`;

    if (i % 2 === 0) {
      const row = [Markup.button.callback(`${i + 1}`, `${type}_${item.id}`)];
      if (items[i + 1]) row.push(Markup.button.callback(`${i + 2}`, `${type}_${items[i + 1].id}`));
      buttons.push(row);
    }
  });

  const hasMore = page < 10 && page * 10 < (data.total_results || 0);
  if (hasMore) {
    buttons.push([Markup.button.callback("➡️ بیشتر", `gen_${shortType}_${genreIds.join("-")}_${excludeId}_${page + 1}`)]);
  }
  buttons.push([Markup.button.callback("🔙 برگشت به منو اصلی", "main_menu")]);

  await ctx.reply(message, {
    parse_mode: "HTML",
    reply_markup: Markup.inlineKeyboard(buttons).reply_markup
  });
}

// ---------- Person (actor / director) page ----------
const DEPARTMENTS_FA = {
  Acting: "بازیگری",
  Directing: "کارگردانی",
  Writing: "نویسندگی",
  Production: "تهیه‌کنندگی",
  Sound: "صدا / موسیقی",
  Camera: "فیلمبرداری",
  Editing: "تدوین",
  Art: "طراحی هنری"
};

function pickPersonCredits(person) {
  const cast = person.combined_credits?.cast || [];
  const crew = person.combined_credits?.crew || [];
  const isDirector = person.known_for_department === "Directing";

  // Skip talk shows / news and "Self" appearances
  const isReal = (c) =>
    (c.media_type === "movie" || c.media_type === "tv") &&
    !(c.genre_ids || []).some(g => g === 10767 || g === 10763) &&
    !/\b(self|himself|herself)\b/i.test(c.character || "");

  const directed = crew.filter(c => c.job === "Director");
  const primary = isDirector ? directed : cast;
  const secondary = isDirector ? cast : directed;

  let pool = primary.filter(isReal);
  if (!pool.length) pool = secondary.filter(isReal);

  const seen = new Set();
  return pool
    .filter(c => {
      const key = `${c.media_type}_${c.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
    .slice(0, 10);
}

async function showPersonDetails(ctx, personId) {
  const person = await getPersonDetails(personId);
  if (!person) return ctx.reply("❌ خطا در دریافت اطلاعات این شخص.");

  const dept = DEPARTMENTS_FA[person.known_for_department] || person.known_for_department || "نامشخص";
  let caption = `👤 <b>${escapeHTML(person.name)}</b>\n🎯 حرفه: ${escapeHTML(dept)}`;
  if (person.birthday) caption += `\n🎂 تولد: ${escapeHTML(person.birthday)}`;
  if (person.deathday) caption += `\n🕊 درگذشت: ${escapeHTML(person.deathday)}`;
  if (person.place_of_birth) caption += `\n📍 ${escapeHTML(person.place_of_birth)}`;

  if (person.profile_path) {
    await ctx.replyWithPhoto(`https://image.tmdb.org/t/p/w500${person.profile_path}`, { caption, parse_mode: "HTML" });
  } else {
    await ctx.reply(caption, { parse_mode: "HTML" });
  }

  const credits = pickPersonCredits(person);
  if (!credits.length) return ctx.reply("🚫 اثری برای این شخص پیدا نشد.");

  let message = `🎞 <b>آثار مشهور ${escapeHTML(person.name)}:</b>\n\n`;
  const buttons = [];

  credits.forEach((item, i) => {
    const isMovie = item.media_type === "movie";
    const title = item.title || item.name;
    const yr = (item.release_date || item.first_air_date || "").slice(0, 4) || "نامشخص";
    const rate = item.vote_average ? item.vote_average.toFixed(1) : "N/A";
    const role = item.character ? ` — نقش: ${escapeHTML(truncateText(item.character, 30))}` : "";

    message += `${i + 1}. ${isMovie ? "🎬" : "📺"} <b>${escapeHTML(title)}</b> (${yr}) ⭐${rate}${role}\n`;

    if (i % 2 === 0) {
      const row = [Markup.button.callback(`${i + 1}`, `${item.media_type}_${item.id}`)];
      const next = credits[i + 1];
      if (next) row.push(Markup.button.callback(`${i + 2}`, `${next.media_type}_${next.id}`));
      buttons.push(row);
    }
  });

  buttons.push([Markup.button.callback("🔙 برگشت به منو اصلی", "main_menu")]);

  await ctx.reply(message, {
    parse_mode: "HTML",
    reply_markup: Markup.inlineKeyboard(buttons).reply_markup
  });
}

// Show trending content (timeWindow: 'week' | 'day')
async function showTrendingContent(ctx, type, timeWindow) {
  const timeText = timeWindow === 'week' ? 'هفتگی' : 'روزانه';
  const typeText = type === 'movie' ? 'فیلم' : 'سریال';
  const emoji = type === 'movie' ? '🎬' : '📺';
  
  await ctx.reply(`${emoji} در حال بارگذاری ترندهای ${timeText} ${typeText}ها...`);

  const data = type === 'movie' ? await getTrendingMovies(timeWindow) : await getTrendingTV(timeWindow);
  
  if (!data?.results?.length) {
    return ctx.reply("❌ خطا در دریافت اطلاعات ترند.");
  }

  const trending = data.results.slice(0, 10);
  let message = `${emoji} <b>ترندهای ${timeText} ${typeText}ها:</b>\n\n`;
  const buttons = [];

  trending.forEach((item, i) => {
    const title = item.title || item.name;
    const year = (item.release_date || item.first_air_date)?.slice(0, 4) || "نامشخص";
    const rating = item.vote_average?.toFixed(1) || "N/A";
    
    message += `${i + 1}. <b>${escapeHTML(title)}</b> (${year}) ⭐${rating}\n`;
    
    if (i % 2 === 0) {
      if (i + 1 < trending.length) {
        buttons.push([
          Markup.button.callback(`${i + 1}`, `${type}_${item.id}`),
          Markup.button.callback(`${i + 2}`, `${type}_${trending[i + 1].id}`)
        ]);
      } else {
        buttons.push([Markup.button.callback(`${i + 1}`, `${type}_${item.id}`)]);
      }
    }
  });

  buttons.push([Markup.button.callback("🔙 برگشت به منو اصلی", "main_menu")]);

  await ctx.reply(message, {
    parse_mode: "HTML",
    reply_markup: Markup.inlineKeyboard(buttons).reply_markup
  });
}

// Main menu
async function showMainMenu(ctx) {
  const menuMessage = `🎭 <b>منوی اصلی ربات فیلم و سریال</b>\n\n🔍 برای جستجو نام فیلم/سریال را بنویس
یا از دکمه‌های زیر استفاده کن:`;

  const menuButtons = [
    [Markup.button.callback("🔥 ترند هفتگی فیلم‌ها", "trending_movie_week")],
    [Markup.button.callback("📺 ترند هفتگی سریال‌ها", "trending_tv_week")],
    [Markup.button.callback("📊 ترند روزانه فیلم‌ها", "trending_movie_day")],
    [Markup.button.callback("📈 ترند روزانه سریال‌ها", "trending_tv_day")],
    [Markup.button.callback("⭐ محبوب‌ترین فیلم‌ها", "popular_movies")],
    [Markup.button.callback("🏆 برترین فیلم‌ها", "top_movies")],
    [Markup.button.callback("📺 محبوب‌ترین سریال‌ها", "popular_tv")],
    [Markup.button.callback("🥇 برترین سریال‌ها", "top_tv")],
    [Markup.button.callback("🎟 در حال اکران", "now_playing")],
    [Markup.button.callback("🗓 به‌زودی در سینماها", "upcoming")],
    [Markup.button.callback("❓ راهنما", "help")]
  ];

  await ctx.reply(menuMessage, {
    parse_mode: "HTML",
    reply_markup: Markup.inlineKeyboard(menuButtons).reply_markup
  });
}

// Selection list (opts: { title, showDate, back })
const showSelectionList = async (ctx, items, type, opts = {}) => {
  const emoji = type === 'movie' ? '🎬' : '📺';
  const typeText = type === 'movie' ? 'فیلم' : 'سریال';
  const list = items.slice(0, 10);
  
  let message = `${emoji} <b>${opts.title || `چندین ${typeText} پیدا شد:`}</b>\n\n`;
  const buttons = [];

  list.forEach((item, i) => {
    const title = item.title || item.name;
    const dateStr = item.release_date || item.first_air_date || "";
    const when = opts.showDate ? (dateStr || "نامشخص") : (dateStr.slice(0, 4) || "نامشخص");
    const rating = item.vote_average?.toFixed(1) || "N/A";
    
    message += `${i + 1}. <b>${escapeHTML(title)}</b> (${when}) ⭐${rating}\n`;
    
    if (i % 2 === 0) {
      if (i + 1 < list.length) {
        buttons.push([
          Markup.button.callback(`${i + 1}`, `${type}_${item.id}`),
          Markup.button.callback(`${i + 2}`, `${type}_${list[i + 1].id}`)
        ]);
      } else {
        buttons.push([Markup.button.callback(`${i + 1}`, `${type}_${item.id}`)]);
      }
    }
  });

  if (opts.back) buttons.push([Markup.button.callback("🔙 برگشت به منو اصلی", "main_menu")]);

  await ctx.reply(message, {
    parse_mode: "HTML",
    reply_markup: Markup.inlineKeyboard(buttons).reply_markup
  });
};

// File upload functions
const downloadWithProgress = (ctx, url, dest, msgId) => new Promise((resolve, reject) => {
  axios({ url, method: "GET", responseType: "stream", timeout: 300000 })
    .then(res => {
      const total = res.headers["content-length"];
      let downloaded = 0, lastPercent = 0;
      const writer = fs.createWriteStream(dest);
      
      res.data.on("data", chunk => {
        downloaded += chunk.length;
        if (total) {
          const percent = Math.floor((downloaded / total) * 100);
          if (percent !== lastPercent && percent % 10 === 0) {
            lastPercent = percent;
            ctx.telegram.editMessageText(ctx.chat.id, msgId, null, `⬇️ دانلود: ${percent}%`).catch(() => {});
          }
        }
      });
      
      res.data.pipe(writer);
      writer.on("finish", resolve);
      writer.on("error", reject);
    }).catch(reject);
});

// Message handlers
bot.command(['start', 'menu'], showMainMenu);

bot.command('help', async (ctx) => {
  const helpMessage = `🤖 <b>راهنمای ربات</b>\n\n🔍 <b>جستجو:</b>\n• نام فیلم/سریال بنویس\n• /movie نام (فقط فیلم)\n• /tv نام (فقط سریال)\n\n🔥 <b>ترندها:</b>\n• /menu برای منوی اصلی\n• ترندهای هفتگی و روزانه\n• محبوب‌ترین و برترین محتوا\n\n🎟 <b>سینما:</b>\n• در حال اکران و به‌زودی\n\n👥 <b>بازیگران:</b>\n• روی اسم بازیگر یا کارگردان بزن تا آثارش را ببینی\n\n🎯 <b>هم‌ژانر:</b>\n• دکمه «هم‌ژانرها» زیر پوستر هر فیلم یا سریال\n\n🤖 <b>ارزیابی ربات:</b>\n• میانگین امتیازهای IMDb، Metacritic، RT و Trakt\n\n🎥 <b>تریلر:</b>\n• انتخاب پلتفرم و کیفیت\n• دانلود با @downloaditbot\n\n☁️ <b>آپلود:</b>\n• هر فایلی بفرست\n• خودکار به گوگل درایو`;
  
  await ctx.reply(helpMessage, { parse_mode: "HTML" });
});

bot.on("message", async (ctx) => {
  try {
    if (ctx.message.text) {
      const input = ctx.message.text.trim();
      if (!input) return ctx.reply("لطفا نام فیلم یا سریال بنویس یا /menu بزن");

      if (input.startsWith('/movie ')) {
        const query = input.replace('/movie ', '').trim();
        const movies = await searchMovie(query);
        if (!movies?.results?.length) return ctx.reply("❌ فیلمی پیدا نشد.");
        
        if (movies.results.length === 1) {
          const details = await getMovieDetails(movies.results[0].id);
          if (details) await showContentDetails(ctx, details, true);
        } else {
          await showSelectionList(ctx, movies.results, 'movie');
        }
        return;
      }

      if (input.startsWith('/tv ')) {
        const query = input.replace('/tv ', '').trim();
        const series = await searchTVSeries(query);
        if (!series?.results?.length) return ctx.reply("❌ سریالی پیدا نشد.");
        
        if (series.results.length === 1) {
          const details = await getTVSeriesDetails(series.results[0].id);
          if (details) await showContentDetails(ctx, details, false);
        } else {
          await showSelectionList(ctx, series.results, 'tv');
        }
        return;
      }

      // General search
      await ctx.reply("🔍 در حال جستجو...");
      const [movies, series] = await Promise.all([searchMovie(input), searchTVSeries(input)]);
      
      const totalResults = (movies?.results?.length || 0) + (series?.results?.length || 0);
      if (totalResults === 0) return ctx.reply("❌ چیزی پیدا نشد. /menu بزن یا دوباره جستجو کن.");

      if (totalResults === 1) {
        const item = movies?.results?.[0] || series?.results?.[0];
        const isMovie = !!movies?.results?.[0];
        const details = isMovie ? await getMovieDetails(item.id) : await getTVSeriesDetails(item.id);
        if (details) await showContentDetails(ctx, details, isMovie);
        return;
      }

      // Multiple results
      let message = "🎭 <b>نتایج جستجو:</b>\n\n";
      const buttons = [];
      let index = 1;

      if (movies?.results?.length) {
        message += "🎬 <b>فیلم‌ها:</b>\n";
        movies.results.slice(0, 5).forEach(movie => {
          const year = movie.release_date?.slice(0, 4) || "نامشخص";
          const rating = movie.vote_average?.toFixed(1) || "N/A";
          message += `${index}. ${escapeHTML(movie.title)} (${year}) ⭐${rating}\n`;
          buttons.push([Markup.button.callback(`${index}`, `movie_${movie.id}`)]);
          index++;
        });
        message += "\n";
      }

      if (series?.results?.length) {
        message += "📺 <b>سریال‌ها:</b>\n";
        series.results.slice(0, 5).forEach(show => {
          const year = show.first_air_date?.slice(0, 4) || "نامشخص";
          const rating = show.vote_average?.toFixed(1) || "N/A";
          message += `${index}. ${escapeHTML(show.name)} (${year}) ⭐${rating}\n`;
          buttons.push([Markup.button.callback(`${index}`, `tv_${show.id}`)]);
          index++;
        });
      }

      await ctx.reply(message, {
        parse_mode: "HTML",
        reply_markup: Markup.inlineKeyboard(buttons).reply_markup
      });
    } else {
      // File upload
      let fileId, fileName;
      if (ctx.message.document) {
        fileId = ctx.message.document.file_id;
        fileName = ctx.message.document.file_name || `document_${Date.now()}`;
      } else if (ctx.message.photo) {
        const photo = ctx.message.photo.at(-1);
        fileId = photo.file_id;
        fileName = `photo_${Date.now()}.jpg`;
      } else if (ctx.message.video) {
        fileId = ctx.message.video.file_id;
        fileName = ctx.message.video.file_name || `video_${Date.now()}.mp4`;
      } else return;

      const progressMsg = await ctx.reply("⬇️ در حال دانلود...");
      
      try {
        const fileLink = await ctx.telegram.getFileLink(fileId);
        const sanitizedName = fileName.replace(/[<>:"/\\|?*]/g, '_');
        const tempPath = path.join(__dirname, sanitizedName);
        
        await downloadWithProgress(ctx, fileLink.href, tempPath, progressMsg.message_id);
        
        await ctx.telegram.editMessageText(ctx.chat.id, progressMsg.message_id, null, "☁️ آپلود به گوگل درایو...");
        
        const uploadRes = await drive.files.create({
          requestBody: { name: sanitizedName },
          media: { body: fs.createReadStream(tempPath) }
        });
        
        await drive.permissions.create({
          fileId: uploadRes.data.id,
          requestBody: { role: "reader", type: "anyone" }
        });
        
        const fileUrl = `https://drive.google.com/file/d/${uploadRes.data.id}/view`;
        await ctx.telegram.editMessageText(ctx.chat.id, progressMsg.message_id, null, `✅ آپلود کامل!\n🔗 ${fileUrl}`);
        
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch (err) {
        console.error("File upload error:", err);
        await ctx.telegram.editMessageText(ctx.chat.id, progressMsg.message_id, null, "❌ خطا در آپلود");
      }
    }
  } catch (err) {
    console.error("Message error:", err);
    ctx.reply("❌ خطای غیرمنتظره").catch(() => {});
  }
});

// Callback handlers
bot.on("callback_query", async (ctx) => {
  const data = ctx.callbackQuery.data;
  
  try {
    // Content selection
    if (data.startsWith("movie_")) {
      const id = data.replace("movie_", "");
      await ctx.answerCbQuery("در حال بارگذاری...");
      const details = await getMovieDetails(id);
      if (details) await showContentDetails(ctx, details, true);
    } else if (data.startsWith("tv_")) {
      const id = data.replace("tv_", "");
      await ctx.answerCbQuery("در حال بارگذاری...");
      const details = await getTVSeriesDetails(id);
      if (details) await showContentDetails(ctx, details, false);
    }

    // Person (actor / director)
    else if (data.startsWith("person_")) {
      const id = data.replace("person_", "");
      await ctx.answerCbQuery("در حال بارگذاری...");
      await showPersonDetails(ctx, id);
    }
    
    // Same-genre recommendations: gen_<m|t>_<genreIds joined by ->_<excludeId>_<page>
    else if (data.startsWith("gen_")) {
      const [, shortType, genreStr, excludeId, pageStr] = data.split("_");
      const genreIds = (genreStr || "").split("-").map(Number).filter(Boolean);
      const page = Math.max(1, parseInt(pageStr) || 1);
      await ctx.answerCbQuery("در حال جستجو...");
      await showGenreRecommendations(ctx, shortType, genreIds, excludeId, page);
    }

    // Trending content
    else if (data === "trending_movie_week") {
      await ctx.answerCbQuery();
      await showTrendingContent(ctx, 'movie', 'week');
    } else if (data === "trending_movie_day") {
      await ctx.answerCbQuery();
      await showTrendingContent(ctx, 'movie', 'day');
    } else if (data === "trending_tv_week") {
      await ctx.answerCbQuery();
      await showTrendingContent(ctx, 'tv', 'week');
    } else if (data === "trending_tv_day") {
      await ctx.answerCbQuery();
      await showTrendingContent(ctx, 'tv', 'day');
    }
    
    // Popular/Top content
    else if (data === "popular_movies") {
      await ctx.answerCbQuery();
      const list = await getPopularMovies();
      if (list?.results) await showSelectionList(ctx, list.results, 'movie', { title: "محبوب‌ترین فیلم‌ها:", back: true });
    } else if (data === "popular_tv") {
      await ctx.answerCbQuery();
      const list = await getPopularTV();
      if (list?.results) await showSelectionList(ctx, list.results, 'tv', { title: "محبوب‌ترین سریال‌ها:", back: true });
    } else if (data === "top_movies") {
      await ctx.answerCbQuery();
      const list = await getTopRatedMovies();
      if (list?.results) await showSelectionList(ctx, list.results, 'movie', { title: "برترین فیلم‌ها:", back: true });
    } else if (data === "top_tv") {
      await ctx.answerCbQuery();
      const list = await getTopRatedTV();
      if (list?.results) await showSelectionList(ctx, list.results, 'tv', { title: "برترین سریال‌ها:", back: true });
    }

    // Cinema
    else if (data === "now_playing") {
      await ctx.answerCbQuery();
      const list = await getNowPlayingMovies();
      if (list?.results?.length) {
        await showSelectionList(ctx, list.results, 'movie', { title: "در حال اکران در سینماها:", showDate: true, back: true });
      } else {
        await ctx.reply("❌ خطا در دریافت لیست فیلم‌های در حال اکران.");
      }
    } else if (data === "upcoming") {
      await ctx.answerCbQuery();
      const list = await getUpcomingMovies();
      if (list?.results?.length) {
        const sorted = [...list.results].sort((a, b) => (a.release_date || "").localeCompare(b.release_date || ""));
        await showSelectionList(ctx, sorted, 'movie', { title: "به‌زودی در سینماها:", showDate: true, back: true });
      } else {
        await ctx.reply("❌ خطا در دریافت لیست فیلم‌های به‌زودی.");
      }
    }
    
    // Menu navigation
    else if (data === "main_menu") {
      await ctx.answerCbQuery();
      await showMainMenu(ctx);
    } else if (data === "help") {
      await ctx.answerCbQuery();
      await ctx.reply(`🤖 <b>راهنمای کامل</b>\n\n🔍 جستجو با نوشتن نام\n🔥 ترندها از منو\n🎟 فیلم‌های در حال اکران و به‌زودی\n👥 کلیک روی اسم بازیگر برای دیدن آثارش\n🎯 دکمه هم‌ژانرها زیر پوستر برای پیشنهاد فیلم مشابه\n🤖 ارزیابی ربات بر اساس میانگین امتیازها\n🎥 انتخاب کیفیت تریلر\n📥 دانلود با @downloaditbot\n☁️ آپلود خودکار فایل‌ها`, { parse_mode: "HTML" });
    } else if (data === "download_help") {
      await ctx.answerCbQuery();
      await ctx.reply("📥 <b>راهنمای دانلود تریلر:</b>\n\nلینک تریلر را کپی کن و برای @downloaditbot بفرست تا کیفیت‌های موجود را نشان بدهد.", { parse_mode: "HTML" });
    }
    
    // Trailer quality selection (simplified)
    else if (data.startsWith("select_")) {
      const platform = data.replace("select_", "");
      const trailers = ctx.session?.allTrailers;
      if (trailers?.[platform]) {
        await ctx.answerCbQuery(`${platform} انتخاب شد`);
        await ctx.reply(`🎥 تریلر ${platform}:\n${trailers[platform]}\n\n💡 برای دانلود به @downloaditbot برو`, {
          reply_markup: Markup.inlineKeyboard([
            [Markup.button.url("🎬 مشاهده", trailers[platform])],
            [Markup.button.url("📥 دانلود", "https://t.me/download_it_bot")]
          ]).reply_markup
        });
      } else {
        await ctx.answerCbQuery("❌ لینک موجود نیست");
      }
    }
    
    // Persian subtitle download
    else if (data.startsWith("sub_")) {
      const index = parseInt(data.replace("sub_", ""));
      const subtitles = ctx.session?.persianSubtitles;
      const chosen = subtitles?.[index];

      if (!chosen) {
        await ctx.answerCbQuery("❌ زیرنویس موجود نیست");
      } else {
        await ctx.answerCbQuery("در حال آماده‌سازی...");
        const file = await downloadSubtitleFile(chosen.url);

        if (!file) {
          await ctx.reply("❌ خطا در دانلود زیرنویس. چند لحظه دیگه دوباره امتحان کن.");
        } else {
          try {
            await ctx.replyWithDocument(
              { source: file.buffer, filename: file.filename || `${chosen.release}.srt` },
              { caption: `📝 ${escapeHTML(chosen.release)}` }
            );
          } catch (err) {
            console.error("Subtitle send error:", err.message);
            await ctx.reply("❌ خطا در ارسال فایل زیرنویس.");
          }
        }
      }
    }

    else {
      await ctx.answerCbQuery();
    }
  } catch (err) {
    console.error("Callback error:", err);
    await ctx.answerCbQuery("❌ خطا").catch(() => {});
  }
});

// Error handling & launch
bot.catch((err) => console.error("Bot error:", err));

const port = process.env.PORT || 3000;
if (process.env.NODE_ENV === "production") {
  bot.launch({ webhook: { domain: process.env.RENDER_EXTERNAL_URL, port } });
  console.log(`🤖 Bot started with webhook on ${process.env.RENDER_EXTERNAL_URL}`);
} else {
  bot.launch();
  console.log("🤖 Bot started in polling mode");
}

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));

console.log("🚀 Optimized Movie Bot with Trends is running...");