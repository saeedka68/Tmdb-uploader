require("dotenv").config();
const { Telegraf, Markup, session } = require("telegraf");
const { google } = require("googleapis");
const fs = require("fs");
const axios = require("axios");
const path = require("path");
const gTranslate = require("@iamtraction/google-translate");

const bot = new Telegraf(process.env.BOT_TOKEN);
const MY_TELEGRAM_ID = parseInt(process.env.MY_TELEGRAM_ID);
const TMDB_KEY = process.env.TMDB_API_KEY;
const TMDB_BASE = "https://api.themoviedb.org/3";

// OpenSubtitles (Persian subtitles)
const OPENSUBTITLES_API_KEY = process.env.OPENSUBTITLES_API_KEY;
const OPENSUBTITLES_USERNAME = process.env.OPENSUBTITLES_USERNAME;
const OPENSUBTITLES_PASSWORD = process.env.OPENSUBTITLES_PASSWORD;
const OPENSUBTITLES_BASE = "https://api.opensubtitles.com/api/v1";
let osToken = null; // cached login token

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

// Enhanced translation with fallback
async function translateText(text, targetLang = 'fa') {
  if (!text?.length || text.length > 5000) return text?.substring?.(0, 5000) + '...' || text;
  
  const methods = [
    () => axios.post('https://translation.googleapis.com/language/translate/v2', 
      { q: text, target: targetLang, source: 'en' }, 
      { params: { key: process.env.GOOGLE_TRANSLATE_API_KEY } })
      .then(res => res.data.data.translations[0].translatedText),
    
    () => axios.get('https://api.mymemory.translated.net/get', {
      params: { q: text, langpair: `en|${targetLang}`, de: process.env.MY_EMAIL || 'user@example.com' }
    }).then(res => res.data.responseStatus === 200 ? res.data.responseData.translatedText : null),
    
    () => gTranslate(text, { to: targetLang }).then(res => res.text)
  ];

  for (const method of methods) {
    try {
      const result = await method();
      if (result && result !== text) return result;
    } catch (err) { console.error('Translation failed, trying next...', err.message); }
  }
  return text;
}

// TMDB API calls (optimized)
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
const getMovieDetails = (id) => tmdbRequest(`/movie/${id}`, { append_to_response: "videos,similar,reviews,external_ids" });
const getTVSeriesDetails = (id) => tmdbRequest(`/tv/${id}`, { append_to_response: "videos,similar,reviews,credits" });

// NEW: Trending functions
const getTrendingMovies = (timeWindow = 'week') => tmdbRequest(`/trending/movie/${timeWindow}`);
const getTrendingTV = (timeWindow = 'week') => tmdbRequest(`/trending/tv/${timeWindow}`);
const getPopularMovies = () => tmdbRequest('/movie/popular');
const getPopularTV = () => tmdbRequest('/tv/popular');
const getTopRatedMovies = () => tmdbRequest('/movie/top_rated');
const getTopRatedTV = () => tmdbRequest('/tv/top_rated');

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

// Persian subtitle search (OpenSubtitles)
async function searchPersianSubtitles(imdbId) {
  if (!OPENSUBTITLES_API_KEY || !imdbId) return [];

  try {
    const res = await axios.get(`${OPENSUBTITLES_BASE}/subtitles`, {
      params: { imdb_id: imdbId.replace("tt", ""), languages: "fa" },
      headers: {
        "Api-Key": OPENSUBTITLES_API_KEY,
        "User-Agent": "MovieBot v1.0"
      }
    });

    return (res.data?.data || []).slice(0, 8).map(item => ({
      fileId: item.attributes?.files?.[0]?.file_id,
      release: item.attributes?.release || item.attributes?.feature_details?.title || "زیرنویس",
      downloads: item.attributes?.download_count || 0
    })).filter(s => s.fileId);
  } catch (err) {
    console.error("OpenSubtitles search error:", err.message);
    return [];
  }
}

// Log in to OpenSubtitles to get a download token (required by /download)
async function getOpenSubtitlesToken() {
  if (osToken) return osToken;
  if (!OPENSUBTITLES_USERNAME || !OPENSUBTITLES_PASSWORD) {
    console.error("OpenSubtitles login skipped: missing USERNAME/PASSWORD env vars");
    return null;
  }

  try {
    const res = await axios.post(`${OPENSUBTITLES_BASE}/login`,
      { username: OPENSUBTITLES_USERNAME, password: OPENSUBTITLES_PASSWORD },
      { headers: {
          "Api-Key": OPENSUBTITLES_API_KEY,
          "User-Agent": "MovieBot v1.0",
          "Content-Type": "application/json"
        }
      });
    osToken = res.data?.token || null;
    console.log("OpenSubtitles login status:", osToken ? "success" : "no token in response", res.data);
    return osToken;
  } catch (err) {
    console.error("OpenSubtitles login error:", err.response?.status, JSON.stringify(err.response?.data) || err.message);
    return null;
  }
}

