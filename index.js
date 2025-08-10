require("dotenv").config();
const { Telegraf, Markup } = require("telegraf");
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
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength) + "...";
}

// TMDB Movie Functions
async function searchMovie(query) {
  const res = await axios.get(`${TMDB_BASE}/search/movie`, {
    params: { api_key: TMDB_KEY, query, language: "en-US" },
  });
  return res.data.results[0] || null;
}

async function getMovieDetails(id) {
  const res = await axios.get(`${TMDB_BASE}/movie/${id}`, {
    params: {
      api_key: TMDB_KEY,
      append_to_response: "videos,similar,reviews",
      language: "en-US",
    },
  });
  return res.data;
}

function findTrailer(details) {
  const videos = details.videos.results;
  const trailer = videos.find((v) => v.site === "YouTube" && v.type === "Trailer");
  return trailer ? `https://www.youtube.com/watch?v=${trailer.key}` : null;
}

// File download with progress
async function downloadFileWithProgress(ctx, fileUrl, destPath, progressMsgId) {
  return new Promise((resolve, reject) => {
    axios({
      url: fileUrl,
      method: "GET",
      responseType: "stream",
    })
      .then((response) => {
        const totalLength = response.headers["content-length"];
        let downloadedLength = 0;
        let lastPercent = 0;

        const writer = fs.createWriteStream(destPath);

        response.data.on("data", (chunk) => {
          downloadedLength += chunk.length;
          const percent = Math.floor((downloadedLength / totalLength) * 100);
          if (percent !== lastPercent && percent % 10 === 0) {
            lastPercent = percent;
            ctx.telegram.editMessageText(
              ctx.chat.id,
              progressMsgId,
              null,
              `⬇️ دانلود فایل: ${percent}%`
            );
          }
        });

        response.data.pipe(writer);

        writer.on("finish", () => resolve());
        writer.on("error", (err) => reject(err));
      })
      .catch(reject);
  });
}

// File upload with progress to Google Drive
async function uploadFileWithProgress(ctx, filePath, fileName, progressMsgId) {
  return new Promise(async (resolve, reject) => {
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
          );
        }
      }),
    };

    try {
      const res = await drive.files.create({
        requestBody: { name: fileName },
        media,
        fields: "id",
      });

      await drive.permissions.create({
        fileId: res.data.id,
        requestBody: {
          role: "reader",
          type: "anyone",
        },
      });

      resolve(res.data.id);
    } catch (err) {
      reject(err);
    }
  });
}

