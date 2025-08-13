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
bot.use((ctx, next) => {
  if (ctx.from.id !== MY_TELEGRAM_ID) {
    return ctx.reply("❌ دسترسی غیرمجاز");
  }
  return next();
});

// Session middleware
bot.use(session({ defaultSession: () => ({}) }));

// Escape function for HTML
function escapeHTML(text) {
  if (!text) return "";
  return text.toString()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

// Truncate text to a max length
function truncateText(text, maxLength = 700) {
  if (!text || text.length <= maxLength) return text;
  return text.slice(0, maxLength) + "...";
}

// Translation functions
async function translateWithGoogleAPI(text, targetLang = 'fa') {
  if (!process.env.GOOGLE_TRANSLATE_API_KEY) {
    throw new Error('Google Translate API key not found');
  }
  
  try {
    const response = await axios.post('https://translation.googleapis.com/language/translate/v2', {
      q: text,
      target: targetLang,
      source: 'en'
    }, {
      params: {
        key: process.env.GOOGLE_TRANSLATE_API_KEY
      }
    });
    
    return response.data.data.translations[0].translatedText;
  } catch (error) {
    console.error('Google Translate API error:', error);
    throw error;
  }
}

async function translateWithMyMemory(text, targetLang = 'fa') {
  try {
    const response = await axios.get('https://api.mymemory.translated.net/get', {
      params: {
        q: text,
        langpair: `en|${targetLang}`,
        de: process.env.MY_EMAIL || 'user@example.com'
      }
    });
    
    if (response.data.responseStatus === 200) {
      return response.data.responseData.translatedText;
    } else {
      throw new Error('MyMemory translation failed');
    }
  } catch (error) {
    console.error('MyMemory translation error:', error);
    throw error;
  }
}

async function translateWithLibreTranslate(text, targetLang = 'fa') {
  const libreTranslateUrl = process.env.LIBRETRANSLATE_URL || 'https://libretranslate.de';
  const apiKey = process.env.LIBRETRANSLATE_API_KEY;
  
  try {
    const payload = {
      q: text,
      source: 'en',
      target: targetLang,
      format: 'text'
    };
    
    if (apiKey) {
      payload.api_key = apiKey;
    }
    
    const response = await axios.post(`${libreTranslateUrl}/translate`, payload);
    return response.data.translatedText;
  } catch (error) {
    console.error('LibreTranslate error:', error);
    throw error;
  }
}

async function translateText(text, targetLang = 'fa') {
  if (!text || text.length === 0) return text;
  
  if (text.length > 5000) {
    text = text.substring(0, 5000) + '...';
  }
  
  const translationMethods = [
    async () => await translateWithGoogleAPI(text, targetLang),
    async () => await translateWithMyMemory(text, targetLang),
    async () => await translateWithLibreTranslate(text, targetLang),
    async () => {
      const result = await gTranslate(text, { to: targetLang });
      return result.text;
    }
  ];
  
  for (const method of translationMethods) {
    try {
      const result = await method();
      if (result && result !== text) {
        return result;
      }
    } catch (error) {
      console.error('Translation method failed, trying next...', error.message);
      continue;
    }
  }
  
  console.warn('All translation methods failed, returning original text');
  return text;
}

// TMDB Movie Functions
async function searchMovie(query) {
  try {
    const res = await axios.get(`${TMDB_BASE}/search/movie`, {
      params: { 
        api_key: TMDB_KEY, 
        query: query, 
        language: "en-US" 
      }
    });
    return res.data.results || [];
  } catch (error) {
    console.error("Search movie error:", error);
    return [];
  }
}

async function searchTVSeries(query) {
  try {
    const res = await axios.get(`${TMDB_BASE}/search/tv`, {
      params: { 
        api_key: TMDB_KEY, 
        query: query, 
        language: "en-US" 
      }
    });
    return res.data.results || [];
  } catch (error) {
    console.error("Search TV series error:", error);
    return [];
  }
}

async function getMovieDetails(id) {
  try {
    const res = await axios.get(`${TMDB_BASE}/movie/${id}`, {
      params: {
        api_key: TMDB_KEY,
        append_to_response: "videos,similar,reviews",
        language: "en-US"
      }
    });
    return res.data;
  } catch (error) {
    console.error("Get movie details error:", error);
    return null;
  }
}

async function getTVSeriesDetails(id) {
  try {
    const res = await axios.get(`${TMDB_BASE}/tv/${id}`, {
      params: {
        api_key: TMDB_KEY,
        append_to_response: "videos,similar,reviews,credits",
        language: "en-US"
      }
    });
    return res.data;
  } catch (error) {
    console.error("Get TV series details error:", error);
    return null;
  }
}

// Trailer search functions
async function searchYouTubeTrailer(query) {
  if (!process.env.YOUTUBE_API_KEY) return null;
  
  try {
    const response = await axios.get('https://www.googleapis.com/youtube/v3/search', {
      params: {
        part: 'snippet',
        q: query,
        type: 'video',
        maxResults: 1,
        key: process.env.YOUTUBE_API_KEY,
        order: 'relevance'
      }
    });

    if (response.data.items && response.data.items.length > 0) {
      const videoId = response.data.items[0].id.videoId;
      return `https://www.youtube.com/watch?v=${videoId}`;
    }
  } catch (error) {
    console.error("YouTube API search error:", error);
  }
  
  return null;
}

async function searchVimeoTrailer(query) {
  if (!process.env.VIMEO_ACCESS_TOKEN) return null;
  
  try {
    const response = await axios.get('https://api.vimeo.com/videos', {
      params: {
        query: query,
        per_page: 1,
        sort: 'relevant'
      },
      headers: {
        'Authorization': `Bearer ${process.env.VIMEO_ACCESS_TOKEN}`
      }
    });

    if (response.data.data && response.data.data.length > 0) {
      return response.data.data[0].link;
    }
  } catch (error) {
    console.error("Vimeo API search error:", error);
  }
  
  return null;
}

async function searchDailymotionTrailer(query) {
  try {
    const searchUrl = `https://www.dailymotion.com/search/${encodeURIComponent(query)}`;
    const response = await axios.get(searchUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      },
      timeout: 5000
    });

    const match = response.data.match(/https:\/\/www\.dailymotion\.com\/video\/[a-zA-Z0-9]+/);
    return match ? match[0] : null;
  } catch (error) {
    console.error("Dailymotion search error:", error);
    return null;
  }
}

