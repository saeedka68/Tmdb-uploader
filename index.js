require("dotenv").config();
const { Telegraf, Markup } = require("telegraf");
const { google } = require("googleapis");
const fs = require("fs");
const axios = require("axios");
const path = require("path");
const http = require("http");
const translate = require("@iamtraction/google-translate").default;

const bot = new Telegraf(process.env.BOT_TOKEN);
const MY_TELEGRAM_ID = parseInt(process.env.MY_TELEGRAM_ID);

const credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS);
const token = JSON.parse(process.env.GOOGLE_TOKEN);
const auth = new google.auth.OAuth2(
  credentials.installed.client_id,
  credentials.installed.client_secret,
  credentials.installed.redirect_uris[0]
);
auth.setCredentials(token);
const drive = google.drive({ version: "v3", auth });

const TMDB_KEY = process.env.TMDB_API_KEY;
const TMDB_BASE = "https://api.themoviedb.org/3";

const userTrailerLinks = {}; // ذخیره لینک تریلر برای هر کاربر

// دسترسی فقط به کاربر خاص
bot.use((ctx, next) => {
  if (ctx.from.id !== MY_TELEGRAM_ID) {
    return ctx.reply("❌ دسترسی غیرمجاز");
  }
  return next();
});

// توابع کمکی TMDB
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
      append_to_response: "videos,credits,release_dates",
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

// توابع ترجمه با @iamtraction/google-translate
async function translateText(text, target = "fa") {
  if (!text) return "";
  try {
    const res = await translate(text, { to: target });
    return res.text;
  } catch {
    return text; // اگر ترجمه نشد متن اصلی را برگردان
  }
}

// دانلود فایل با نمایش پیشرفت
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
            ctx.telegram.editMessageText(ctx.chat.id, progressMsgId, null, `⬇️ دانلود فایل: ${percent}%`);
          }
        });

        response.data.pipe(writer);

        writer.on("finish", () => resolve());
        writer.on("error", (err) => reject(err));
      })
      .catch(reject);
  });
}

// آپلود فایل با نمایش پیشرفت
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
          ctx.telegram.editMessageText(ctx.chat.id, progressMsgId, null, `☁️ آپلود فایل: ${percent}%`);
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