// Message handler
bot.on("message", async (ctx) => {
  try {
    // Text message → search movie
    if (ctx.message.text) {
      const query = ctx.message.text.trim();
      if (!query) return ctx.reply("لطفا نام فیلم را ارسال کنید.");

      await ctx.reply("🔍 در حال جستجو...");

      const movie = await searchMovie(query);
      if (!movie) return ctx.reply("❌ فیلمی پیدا نشد.");

      const details = await getMovieDetails(movie.id);
      const trailerUrl = findTrailer(details);

      // ترجمه خلاصه
      let overviewFa = "خلاصه موجود نیست.";
      if (details.overview) {
        try {
          const translated = await gTranslate(details.overview, { to: "fa" });
          overviewFa = translated.text;
        } catch {
          overviewFa = details.overview;
        }
      }

      // ژانرها
      const genresText = details.genres && details.genres.length > 0
        ? details.genres.map(g => escapeHTML(g.name)).join(" | ")
        : "نامشخص";

      // فیلم‌های مشابه (3 تا)
      const similarMovies = details.similar?.results?.slice(0, 3) || [];
      let similarText = "";
      if (similarMovies.length > 0) {
        similarText = "\n\n🎬 فیلم‌های مشابه:\n";
        similarText += similarMovies
          .map(m => `• ${escapeHTML(m.title)} (${escapeHTML(m.release_date?.slice(0,4) || "نامشخص")})`)
          .join("\n");
      } else {
        similarText = "\n\n🎬 فیلم مشابه یافت نشد.";
      }

      // نقدها (2 تا)
      const reviews = details.reviews?.results?.slice(0, 2) || [];
      let reviewsText = "\n\n📝 نقدها:\n";
      if (reviews.length === 0) {
        reviewsText += "نقدی موجود نیست.";
      } else {
        for (const review of reviews) {
          let content = truncateText(review.content, 300);
          let translatedReview = "";
          try {
            const tr = await gTranslate(content, { to: "fa" });
            translatedReview = truncateText(tr.text, 300);
          } catch {
            translatedReview = content;
          }
          reviewsText += `\n*${escapeMarkdownV2(review.author)}*\n${escapeMarkdownV2(content)}\n\n${escapeMarkdownV2(translatedReview)}\n`;
        }
      }

      // ساخت کپشن
      let caption = `
🎬 <b>${escapeHTML(details.title)}</b> (${escapeHTML(details.release_date?.slice(0, 4) || "نامشخص")})
⭐ امتیاز: ${escapeHTML(details.vote_average?.toString() || "ناموجود")}/10
⏱ زمان: ${escapeHTML(details.runtime?.toString() || "ناموجود")} دقیقه
🏷 ژانر: ${genresText}

📜 خلاصه اصلی:
${escapeHTML(truncateText(details.overview || "موجود نیست."))}

📜 خلاصه ترجمه شده:
${escapeHTML(truncateText(overviewFa))}
${similarText}
${reviewsText}
`;

      // کوتاه کردن کپشن اگر خیلی طولانی شد (حدود 1000 کاراکتر)
      if (caption.length > 1000) {
        caption = caption.slice(0, 1000) + "\n\n(متن کوتاه شده)";
      }

      await ctx.replyWithPhoto(
        `https://image.tmdb.org/t/p/w500${details.poster_path}`,
        { caption, parse_mode: "HTML" }
      );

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
      return;
    }

    // File message → upload to Google Drive
    let fileId, fileName;
    if (ctx.message.document) {
      fileId = ctx.message.document.file_id;
      fileName = ctx.message.document.file_name;
    } else if (ctx.message.photo) {
      const photo = ctx.message.photo.at(-1);
      fileId = photo.file_id;
      fileName = `photo_${photo.file_unique_id}.jpg`;
    } else if (ctx.message.video) {
      fileId = ctx.message.video.file_id;
      fileName = ctx.message.video.file_name || `video_${ctx.message.video.file_unique_id}.mp4`;
    } else {
      return;
    }

    const progressMsg = await ctx.reply("⬇️ در حال دانلود فایل...");
    const fileLink = await ctx.telegram.getFileLink(fileId);
    const tempPath = path.join(__dirname, fileName);

    await downloadFileWithProgress(ctx, fileLink.href, tempPath, progressMsg.message_id);

    await ctx.telegram.editMessageText(
      ctx.chat.id,
      progressMsg.message_id,
      null,
      "☁️ در حال آپلود به گوگل درایو..."
    );

    const uploadedFileId = await uploadFileWithProgress(ctx, tempPath, fileName, progressMsg.message_id);

    const fileUrl = `https://drive.google.com/file/d/${uploadedFileId}/view`;
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      progressMsg.message_id,
      null,
      `✅ آپلود کامل شد!\n🔗 لینک:\n${fileUrl}`
    );

    fs.unlinkSync(tempPath);
  } catch (err) {
    console.error(err);
    ctx.reply("❌ خطا در پردازش درخواست");
  }
});

// Launch bot with webhook only
const port = process.env.PORT || 3000;
bot.launch({
  webhook: {
    domain: process.env.RENDER_EXTERNAL_URL,
    port: port,
  },
});
console.log(`🤖 Bot started with webhook on ${process.env.RENDER_EXTERNAL_URL}`);

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));