async function searchAparatTrailer(query) {
  try {
    const response = await axios.get('https://www.aparat.com/api/fa/v1/video/video/search/text', {
      params: {
        text: query,
        size: 1
      },
      timeout: 5000
    });

    if (response.data && response.data.data && response.data.data.length > 0) {
      const videoId = response.data.data[0].id;
      return `https://www.aparat.com/v/${videoId}`;
    }
  } catch (error) {
    console.error("Aparat search error:", error);
  }
  
  return null;
}

async function findAllTrailers(details) {
  const movieTitle = details.title || details.name;
  const year = (details.release_date || details.first_air_date)?.slice(0, 4);
  const searchQuery = `${movieTitle} ${year} trailer`;
  
  const trailers = {
    youtube: null,
    vimeo: null,
    dailymotion: null,
    aparat: null
  };

  // تریلر یوتیوب از TMDB
  if (details.videos && details.videos.results) {
    const youtubeTrailer = details.videos.results.find(
      v => v.site === "YouTube" && (v.type === "Trailer" || v.type === "Teaser")
    );
    if (youtubeTrailer) {
      trailers.youtube = `https://www.youtube.com/watch?v=${youtubeTrailer.key}`;
    }
  }

  // جستجوی اضافی در یوتیوب
  if (!trailers.youtube) {
    try {
      const youtubeSearch = await searchYouTubeTrailer(searchQuery);
      trailers.youtube = youtubeSearch;
    } catch (error) {
      console.error("YouTube search error:", error);
    }
  }

  // جستجوی موازی در سایر پلتفرم‌ها
  const searchPromises = [
    searchVimeoTrailer(searchQuery).then(result => trailers.vimeo = result).catch(() => {}),
    searchDailymotionTrailer(searchQuery).then(result => trailers.dailymotion = result).catch(() => {}),
    searchAparatTrailer(searchQuery).then(result => trailers.aparat = result).catch(() => {})
  ];

  await Promise.allSettled(searchPromises);
  return trailers;
}

// Show movie details function
async function showMovieDetails(ctx, details) {
  const genresText = details.genres && details.genres.length > 0
    ? details.genres.map(g => escapeHTML(g.name || "")).join(" | ")
    : "نامشخص";

  const mainCaption = `🎬 <b>${escapeHTML(details.title || "نامشخص")}</b> (${escapeHTML(details.release_date?.slice(0, 4) || "نامشخص")})
⭐ امتیاز: ${escapeHTML(details.vote_average?.toString() || "ناموجود")}/10
⏱ زمان: ${escapeHTML(details.runtime?.toString() || "ناموجود")} دقیقه
🏷 ژانر: ${genresText}`;

  const posterUrl = details.poster_path 
    ? `https://image.tmdb.org/t/p/w500${details.poster_path}`
    : null;

  if (posterUrl) {
    await ctx.replyWithPhoto(posterUrl, { caption: mainCaption, parse_mode: "HTML" });
  } else {
    await ctx.reply(mainCaption, { parse_mode: "HTML" });
  }

  if (details.overview && details.overview.trim()) {
    const overviewMessage = `📜 <b>خلاصه اصلی:</b>\n\n${escapeHTML(details.overview)}`;
    await ctx.reply(overviewMessage, { parse_mode: "HTML" });
    
    try {
      const translatedText = await translateText(details.overview);
      if (translatedText && translatedText !== details.overview) {
        const translatedMessage = `📜 <b>خلاصه ترجمه شده:</b>\n\n${escapeHTML(translatedText)}`;
        await ctx.reply(translatedMessage, { parse_mode: "HTML" });
      }
    } catch (err) {
      console.error("Translation error:", err);
      const fallbackMessage = `📜 <b>خلاصه (ترجمه ناموفق):</b>\n\n${escapeHTML(details.overview)}`;
      await ctx.reply(fallbackMessage, { parse_mode: "HTML" });
    }
  }

  const similarMovies = details.similar?.results?.slice(0, 5) || [];
  if (similarMovies.length > 0) {
    const similarList = similarMovies
      .map((m, index) => `${index + 1}. ${escapeHTML(m.title || "")} (${escapeHTML(m.release_date?.slice(0,4) || "نامشخص")})`)
      .join("\n");
    
    const similarMessage = `🎬 <b>فیلم‌های مشابه:</b>\n\n${similarList}`;
    await ctx.reply(similarMessage, { parse_mode: "HTML" });
  }

  const reviews = details.reviews?.results?.slice(0, 2) || [];
  for (let i = 0; i < reviews.length; i++) {
    const review = reviews[i];
    try {
      if (review.content && review.content.trim()) {
        const reviewMessage = `📝 <b>نقد ${i + 1} - ${escapeHTML(review.author || "ناشناس")}:</b>\n\n${escapeHTML(review.content)}`;
        await ctx.reply(reviewMessage, { parse_mode: "HTML" });
        
        try {
          const translatedReview = await translateText(review.content);
          if (translatedReview && translatedReview !== review.content) {
            const translatedReviewMessage = `🔄 <b>ترجمه نقد ${i + 1}:</b>\n\n${escapeHTML(translatedReview)}`;
            await ctx.reply(translatedReviewMessage, { parse_mode: "HTML" });
          }
        } catch (translateErr) {
          console.error("Review translation error:", translateErr);
          await ctx.reply(`🔄 <b>ترجمه نقد ${i + 1}:</b>\n\nخطا در ترجمه.`, { parse_mode: "HTML" });
        }
      }
    } catch (reviewErr) {
      console.error("Review processing error:", reviewErr);
    }
  }

  // جستجوی تریلر در همه منابع
  const allTrailers = await findAllTrailers(details);
  
  // فیلتر کردن تریلرهای موجود
  const availableTrailers = Object.entries(allTrailers).filter(([platform, url]) => url);
  
  if (availableTrailers.length > 0) {
    // ذخیره تریلرها در session
    ctx.session.allTrailers = allTrailers;
    
    let trailerMessage = "🎥 <b>تریلرهای موجود:</b>\n\n";
    const buttons = [];
    
    availableTrailers.forEach(([platform, url]) => {
      const platformEmojis = {
        youtube: "📺 یوتیوب",
        vimeo: "🎬 ویمیو", 
        dailymotion: "📹 دیلی موشن",
        aparat: "🇮🇷 آپارات"
      };
      
      trailerMessage += `${platformEmojis[platform]}: ${url}\n\n`;
      
      // اضافه کردن دکمه برای هر پلتفرم
      buttons.push([
        Markup.button.callback(`${platformEmojis[platform]} - انتخاب کیفیت`, `select_${platform}`),
        Markup.button.url(`مشاهده مستقیم`, url)
      ]);
    });

    await ctx.reply(trailerMessage, {
      parse_mode: "HTML",
      reply_markup: Markup.inlineKeyboard([
        ...buttons,
        [Markup.button.callback("📥 راهنمای دانلود", "download_help")]
      ]).reply_markup
    });
  } else {
    await ctx.reply("🚫 متاسفانه تریلری برای این فیلم پیدا نشد.");
  }
}

