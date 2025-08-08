require("dotenv").config();
const { Telegraf, Markup } = require("telegraf");
const axios = require("axios");
const gTranslate = require("@iamtraction/google-translate"); // اصلاح این بخش

const bot = new Telegraf(process.env.BOT_TOKEN);
const TMDB_KEY = process.env.TMDB_API_KEY;
const TMDB_BASE = "https://api.themoviedb.org/3";

// جستجوی فیلم
async function searchMovie(query) {
  const res = await axios.get(`${TMDB_BASE}/search/movie`, {
    params: { api_key: TMDB_KEY, query, language: "en-US" },
  });
  return res.data.results[0] || null;
}

// جزئیات فیلم
async function getMovieDetails(id) {
  const res = await axios.get(`${TMDB_BASE}/movie/${id}`, {
    params: { api_key: TMDB_KEY, append_to_response: "videos", language: "en-US" },
  });
  return res.data;
}

// پیدا کردن تریلر
function findTrailer(details) {
  const videos = details.videos.results;
  const trailer = videos.find((v) => v.site === "YouTube" && v.type === "Trailer");
  return trailer ? `https://www.youtube.com/watch?v=${trailer.key}` : null;
}

// هندل پیام
bot.on("text", async (ctx) => {
  try {
    const query = ctx.message.text.trim();
    if (!query) return ctx.reply("لطفا نام فیلم را ارسال کنید.");

    await ctx.reply("🔍 در حال جستجو...");

    const movie = await searchMovie(query);
    if (!movie) return ctx.reply("❌ فیلمی پیدا نشد.");

    const details = await getMovieDetails(movie.id);
    const trailerUrl = findTrailer(details);

    // ترجمه خلاصه فیلم
    let overviewFa = "خلاصه موجود نیست.";
    if (details.overview) {
      try {
        const translated = await gTranslate(details.overview, { to: "fa" });
        overviewFa = translated.text;
      } catch {
        overviewFa = details.overview; // اگر ترجمه نشد انگلیسی رو نمایش بده
      }
    }

    // کپشن
    const caption = `
🎬 *${details.title}* (${details.release_date?.slice(0, 4) || "نامشخص"})
⭐ امتیاز: ${details.vote_average}/10
⏱ زمان: ${details.runtime || "ناموجود"} دقیقه
📜 خلاصه: ${overviewFa}
`;

    await ctx.replyWithPhoto(
      `https://image.tmdb.org/t/p/w500${details.poster_path}`,
      { caption, parse_mode: "Markdown" }
    );

    // دکمه‌های کیفیت تریلر
    if (trailerUrl) {
      await ctx.reply(
        "کیفیت مورد نظر برای تریلر رو انتخاب کن:",
        Markup.inlineKeyboard([
          [Markup.button.callback("360p", "quality_360")],
          [Markup.button.callback("480p", "quality_480")],
          [Markup.button.callback("720p", "quality_720")],
          [Markup.button.callback("1080p", "quality_1080")],
        ])
      );
      ctx.session = ctx.session || {};
      ctx.session.trailerUrl = trailerUrl;
    } else {
      ctx.reply("🚫 تریلر موجود نیست.");
    }
  } catch (err) {
    console.error(err);
    ctx.reply("❌ خطا در پردازش درخواست");
  }
});

// جلوگیری از ارور Render (باز کردن پورت)
bot.launch({
  webhook: {
    domain: process.env.WEBHOOK_URL || undefined,
    port: process.env.PORT || 3000,
  },
});

console.log("🤖 Bot started");