// Get a real download link for a subtitle file (consumes daily quota)
async function getSubtitleDownloadLink(fileId, retry = true) {
  const token = await getOpenSubtitlesToken();

  try {
    const res = await axios.post(`${OPENSUBTITLES_BASE}/download`,
      { file_id: fileId },
      { headers: {
          "Api-Key": OPENSUBTITLES_API_KEY,
          "User-Agent": "MovieBot v1.0",
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        }
      });
    console.log("OpenSubtitles download response:", JSON.stringify(res.data));
    return res.data?.link || null;
  } catch (err) {
    console.error("OpenSubtitles download error:", err.response?.status, JSON.stringify(err.response?.data) || err.message);
    // Token likely expired/invalid - clear cache and retry once
    if (retry && (err.response?.status === 401 || err.response?.status === 403)) {
      osToken = null;
      return getSubtitleDownloadLink(fileId, false);
    }
    return null;
  }
}

// Display functions (optimized)
async function showContentDetails(ctx, details, isMovie = true) {
  const title = details.title || details.name;
  const year = (details.release_date || details.first_air_date)?.slice(0, 4) || "نامشخص";
  const rating = details.vote_average?.toFixed(1) || "ناموجود";
  const genres = details.genres?.map(g => g.name).join(" | ") || "نامشخص";
  
  const type = isMovie ? "🎬" : "📺";
  const runtime = isMovie ? 
    `⏱ زمان: ${details.runtime || "ناموجود"} دقیقه` :
    `📅 وضعیت: ${details.status || "نامشخص"}\n📡 شبکه: ${details.networks?.[0]?.name || "نامشخص"}\n🎬 فصل‌ها: ${details.number_of_seasons || "نامشخص"}`;

  const caption = `${type} <b>${escapeHTML(title)}</b> (${year})
⭐ امتیاز: ${rating}/10
${runtime}
🏷 ژانر: ${escapeHTML(genres)}`;

  // Send poster with caption
  if (details.poster_path) {
    await ctx.replyWithPhoto(`https://image.tmdb.org/t/p/w500${details.poster_path}`, 
      { caption, parse_mode: "HTML" });
  } else {
    await ctx.reply(caption, { parse_mode: "HTML" });
  }

  // Overview with translation
  if (details.overview?.trim()) {
    await ctx.reply(`📜 <b>خلاصه اصلی:</b>\n\n${escapeHTML(details.overview)}`, { parse_mode: "HTML" });
    
    try {
      const translated = await translateText(details.overview);
      if (translated !== details.overview) {
        await ctx.reply(`📜 <b>خلاصه ترجمه شده:</b>\n\n${escapeHTML(translated)}`, { parse_mode: "HTML" });
      }
    } catch (err) {
      console.error("Translation error:", err);
    }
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
    const imdbId = details.external_ids?.imdb_id;
    if (imdbId && OPENSUBTITLES_API_KEY) {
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

// NEW: Show trending content
async function showTrendingContent(ctx, type, timeWindow) {
  const timeText = timeWindow === 'week' ? 'هفتگی' : 'ماهیانه';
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

// NEW: Main menu
async function showMainMenu(ctx) {
  const menuMessage = `🎭 <b>منوی اصلی ربات فیلم و سریال</b>\n\n🔍 برای جستجو نام فیلم/سریال را بنویس
یا از دکمه‌های زیر استفاده کن:`;

  const menuButtons = [
    [Markup.button.callback("🔥 ترند هفتگی فیلم‌ها", "trending_movie_week")],
    [Markup.button.callback("📺 ترند هفتگی سریال‌ها", "trending_tv_week")],
    [Markup.button.callback("📊 ترند ماهیانه فیلم‌ها", "trending_movie_month")],
    [Markup.button.callback("📈 ترند ماهیانه سریال‌ها", "trending_tv_month")],
    [Markup.button.callback("⭐ محبوب‌ترین فیلم‌ها", "popular_movies")],
    [Markup.button.callback("🏆 برترین فیلم‌ها", "top_movies")],
    [Markup.button.callback("📺 محبوب‌ترین سریال‌ها", "popular_tv")],
    [Markup.button.callback("🥇 برترین سریال‌ها", "top_tv")],
    [Markup.button.callback("❓ راهنما", "help")]
  ];

  await ctx.reply(menuMessage, {
    parse_mode: "HTML",
    reply_markup: Markup.inlineKeyboard(menuButtons).reply_markup
  });
}

// Search functions (simplified)
const showSelectionList = async (ctx, items, type) => {
  const emoji = type === 'movie' ? '🎬' : '📺';
  const typeText = type === 'movie' ? 'فیلم' : 'سریال';
  
  let message = `${emoji} <b>چندین ${typeText} پیدا شد:</b>\n\n`;
  const buttons = [];

  items.slice(0, 10).forEach((item, i) => {
    const title = item.title || item.name;
    const year = (item.release_date || item.first_air_date)?.slice(0, 4) || "نامشخص";
    const rating = item.vote_average?.toFixed(1) || "N/A";
    
    message += `${i + 1}. <b>${escapeHTML(title)}</b> (${year}) ⭐${rating}\n`;
    
    if (i % 2 === 0) {
      if (i + 1 < items.length) {
        buttons.push([
          Markup.button.callback(`${i + 1}`, `${type}_${item.id}`),
          Markup.button.callback(`${i + 2}`, `${type}_${items[i + 1].id}`)
        ]);
      } else {
        buttons.push([Markup.button.callback(`${i + 1}`, `${type}_${item.id}`)]);
      }
    }
  });

  await ctx.reply(message, {
    parse_mode: "HTML",
    reply_markup: Markup.inlineKeyboard(buttons).reply_markup
  });
};

// File upload functions (optimized)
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
  const helpMessage = `🤖 <b>راهنمای ربات</b>\n\n🔍 <b>جستجو:</b>\n• نام فیلم/سریال بنویس\n• /movie نام (فقط فیلم)\n• /tv نام (فقط سریال)\n\n🔥 <b>ترندها:</b>\n• /menu برای منوی اصلی\n• ترندهای هفتگی و ماهیانه\n• محبوب‌ترین و برترین محتوا\n\n🎥 <b>تریلر:</b>\n• انتخاب پلتفرم و کیفیت\n• دانلود با @downloaditbot\n\n☁️ <b>آپلود:</b>\n• هر فایلی بفرست\n• خودکار به گوگل درایو`;
  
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
        fileName = ctx.message.document.filename || `document_${Date.now()}`;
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
    
    // Trending content
    else if (data === "trending_movie_week") {
      await ctx.answerCbQuery();
      await showTrendingContent(ctx, 'movie', 'week');
    } else if (data === "trending_movie_month") {
      await ctx.answerCbQuery();
      await showTrendingContent(ctx, 'movie', 'day');
    } else if (data === "trending_tv_week") {
      await ctx.answerCbQuery();
      await showTrendingContent(ctx, 'tv', 'week');
    } else if (data === "trending_tv_month") {
      await ctx.answerCbQuery();
      await showTrendingContent(ctx, 'tv', 'day');
    }
    
    // Popular/Top content
    else if (data === "popular_movies") {
      await ctx.answerCbQuery();
      const data = await getPopularMovies();
      if (data?.results) await showSelectionList(ctx, data.results, 'movie');
    } else if (data === "popular_tv") {
      await ctx.answerCbQuery();
      const data = await getPopularTV();
      if (data?.results) await showSelectionList(ctx, data.results, 'tv');
    } else if (data === "top_movies") {
      await ctx.answerCbQuery();
      const data = await getTopRatedMovies();
      if (data?.results) await showSelectionList(ctx, data.results, 'movie');
    } else if (data === "top_tv") {
      await ctx.answerCbQuery();
      const data = await getTopRatedTV();
      if (data?.results) await showSelectionList(ctx, data.results, 'tv');
    }
    
    // Menu navigation
    else if (data === "main_menu") {
      await ctx.answerCbQuery();
      await showMainMenu(ctx);
    } else if (data === "help") {
      await ctx.answerCbQuery();
      await ctx.reply(`🤖 <b>راهنمای کامل</b>\n\n🔍 جستجو با نوشتن نام\n🔥 ترندها از منو\n🎥 انتخاب کیفیت تریلر\n📥 دانلود با @downloaditbot\n☁️ آپلود خودکار فایل‌ها`, { parse_mode: "HTML" });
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
        const link = await getSubtitleDownloadLink(chosen.fileId);

        if (!link) {
          await ctx.reply("❌ خطا در دریافت لینک زیرنویس. لطفاً لاگ سرور رو چک کن (خط OpenSubtitles login/download error) تا علت دقیق مشخص بشه.");
        } else {
          try {
            const subRes = await axios.get(link, { responseType: "arraybuffer" });
            await ctx.replyWithDocument(
              { source: Buffer.from(subRes.data), filename: `${chosen.release}.srt` },
              { caption: `📝 ${escapeHTML(chosen.release)}` }
            );
          } catch (err) {
            console.error("Subtitle send error:", err.message);
            await ctx.reply(`❌ خطا در ارسال فایل. لینک مستقیم:\n${link}`);
          }
        }
      }
    }

    else {
      await ctx.answerCbQuery();
    }
  } catch (err) {
    console.error("Callback error:", err);
    await ctx.answerCbQuery("❌ خطا");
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