// Show TV series details function
async function showTVSeriesDetails(ctx, details) {
  const genresText = details.genres && details.genres.length > 0
    ? details.genres.map(g => escapeHTML(g.name || "")).join(" | ")
    : "نامشخص";

  const statusMap = {
    "Returning Series": "در حال پخش",
    "Ended": "پایان یافته", 
    "Canceled": "لغو شده",
    "In Production": "در حال تولید",
    "Pilot": "پایلوت",
    "Planned": "برنامه‌ریزی شده"
  };
  const status = statusMap[details.status] || details.status || "نامشخص";

  const networks = details.networks && details.networks.length > 0
    ? details.networks.map(n => escapeHTML(n.name)).join(", ")
    : "نامشخص";

  const firstAirDate = details.first_air_date ? details.first_air_date.slice(0, 4) : "نامشخص";
  const lastAirDate = details.last_air_date ? details.last_air_date.slice(0, 4) : "ادامه دارد";

  const mainCaption = `📺 <b>${escapeHTML(details.name || "نامشخص")}</b> (${firstAirDate}${lastAirDate !== "ادامه دارد" && lastAirDate !== firstAirDate ? `-${lastAirDate}` : ""})
⭐ امتیاز: ${escapeHTML(details.vote_average?.toString() || "ناموجود")}/10
📅 وضعیت: ${status}
📡 شبکه: ${networks}
🎬 فصل‌ها: ${details.number_of_seasons || "نامشخص"}
📼 قسمت‌ها: ${details.number_of_episodes || "نامشخص"}
⏱ مدت هر قسمت: ${details.episode_run_time && details.episode_run_time.length > 0 ? details.episode_run_time[0] + " دقیقه" : "نامشخص"}
🏷 ژانر: ${genresText}`;

  const posterUrl = details.poster_path 
    ? `https://image.tmdb.org/t/p/w500${details.poster_path}`
    : null;

  if (posterUrl) {
    await ctx.replyWithPhoto(posterUrl, { caption: mainCaption, parse_mode: "HTML" });
  } else {
    await ctx.reply(mainCaption, { parse_mode: "HTML" });
  }

  if (details.overview && details.overview.trim()) {
    const overviewMessage = `📜 <b>خلاصه اصلی:</b>\n\n${escapeHTML(details.overview)}`;
    await ctx.reply(overviewMessage, { parse_mode: "HTML" });
    
    try {
      const translatedText = await translateText(details.overview);
      if (translatedText && translatedText !== details.overview) {
        const translatedMessage = `📜 <b>خلاصه ترجمه شده:</b>\n\n${escapeHTML(translatedText)}`;
        await ctx.reply(translatedMessage, { parse_mode: "HTML" });
      }
    } catch (err) {
      console.error("Translation error:", err);
      const fallbackMessage = `📜 <b>خلاصه (ترجمه ناموفق):</b>\n\n${escapeHTML(details.overview)}`;
      await ctx.reply(fallbackMessage, { parse_mode: "HTML" });
    }
  }

  const cast = details.credits?.cast?.slice(0, 10) || [];
  if (cast.length > 0) {
    const castList = cast
      .map((actor, index) => `${index + 1}. ${escapeHTML(actor.name || "")} (${escapeHTML(actor.character || "نقش نامشخص")})`)
      .join("\n");
    
    const castMessage = `🎭 <b>بازیگران اصلی:</b>\n\n${castList}`;
    await ctx.reply(castMessage, { parse_mode: "HTML" });
  }

  const similarSeries = details.similar?.results?.slice(0, 5) || [];
  if (similarSeries.length > 0) {
    const similarList = similarSeries
      .map((s, index) => `${index + 1}. ${escapeHTML(s.name || "")} (${escapeHTML(s.first_air_date?.slice(0,4) || "نامشخص")})`)
      .join("\n");
    
    const similarMessage = `📺 <b>سریال‌های مشابه:</b>\n\n${similarList}`;
    await ctx.reply(similarMessage, { parse_mode: "HTML" });
  }

  const reviews = details.reviews?.results?.slice(0, 2) || [];
  for (let i = 0; i < reviews.length; i++) {
    const review = reviews[i];
    try {
      if (review.content && review.content.trim()) {
        const reviewMessage = `📝 <b>نقد ${i + 1} - ${escapeHTML(review.author || "ناشناس")}:</b>\n\n${escapeHTML(review.content)}`;
        await ctx.reply(reviewMessage, { parse_mode: "HTML" });
        
        try {
          const translatedReview = await translateText(review.content);
          if (translatedReview && translatedReview !== review.content) {
            const translatedReviewMessage = `🔄 <b>ترجمه نقد ${i + 1}:</b>\n\n${escapeHTML(translatedReview)}`;
            await ctx.reply(translatedReviewMessage, { parse_mode: "HTML" });
          }
        } catch (translateErr) {
          console.error("Review translation error:", translateErr);
          await ctx.reply(`🔄 <b>ترجمه نقد ${i + 1}:</b>\n\nخطا در ترجمه.`, { parse_mode: "HTML" });
        }
      }
    } catch (reviewErr) {
      console.error("Review processing error:", reviewErr);
    }
  }

  // جستجوی تریلر در همه منابع
  const allTrailers = await findAllTrailers(details);
  
  // فیلتر کردن تریلرهای موجود
  const availableTrailers = Object.entries(allTrailers).filter(([platform, url]) => url);
  
  if (availableTrailers.length > 0) {
    // ذخیره تریلرها در session
    ctx.session.allTrailers = allTrailers;
    
    let trailerMessage = "🎥 <b>تریلرهای موجود:</b>\n\n";
    const buttons = [];
    
    availableTrailers.forEach(([platform, url]) => {
      const platformEmojis = {
        youtube: "📺 یوتیوب",
        vimeo: "🎬 ویمیو", 
        dailymotion: "📹 دیلی موشن",
        aparat: "🇮🇷 آپارات"
      };
      
      trailerMessage += `${platformEmojis[platform]}: ${url}\n\n`;
      
      // اضافه کردن دکمه برای هر پلتفرم
      buttons.push([
        Markup.button.callback(`${platformEmojis[platform]} - انتخاب کیفیت`, `select_${platform}`),
        Markup.button.url(`مشاهده مستقیم`, url)
      ]);
    });

    await ctx.reply(trailerMessage, {
      parse_mode: "HTML",
      reply_markup: Markup.inlineKeyboard([
        ...buttons,
        [Markup.button.callback("📥 راهنمای دانلود", "download_help")]
      ]).reply_markup
    });
  } else {
    await ctx.reply("🚫 متاسفانه تریلری برای این سریال پیدا نشد.");
  }
}