// هندلر کلی پیام‌ها
bot.on("message", async (ctx) => {
  try {
    // اول بررسی کنیم پیام فایل است یا عکس یا ویدئو و ...
    if (ctx.message.document || ctx.message.photo || ctx.message.video || ctx.message.audio || ctx.message.voice || ctx.message.video_note) {
      // آپلود فایل به گوگل درایو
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
      } else if (ctx.message.audio) {
        fileId = ctx.message.audio.file_id;
        fileName = ctx.message.audio.file_name || `audio_${ctx.message.audio.file_unique_id}.mp3`;
      } else if (ctx.message.voice) {
        fileId = ctx.message.voice.file_id;
        fileName = `voice_${ctx.message.voice.file_unique_id}.ogg`;
      } else if (ctx.message.video_note) {
        fileId = ctx.message.video_note.file_id;
        fileName = `video_note_${ctx.message.video_note.file_unique_id}.mp4`;
      }

      const progressMsg = await ctx.reply("⬇️ در حال دانلود فایل...");

      const fileLink = await ctx.telegram.getFileLink(fileId);
      const tempPath = path.join(__dirname, fileName);

      await downloadFileWithProgress(ctx, fileLink.href, tempPath, progressMsg.message_id);

      await ctx.telegram.editMessageText(ctx.chat.id, progressMsg.message_id, null, "☁️ در حال آپلود به گوگل درایو...");

      const uploadedFileId = await uploadFileWithProgress(ctx, tempPath, fileName, progressMsg.message_id);

      const fileUrl = `https://drive.google.com/file/d/${uploadedFileId}/view`;
      await ctx.telegram.editMessageText(ctx.chat.id, progressMsg.message_id, null, `✅ آپلود کامل شد!\n🔗 لینک:\n${fileUrl}`);

      fs.unlinkSync(tempPath);
      return; // پایان این هندلر برای فایل
    }

    // اگر پیام متنی بود و شامل لینک یوتیوب نیست، فرض کن اسم فیلمه
    if (ctx.message.text) {
      const query = ctx.message.text.trim();

      // بررسی اینکه لینک یوتیوب نیست (می‌تونی regex بزنی برای اطمینان)
      const youtubeRegex = /^(https?:\/\/)?(www\.)?(youtube\.com|youtu\.be)\//;
      if (youtubeRegex.test(query)) {
        return ctx.reply("❌ لطفا فقط نام فیلم ارسال کنید، لینک یوتیوب پشتیبانی نمی‌شود.");
      }

      await ctx.reply("🔍 در حال جستجو...");

      const movie = await searchMovie(query);
      if (!movie) return ctx.reply("❌ فیلمی پیدا نشد.");

      const details = await getMovieDetails(movie.id);
      const trailerUrl = findTrailer(details);

      // ترجمه بخش‌های مختلف
      const translatedTitle = await translateText(details.title);
      const translatedOverview = await translateText(details.overview);
      const translatedGenres = details.genres.length > 0
        ? await Promise.all(details.genres.map(async (g) => await translateText(g.name)))
        : [];

      const translatedCountries = details.production_countries.length > 0
        ? await Promise.all(details.production_countries.map(async (c) => await translateText(c.name)))
        : [];

      const translatedLanguages = details.spoken_languages.length > 0
        ? await Promise.all(details.spoken_languages.map(async (l) => await translateText(l.english_name)))
        : [];

      const translatedCompanies = details.production_companies.length > 0
        ? await Promise.all(details.production_companies.map(async (c) => await translateText(c.name)))
        : [];

      // ساخت کپشن کامل
      let caption = `🎬 *${translatedTitle}* (${details.release_date?.slice(0, 4) || "نامشخص"})\n`;
      caption += `⭐ امتیاز: ${details.vote_average}/10 (${details.vote_count} رای)\n`;
      caption += `⏱ زمان: ${details.runtime || "ناموجود"} دقیقه\n`;

      if (translatedGenres.length)
        caption += `🎭 ژانر: ${translatedGenres.join(", ")}\n`;

      if (translatedCountries.length)
        caption += `🏳️ کشورها: ${translatedCountries.join(", ")}\n`;

      if (translatedLanguages.length)
        caption += `🗣 زبان‌ها: ${translatedLanguages.join(", ")}\n`;

      caption += `📜 خلاصه: ${translatedOverview || "ناموجود"}\n`;

      if (translatedCompanies.length)
        caption += `🏢 شرکت‌های تولید: ${translatedCompanies.join(", ")}\n`;

      if (trailerUrl) userTrailerLinks[ctx.from.id] = trailerUrl;

      await ctx.replyWithPhoto(
        `https://image.tmdb.org/t/p/w500${details.poster_path}`,
        { caption, parse_mode: "Markdown" }
      );

      if (!trailerUrl) {
        return ctx.reply("🚫 تریلر موجود نیست.");
      }

      return ctx.reply(
        "کیفیت مورد نظر برای تریلر رو انتخاب کن:",
        Markup.inlineKeyboard([
          [Markup.button.callback("360p", "quality_360")],
          [Markup.button.callback("480p", "quality_480")],
          [Markup.button.callback("720p", "quality_720")],
          [Markup.button.callback("1080p", "quality_1080")],
        ])
      );
    }
  } catch (err) {
    console.error(err);
    ctx.reply("❌ خطا در پردازش درخواست");
  }
});

// دانلود و ارسال تریلر با yt-dlp
const youtubedl = require("yt-dlp-exec");
const tmpDir = path.join(__dirname, "tmp");
if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir);

bot.action(/quality_(\d+)/, async (ctx) => {
  const quality = ctx.match[1];
  const trailerUrl = userTrailerLinks[ctx.from.id];

  if (!trailerUrl) {
    return ctx.reply("🚫 ابتدا نام فیلم را ارسال کنید.");
  }

  await ctx.reply(`⬇️ در حال دانلود تریلر با کیفیت ${quality}p ...`);

  const tmpFile = path.join(tmpDir, `trailer_${ctx.from.id}.mp4`);

  try {
    await youtubedl(trailerUrl, {
      output: tmpFile,
      format: `bestvideo[height<=${quality}]+bestaudio/best[height<=${quality}]`,
      quiet: true,
    });

    await ctx.replyWithVideo({ source: tmpFile }, { caption: `🎥 تریلر (${quality}p)` });
  } catch (err) {
    console.error(err);
    await ctx.reply("❌ دانلود تریلر با مشکل مواجه شد.");
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

// حذف فایل‌های موقتی قدیمی (اختیاری)
setInterval(() => {
  if (fs.existsSync(tmpDir)) {
    fs.readdirSync(tmpDir).forEach((file) => {
      const filePath = path.join(tmpDir, file);
      const stats = fs.statSync(filePath);
      if (Date.now() - stats.mtimeMs > 60 * 60 * 1000) {
        fs.unlinkSync(filePath);
      }
    });
  }
}, 60 * 60 * 1000);

// حذف وب‌هوک اگر از polling استفاده می‌کنی
(async () => {
  try {
    await bot.telegram.deleteWebhook();
    await bot.launch();
    console.log("🤖 Bot launched with polling");
  } catch (err) {
    console.error("❌ Bot failed to launch:", err);
  }
})();

// سرور ساده برای keep-alive در رندر یا هر سرویس
const port = process.env.PORT || 3000;
http
  .createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Bot is running\n");
  })
  .listen(port);
console.log(`🌐 Keep-alive server is running on port ${port}`);