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
  if (!text || text.length <= maxLength) return text;
  return text.slice(0, maxLength) + "...";
}

// TMDB Movie Functions
async function searchMovie(query) {
  try {
    const res = await axios.get(`${TMDB_BASE}/search/movie`, {
      params: { api_key: TMDB_KEY, query, language: "en-US" },
    });
    return res.data.results[0] || null;
  } catch (error) {
    console.error("Search movie error:", error);
    return null;
  }
}

async function getMovieDetails(id) {
  try {
    const res = await axios.get(`${TMDB_BASE}/movie/${id}`, {
      params: {
        api_key: TMDB_KEY,
        append_to_response: "videos,similar,reviews",
        language: "en-US",
      },
    });
    return res.data;
  } catch (error) {
    console.error("Get movie details error:", error);
    return null;
  }
}

function findTrailer(details) {
  if (!details || !details.videos || !details.videos.results) return null;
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
      timeout: 300000, // 5 minutes timeout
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

// File upload with progress to Google Drive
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
      if (!details) return ctx.reply("❌ خطا در دریافت اطلاعات فیلم.");

      const trailerUrl = findTrailer(details);

      // ترجمه خلاصه
      let overviewFa = "خلاصه موجود نیست.";
      if (details.overview) {
        try {
          const translated = await gTranslate(details.overview, { to: "fa" });
          overviewFa = translated.text || details.overview;
        } catch (err) {
          console.error("Translation error:", err);
          overviewFa = details.overview;
        }
      }

      // ژانرها
      const genresText = details.genres && details.genres.length > 0
        ? details.genres.map(g => escapeHTML(g.name || "")).join(" | ")
        : "نامشخص";

      // فیلم‌های مشابه (3 تا)
      const similarMovies = details.similar?.results?.slice(0, 3) || [];
      let similarText = "";
      if (similarMovies.length > 0) {
        similarText = "\n\n🎬 فیلم‌های مشابه:\n";
        similarText += similarMovies
          .map(m => `• ${escapeHTML(m.title || "")} (${escapeHTML(m.release_date?.slice(0,4) || "نامشخص")})`)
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
          try {
            let content = truncateText(review.content || "", 300);
            let translatedReview = "";
            if (content) {
              try {
                const tr = await gTranslate(content, { to: "fa" });
                translatedReview = truncateText(tr.text || content, 300);
              } catch (translateErr) {
                console.error("Review translation error:", translateErr);
                translatedReview = content;
              }
            }
            reviewsText += `\n<b>${escapeHTML(review.author || "ناشناس")}</b>\n${escapeHTML(content)}\n\n${escapeHTML(translatedReview)}\n`;
          } catch (reviewErr) {
            console.error("Review processing error:", reviewErr);
          }
        }
      }

      // ساخت کپشن
      let caption = `
🎬 <b>${escapeHTML(details.title || "نامشخص")}</b> (${escapeHTML(details.release_date?.slice(0, 4) || "نامشخص")})
⭐ امتیاز: ${escapeHTML(details.vote_average?.toString() || "ناموجود")}/10
⏱ زمان: ${escapeHTML(details.runtime?.toString() || "ناموجود")} دقیقه
🏷 ژانر: ${genresText}

📜 خلاصه اصلی:
${escapeHTML(truncateText(details.overview || "موجود نیست."))}

📜 خلاصه ترجمه شده:
${escapeHTML(truncateText(overviewFa))}
${similarText}
${reviewsText}
`.trim();

      // کوتاه کردن کپشن اگر خیلی طولانی شد (حدود 1000 کاراکتر)
      if (caption.length > 1000) {
        caption = caption.slice(0, 1000) + "\n\n(متن کوتاه شده)";
      }

      // ارسال عکس فیلم
      const posterUrl = details.poster_path 
        ? `https://image.tmdb.org/t/p/w500${details.poster_path}`
        : null;

      if (posterUrl) {
        await ctx.replyWithPhoto(posterUrl, { caption, parse_mode: "HTML" });
      } else {
        await ctx.reply(caption, { parse_mode: "HTML" });
      }

      // تریلر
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
        // Note: Session handling needs telegraf-session-local or similar middleware
        // ctx.session = ctx.session || {};
        // ctx.session.trailerUrl = trailerUrl;
      } else {
        await ctx.reply("🚫 تریلر موجود نیست.");
      }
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
      return; // Unsupported file type
    }

    const progressMsg = await ctx.reply("⬇️ در حال دانلود فایل...");
    
    try {
      const fileLink = await ctx.telegram.getFileLink(fileId);
      const sanitizedFileName = fileName.replace(/[<>:"/\\|?*]/g, '_'); // Sanitize filename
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

      // پاک کردن فایل موقت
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

// Callback query handler for trailer quality selection
bot.on("callback_query", async (ctx) => {
  try {
    const quality = ctx.callbackQuery.data;
    if (quality.startsWith("quality_")) {
      // Note: This requires session middleware to work properly
      // For now, just acknowledge the callback
      await ctx.answerCbQuery(`انتخاب شد: ${quality.replace("quality_", "")}p`);
      
      // You would need to implement video download/conversion here
      await ctx.reply("🚧 قابلیت دانلود تریلر در حال توسعه است.");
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

// Launch bot with webhook
const port = process.env.PORT || 3000;

if (process.env.NODE_ENV === "production") {
  // Production mode with webhook
  bot.launch({
    webhook: {
      domain: process.env.RENDER_EXTERNAL_URL,
      port: port,
    },
  });
  console.log(`🤖 Bot started with webhook on ${process.env.RENDER_EXTERNAL_URL}`);
} else {
  // Development mode with polling
  bot.launch();
  console.log("🤖 Bot started in polling mode");
}

// Graceful shutdown
process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));

console.log("🚀 Telegram Movie Bot is running...");