// File download with progress
async function downloadFileWithProgress(ctx, fileUrl, destPath, progressMsgId) {
  return new Promise((resolve, reject) => {
    axios({
      url: fileUrl,
      method: "GET",
      responseType: "stream",
      timeout: 300000
    })
      .then((response) => {
        const totalLength = response.headers["content-length"];
        let downloadedLength = 0;
        let lastPercent = 0;

        const writer = fs.createWriteStream(destPath);

        response.data.on("data", (chunk) => {
          downloadedLength += chunk.length;
          if (totalLength) {
            const percent = Math.floor((downloadedLength / totalLength) * 100);
            if (percent !== lastPercent && percent % 10 === 0) {
              lastPercent = percent;
              ctx.telegram.editMessageText(
                ctx.chat.id,
                progressMsgId,
                null,
                `⬇️ دانلود فایل: ${percent}%`
              ).catch(err => console.error("Progress update error:", err));
            }
          }
        });

        response.data.pipe(writer);

        writer.on("finish", () => resolve());
        writer.on("error", (err) => reject(err));
      })
      .catch(reject);
  });
}

async function uploadFileWithProgress(ctx, filePath, fileName, progressMsgId) {
  return new Promise(async (resolve, reject) => {
    try {
      const fileSize = fs.statSync(filePath).size;
      let uploadedBytes = 0;
      let lastPercent = 0;

      const media = {
        body: fs.createReadStream(filePath).on("data", (chunk) => {
          uploadedBytes += chunk.length;
          const percent = Math.floor((uploadedBytes / fileSize) * 100);
          if (percent !== lastPercent && percent % 10 === 0) {
            lastPercent = percent;
            ctx.telegram.editMessageText(
              ctx.chat.id,
              progressMsgId,
              null,
              `☁️ آپلود فایل: ${percent}%`
            ).catch(err => console.error("Progress update error:", err));
          }
        }),
      };

      const res = await drive.files.create({
        requestBody: { name: fileName },
        media,
        fields: "id"
      });

      await drive.permissions.create({
        fileId: res.data.id,
        requestBody: {
          role: "reader",
          type: "anyone"
        }
      });

      resolve(res.data.id);
    } catch (err) {
      reject(err);
    }
  });
}

// Helper functions for search
async function searchAndShowMovies(ctx, query) {
  await ctx.reply("🎬 در حال جستجو در فیلم‌ها...");
  
  const movies = await searchMovie(query);
  if (!movies || movies.length === 0) {
    return ctx.reply("❌ فیلمی پیدا نشد.");
  }

  if (movies.length === 1) {
    const details = await getMovieDetails(movies[0].id);
    if (details) await showMovieDetails(ctx, details);
    return;
  }

  await showMovieSelectionList(ctx, movies);
}

async function searchAndShowTVSeries(ctx, query) {
  await ctx.reply("📺 در حال جستجو در سریال‌ها...");
  
  const tvSeries = await searchTVSeries(query);
  if (!tvSeries || tvSeries.length === 0) {
    return ctx.reply("❌ سریالی پیدا نشد.");
  }

  if (tvSeries.length === 1) {
    const details = await getTVSeriesDetails(tvSeries[0].id);
    if (details) await showTVSeriesDetails(ctx, details);
    return;
  }

  await showTVSeriesSelectionList(ctx, tvSeries);
}

async function showMovieSelectionList(ctx, movies) {
  const topMovies = movies.slice(0, 10);
  let selectionMessage = `🎬 <b>چندین فیلم پیدا شد. لطفا انتخاب کنید:</b>\n\n`;
  
  const buttons = [];
  
  for (let i = 0; i < topMovies.length; i++) {
    const movie = topMovies[i];
    const year = movie.release_date ? movie.release_date.slice(0, 4) : "نامشخص";
    const rating = movie.vote_average ? movie.vote_average.toFixed(1) : "N/A";
    
    selectionMessage += `${i + 1}. <b>${escapeHTML(movie.title)}</b> (${year}) ⭐${rating}\n`;
    
    if (i % 2 === 0) {
      if (i + 1 < topMovies.length) {
        buttons.push([
          Markup.button.callback(`${i + 1}`, `movie_${movie.id}`),
          Markup.button.callback(`${i + 2}`, `movie_${topMovies[i + 1].id}`)
        ]);
      } else {
        buttons.push([Markup.button.callback(`${i + 1}`, `movie_${movie.id}`)]);
      }
    }
  }
  
  await ctx.reply(selectionMessage, {
    parse_mode: "HTML",
    reply_markup: Markup.inlineKeyboard(buttons).reply_markup
  });
}

async function showTVSeriesSelectionList(ctx, tvSeries) {
  const topSeries = tvSeries.slice(0, 10);
  let selectionMessage = `📺 <b>چندین سریال پیدا شد. لطفا انتخاب کنید:</b>\n\n`;
  
  const buttons = [];
  
  for (let i = 0; i < topSeries.length; i++) {
    const series = topSeries[i];
    const year = series.first_air_date ? series.first_air_date.slice(0, 4) : "نامشخص";
    const rating = series.vote_average ? series.vote_average.toFixed(1) : "N/A";
    
    selectionMessage += `${i + 1}. <b>${escapeHTML(series.name)}</b> (${year}) ⭐${rating}\n`;
    
    if (i % 2 === 0) {
      if (i + 1 < topSeries.length) {
        buttons.push([
          Markup.button.callback(`${i + 1}`, `tv_${series.id}`),
          Markup.button.callback(`${i + 2}`, `tv_${topSeries[i + 1].id}`)
        ]);
      } else {
        buttons.push([Markup.button.callback(`${i + 1}`, `tv_${series.id}`)]);
      }
    }
  }
  
  await ctx.reply(selectionMessage, {
    parse_mode: "HTML",
    reply_markup: Markup.inlineKeyboard(buttons).reply_markup
  });
}

async function showCombinedSearchResults(ctx, movies, tvSeries) {
  let selectionMessage = `🎭 <b>نتایج جستجو:</b>\n\n`;
  const buttons = [];
  let buttonIndex = 1;
  
  const topMovies = movies.slice(0, 5);
  if (topMovies.length > 0) {
    selectionMessage += `🎬 <b>فیلم‌ها:</b>\n`;
    for (let i = 0; i < topMovies.length; i++) {
      const movie = topMovies[i];
      const year = movie.release_date ? movie.release_date.slice(0, 4) : "نامشخص";
      const rating = movie.vote_average ? movie.vote_average.toFixed(1) : "N/A";
      
      selectionMessage += `${buttonIndex}. ${escapeHTML(movie.title)} (${year}) ⭐${rating}\n`;
      
      if (buttonIndex % 2 === 1) {
        buttons.push([Markup.button.callback(`${buttonIndex}`, `movie_${movie.id}`)]);
      } else {
        buttons[buttons.length - 1].push(Markup.button.callback(`${buttonIndex}`, `movie_${movie.id}`));
      }
      
      buttonIndex++;
    }
    selectionMessage += "\n";
  }
  
  const topSeries = tvSeries.slice(0, 5);
  if (topSeries.length > 0) {
    selectionMessage += `📺 <b>سریال‌ها:</b>\n`;
    for (let i = 0; i < topSeries.length; i++) {
      const series = topSeries[i];
      const year = series.first_air_date ? series.first_air_date.slice(0, 4) : "نامشخص";
      const rating = series.vote_average ? series.vote_average.toFixed(1) : "N/A";
      
      selectionMessage += `${buttonIndex}. ${escapeHTML(series.name)} (${year}) ⭐${rating}\n`;
      
      if (buttonIndex % 2 === 1) {
        buttons.push([Markup.button.callback(`${buttonIndex}`, `tv_${series.id}`)]);
      } else {
        buttons[buttons.length - 1].push(Markup.button.callback(`${buttonIndex}`, `tv_${series.id}`));
      }
      
      buttonIndex++;
    }
  }
  
  await ctx.reply(selectionMessage, {
    parse_mode: "HTML",
    reply_markup: Markup.inlineKeyboard(buttons).reply_markup
  });
}

// Message handler
bot.on("message", async (ctx) => {
  try {
    if (ctx.message.text) {
      const input = ctx.message.text.trim();
      if (!input) return ctx.reply("لطفا نام فیلم یا سریال را ارسال کنید.");

      // راهنما
      if (input.startsWith('/help') || input === 'help' || input === 'راهنما') {
        const helpMessage = `🤖 <b>راهنمای استفاده از ربات</b>\n\n🔍 <b>جستجو:</b>\n• نام فیلم یا سریال بنویس\n• /movie نام فیلم (فقط فیلم)\n• /tv نام سریال (فقط سریال)\n\n🎥 <b>دانلود تریلر:</b>\n• بعد از جستجو، روی پلتفرم کلیک کن\n• دکمه "انتخاب کیفیت" رو بزن\n• از @downloaditbot برای دانلود استفاده کن\n\n☁️ <b>آپلود فایل:</b>\n• هر فایلی (عکس، ویدیو، سند) بفرست\n• خودکار به گوگل درایو آپلود میشه\n\n💡 <b>نکات:</b>\n• از /movie یا /tv برای جستجوی دقیق‌تر استفاده کن\n• تریلرها از منابع مختلف جستجو میشن\n• ترجمه‌ها توسط هوش مصنوعی انجام میشن`;
        
        await ctx.reply(helpMessage, { parse_mode: "HTML" });
        return;
      }

      if (input.startsWith('/movie ')) {
        const query = input.replace('/movie ', '').trim();
        await searchAndShowMovies(ctx, query);
        return;
      }
      
      if (input.startsWith('/tv ') || input.startsWith('/series ')) {
        const query = input.replace(/^\/(tv|series) /, '').trim();
        await searchAndShowTVSeries(ctx, query);
        return;
      }

      await ctx.reply("🔍 در حال جستجو در فیلم‌ها و سریال‌ها...");
      
      const [movies, tvSeries] = await Promise.all([
        searchMovie(input),
        searchTVSeries(input)
      ]);

      const totalResults = movies.length + tvSeries.length;
      
      if (totalResults === 0) {
        return ctx.reply("❌ هیچ فیلم یا سریالی پیدا نشد.");
      }

      if (totalResults === 1) {
        if (movies.length === 1) {
          const details = await getMovieDetails(movies[0].id);
          if (details) await showMovieDetails(ctx, details);
        } else {
          const details = await getTVSeriesDetails(tvSeries[0].id);
          if (details) await showTVSeriesDetails(ctx, details);
        }
        return;
      }

      await showCombinedSearchResults(ctx, movies, tvSeries);
      return;
    }

    // File message → upload to Google Drive
    let fileId, fileName;
    if (ctx.message.document) {
      fileId = ctx.message.document.file_id;
      fileName = ctx.message.document.file_name || `document_${Date.now()}`;
    } else if (ctx.message.photo) {
      const photo = ctx.message.photo.at(-1);
      fileId = photo.file_id;
      fileName = `photo_${photo.file_unique_id || Date.now()}.jpg`;
    } else if (ctx.message.video) {
      fileId = ctx.message.video.file_id;
      fileName = ctx.message.video.file_name || `video_${ctx.message.video.file_unique_id || Date.now()}.mp4`;
    } else if (ctx.message.audio) {
      fileId = ctx.message.audio.file_id;
      fileName = ctx.message.audio.file_name || `audio_${ctx.message.audio.file_unique_id || Date.now()}.mp3`;
    } else {
      return;
    }

    const progressMsg = await ctx.reply("⬇️ در حال دانلود فایل...");
    
    try {
      const fileLink = await ctx.telegram.getFileLink(fileId);
      const sanitizedFileName = fileName.replace(/[<>:"/\\|?*]/g, '_');
      const tempPath = path.join(__dirname, sanitizedFileName);

      await downloadFileWithProgress(ctx, fileLink.href, tempPath, progressMsg.message_id);

      await ctx.telegram.editMessageText(
        ctx.chat.id,
        progressMsg.message_id,
        null,
        "☁️ در حال آپلود به گوگل درایو..."
      );

      const uploadedFileId = await uploadFileWithProgress(ctx, tempPath, sanitizedFileName, progressMsg.message_id);

      const fileUrl = `https://drive.google.com/file/d/${uploadedFileId}/view`;
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        progressMsg.message_id,
        null,
        `✅ آپلود کامل شد!\n🔗 لینک:\n${fileUrl}`
      );

      try {
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath);
        }
      } catch (cleanupErr) {
        console.error("Cleanup error:", cleanupErr);
      }

    } catch (fileErr) {
      console.error("File processing error:", fileErr);
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        progressMsg.message_id,
        null,
        "❌ خطا در پردازش فایل"
      );
    }

  } catch (err) {
    console.error("Message handler error:", err);
    try {
      await ctx.reply("❌ خطا در پردازش درخواست");
    } catch (replyErr) {
      console.error("Reply error:", replyErr);
    }
  }
});
// Callback query handler
bot.on("callback_query", async (ctx) => {
  try {
    const data = ctx.callbackQuery.data;
    
    if (data.startsWith("movie_")) {
      const movieId = data.replace("movie_", "");
      
      await ctx.answerCbQuery("در حال بارگذاری اطلاعات فیلم...");
      
      const details = await getMovieDetails(movieId);
      if (!details) {
        await ctx.reply("❌ خطا در دریافت اطلاعات فیلم.");
        return;
      }
      
      await showMovieDetails(ctx, details);
      return;
    }
    
    if (data.startsWith("tv_")) {
      const seriesId = data.replace("tv_", "");
      
      await ctx.answerCbQuery("در حال بارگذاری اطلاعات سریال...");
      
      const details = await getTVSeriesDetails(seriesId);
      if (!details) {
        await ctx.reply("❌ خطا در دریافت اطلاعات سریال.");
        return;
      }
      
      await showTVSeriesDetails(ctx, details);
      return;
    }
    
    // انتخاب پلتفرم تریلر
    if (data.startsWith("select_")) {
      const platform = data.replace("select_", "");
      const allTrailers = ctx.session?.allTrailers;
      
      if (!allTrailers || !allTrailers[platform]) {
        await ctx.answerCbQuery("❌ لینک تریلر موجود نیست");
        return;
      }

      // ذخیره پلتفرم و لینک انتخاب شده
      ctx.session.selectedPlatform = platform;
      ctx.session.trailerUrl = allTrailers[platform];

      const platformNames = {
        youtube: "یوتیوب",
        vimeo: "ویمیو", 
        dailymotion: "دیلی موشن",
        aparat: "آپارات"
      };

      await ctx.answerCbQuery(`${platformNames[platform]} انتخاب شد`);
      
      // نمایش انتخاب کیفیت بر اساس پلتفرم
      if (platform === 'youtube' || platform === 'dailymotion') {
        await ctx.reply(
          `🎥 کیفیت مورد نظر برای ${platformNames[platform]} را انتخاب کنید:`,
          Markup.inlineKeyboard([
            [Markup.button.callback("360p", "quality_360")],
            [Markup.button.callback("480p", "quality_480")],
            [Markup.button.callback("720p", "quality_720")],
            [Markup.button.callback("1080p", "quality_1080")],
            [Markup.button.url("🎬 مشاهده مستقیم", allTrailers[platform])],
            [Markup.button.callback("🔙 برگشت به لیست", "back_to_trailers")]
          ])
        );
      } else {
        // برای ویمیو و آپارات که کیفیت مشخص نداریم
        const message = `🎥 <b>تریلر ${platformNames[platform]} آماده شد!</b>\n\n🔗 لینک: <code>${allTrailers[platform]}</code>\n\n💡 برای دانلود می‌تونی از ربات‌های دانلود استفاده کنی`;
        
        const downloadBots = {
          vimeo: "https://t.me/vimeodownloadbot",
          aparat: "https://t.me/download_it_bot"
        };

        await ctx.reply(message, {
          parse_mode: "HTML",
          reply_markup: Markup.inlineKeyboard([
            [Markup.button.url(`🎬 مشاهده مستقیم`, allTrailers[platform])],
            [Markup.button.url(`🤖 ربات دانلود`, downloadBots[platform] || "https://t.me/@download_it_bot")],
            [Markup.button.callback("📋 کپی لینک", "copy_link")],
            [Markup.button.callback("🔙 برگشت به لیست", "back_to_trailers")]
          ]).reply_markup
        });
      }
    }

    // برگشت به لیست تریلرها
    if (data === "back_to_trailers") {
      const allTrailers = ctx.session?.allTrailers;
      if (!allTrailers) {
        await ctx.answerCbQuery("❌ لیست تریلر موجود نیست");
        return;
      }

      await ctx.answerCbQuery("برگشت به لیست تریلرها");
      
      const availableTrailers = Object.entries(allTrailers).filter(([platform, url]) => url);
      let trailerMessage = "🎥 <b>تریلرهای موجود:</b>\n\n";
      const buttons = [];
      
      availableTrailers.forEach(([platform, url]) => {
        const platformEmojis = {
          youtube: "📺 یوتیوب",
          vimeo: "🎬 ویمیو", 
          dailymotion: "📹 دیلی موشن",
          aparat: "🇮🇷 آپارات"
        };
        
        trailerMessage += `${platformEmojis[platform]}: ${url}\n\n`;
        
        buttons.push([
          Markup.button.callback(`${platformEmojis[platform]} - انتخاب کیفیت`, `select_${platform}`),
          Markup.button.url(`مشاهده مستقیم`, url)
        ]);
      });

      await ctx.reply(trailerMessage, {
        parse_mode: "HTML",
        reply_markup: Markup.inlineKeyboard([
          ...buttons,
          [Markup.button.callback("📥 راهنمای دانلود", "download_help")]
        ]).reply_markup
      });
    }

    // انتخاب کیفیت
    if (data.startsWith("quality_")) {
      const quality = data.replace("quality_", "");
      const trailerUrl = ctx.session?.trailerUrl;
      const platform = ctx.session?.selectedPlatform;
      
      if (!trailerUrl) {
        await ctx.answerCbQuery("❌ لینک تریلر موجود نیست");
        return;
      }

      await ctx.answerCbQuery(`کیفیت ${quality}p انتخاب شد`);
      
      // تنظیم پارامتر کیفیت برای یوتیوب
      const qualityParams = {
        '360': '&vq=small',
        '480': '&vq=medium', 
        '720': '&vq=hd720',
        '1080': '&vq=hd1080'
      };
      
      const qualityUrl = trailerUrl + (qualityParams[quality] || '');
      const platformName = platform === 'youtube' ? 'یوتیوب' : 'دیلی موشن';
      
      const message = `🎥 <b>تریلر ${platformName} با کیفیت ${quality}p آماده شد!</b>\n\n🤖 <b>روش دانلود:</b>\n1️⃣ روی دکمه "📥 دانلود" کلیک کن\n2️⃣ لینک کپی میشه، برو به @downloaditbot\n3️⃣ لینک رو پیست کن و کیفیت ${quality}p رو انتخاب کن\n\n💡 <i>یا می‌تونی مستقیم ببینی</i>\n\n🔗 لینک: <code>${trailerUrl}</code>`;
      
      await ctx.reply(message, {
        parse_mode: "HTML",
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.url(`🎬 مشاهده ${quality}p`, qualityUrl)],
          [Markup.button.callback(`📥 دانلود ${quality}p`, `download_${quality}`)],
          [Markup.button.url("🤖 برو به @download_it_bot", "https://t.me/download_it_bot")],
          [Markup.button.callback("🔄 انتخاب کیفیت دیگر", `select_${platform}`)]
        ]).reply_markup
      });
    }

    // دانلود تریلر
    if (data.startsWith("download_")) {
      const quality = data.replace("download_", "");
      const trailerUrl = ctx.session?.trailerUrl;
      
      if (!trailerUrl) {
        await ctx.answerCbQuery("❌ لینک تریلر موجود نیست");
        return;
      }

      await ctx.answerCbQuery(`لینک کپی شد!`);
      
      const downloadMessage = `📥 <b>دانلود تریلر با کیفیت ${quality}p</b>\n\n🔗 <b>لینک کپی شده:</b>\n<code>${trailerUrl}</code>\n\n📋 <b>مراحل دانلود:</b>\n1️⃣ روی دکمه زیر کلیک کن تا @downloaditbot باز بشه\n2️⃣ لینک رو که کپی شده پیست کن\n3️⃣ کیفیت ${quality}p رو انتخاب کن\n4️⃣ منتظر بمون تا دانلود کامل بشه!\n\n💡 <i>اگه ربات جواب نداد، چند دقیقه صبر کن و دوباره امتحان کن</i>`;
      
      await ctx.reply(downloadMessage, {
        parse_mode: "HTML",
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.url("🤖 برو به @download_it_bot", "https://t.me/download_it_bot")],
          [Markup.button.callback("📋 کپی دوباره", `copy_link`)],
          [Markup.button.callback("🔙 برگشت", "back_to_trailers")]
        ]).reply_markup
      });
    }

    // کپی لینک
    if (data === "copy_link") {
      const trailerUrl = ctx.session?.trailerUrl;
      if (trailerUrl) {
        await ctx.answerCbQuery("لینک دوباره کپی شد!");
        await ctx.reply(`🔗 <b>لینک تریلر:</b>\n<code>${trailerUrl}</code>\n\n📋 روی لینک کلیک کن تا کپی بشه`, {
          parse_mode: "HTML"
        });
      } else {
        await ctx.answerCbQuery("❌ لینک موجود نیست");
      }
    }

    // راهنمای دانلود
    if (data === "download_help") {
      await ctx.answerCbQuery();
      
      const helpMessage = `📥 <b>راهنمای دانلود تریلر</b>\n\n🔢 <b>مراحل:</b>\n1️⃣ پلتفرم دلخواه رو انتخاب کن\n2️⃣ کیفیت مورد نظر رو انتخاب کن\n3️⃣ روی "📥 دانلود" کلیک کن\n4️⃣ لینک خودکار کپی میشه\n5️⃣ برو به @downloaditbot\n6️⃣ لینک رو Send کن\n7️⃣ کیفیت رو انتخاب کن\n8️⃣ منتظر دانلود بمون\n\n⚡ <b>نکات:</b>\n• اگه ربات جواب نداد، 2-3 دقیقه صبر کن\n• کیفیت 720p معمولاً بهترین انتخابه\n• فایل‌های بزرگ بیشتر طول میکشن\n\n🎥 <b>پلتفرم‌ها:</b>\n📺 یوتیوب - بهترین کیفیت\n🎬 ویمیو - کیفیت عالی\n📹 دیلی موشن - سرعت خوب\n🇮🇷 آپارات - محتوای محلی`;
      
      await ctx.reply(helpMessage, {
        parse_mode: "HTML",
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.url("🤖 برو به @download_it_bot", "https://t.me/download_it_bot")]
        ]).reply_markup
      });
    }
    
  } catch (err) {
    console.error("Callback query error:", err);
    await ctx.answerCbQuery("❌ خطا در پردازش درخواست");
  }
});

// Error handling
bot.catch((err, ctx) => {
  console.error("Bot error:", err);
  ctx.reply("❌ خطای غیرمنتظره رخ داد").catch(console.error);
});

// Launch bot
const port = process.env.PORT || 3000;

if (process.env.NODE_ENV === "production") {
  bot.launch({
    webhook: {
      domain: process.env.RENDER_EXTERNAL_URL,
      port: port,
    },
  });
  console.log(`🤖 Bot started with webhook on ${process.env.RENDER_EXTERNAL_URL}`);
} else {
  bot.launch();
  console.log("🤖 Bot started in polling mode");
}

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));

console.log("🚀 Telegram Movie Bot is running...");
