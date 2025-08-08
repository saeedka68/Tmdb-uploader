require('dotenv').config();
const { Telegraf } = require('telegraf');
const { CronJob } = require('cron');
const { default: translate } = require('@iamtraction/google-translate'); // <-- اینجا تغییر داده شد
const jalaali = require('jalaali-js');
const http = require('http');
const axios = require('axios');

const bot = new Telegraf(process.env.BOT_TOKEN);
const CHAT_ID = process.env.CHATID;
const PORT = process.env.PORT || 3000;

let job = null;

// جمله انگیزشی
async function getMotivationalQuote() {
  try {
    const res = await axios.get('https://zenquotes.io/api/random');
    return res.data[0].q + ' — ' + res.data[0].a;
  } catch {
    return 'Believe in yourself!';
  }
}

// وضعیت آب‌وهوا فعلی
async function getWeather() {
  try {
    const res = await axios.get('https://api.openweathermap.org/data/2.5/weather', {
      params: {
        q: 'Shahr-e Kord,IR',
        units: 'metric',
        lang: 'fa',
        appid: '712c5aec2ec9840bf8ac4314f67e9b1e',
      },
    });

    const data = res.data;
    const temp = data.main.temp;
    const desc = data.weather[0].description;
    const city = data.name;

    return `🌤 وضعیت فعلی در ${city}:\nدمـا: ${temp}°C\nوضـعیت: ${desc}`;
  } catch (err) {
    console.error('❌ خطا در دریافت وضعیت هوا:', err.response?.data || err.message);
    return '❌ خطا در دریافت وضعیت هوا';
  }
}

// پیش‌بینی ۳ روز آینده
async function getForecastWeather() {
  try {
    const res = await axios.get('https://api.openweathermap.org/data/2.5/forecast', {
      params: {
        q: 'Shahr-e Kord,IR',
        units: 'metric',
        lang: 'fa',
        cnt: 24,
        appid: '712c5aec2ec9840bf8ac4314f67e9b1e',
      },
    });

    const forecastData = res.data.list;
    const daily = {};

    for (const entry of forecastData) {
      const date = entry.dt_txt.split(' ')[0];
      if (!daily[date]) {
        daily[date] = { temps: [], descs: [] };
      }
      daily[date].temps.push(entry.main.temp);
      daily[date].descs.push(entry.weather[0].description);
    }

    const forecastList = Object.entries(daily).slice(0, 3).map(([date, data]) => {
      const avgTemp = (data.temps.reduce((a, b) => a + b, 0) / data.temps.length).toFixed(1);
      const mainDesc = mostFrequent(data.descs);
      const [y, m, d] = date.split('-').map(Number);
      const j = jalaali.toJalaali(y, m, d);
      const weekdays = ['یکشنبه','دوشنبه','سه‌شنبه','چهارشنبه','پنج‌شنبه','جمعه','شنبه'];
      const dayName = weekdays[new Date(date).getDay()];
      return `🔸 ${dayName}، ${j.jd} ${['','فروردین','اردیبهشت','خرداد','تیر','مرداد','شهریور','مهر','آبان','آذر','دی','بهمن','اسفند'][j.jm]}: ${avgTemp}°C، ${mainDesc}`;
    });

    return `📅 پیش‌بینی ۳ روز آینده:\n${forecastList.join('\n\n')}`;
  } catch (err) {
    console.error('❌ خطا در دریافت پیش‌بینی هوا:', err.response?.data || err.message);
    return '❌ خطا در دریافت پیش‌بینی هوا';
  }
}

function mostFrequent(arr) {
  return arr.sort((a,b) =>
    arr.filter(v => v===a).length - arr.filter(v => v===b).length
  ).pop();
}

// ارسال پیام روزانه
async function sendDailyMessage() {
  const now = new Date();
  const { jy, jm, jd } = jalaali.toJalaali(now);
  const weekdays = ['یکشنبه','دوشنبه','سه‌شنبه','چهارشنبه','پنج‌شنبه','جمعه','شنبه'];
  const persianMonths = ['','فروردین','اردیبهشت','خرداد','تیر','مرداد','شهریور','مهر','آبان','آذر','دی','بهمن','اسفند'];

  const weekdayFa = weekdays[now.getDay()];
  const monthFa = persianMonths[jm];
  const todayJalali = `${weekdayFa}، ${jd} ${monthFa} ${jy}`;
  const todayGregorian = now.toLocaleDateString('en-GB', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
  });

  const greetingText = `🌅 با سلام، واحد شبکه، سَروَر تمام واحدا روز خوبی براتون آرزومنده، واحد شبکه، واحد برتر\n\n📅 امروز: ${todayJalali} (${todayGregorian})`;

  const quoteEn = await getMotivationalQuote();
  let quoteFa = '';
  try {
    const translated = await translate(quoteEn, { to: 'fa' });
    quoteFa = translated.text;
  } catch {
    quoteFa = 'باور داشته باش که می‌تونی موفق بشی!';
  }

  const weather = await getWeather();
  const forecast = await getForecastWeather();

  const finalMessage = `${greetingText}\n\n💬 پیام عن‌گیزشی امروز 😘:\n${quoteEn}\n\n📌 ترجمه:\n${quoteFa}\n\n${weather}\n\n${forecast}`;

  try {
    await bot.telegram.sendMessage(CHAT_ID, finalMessage, { parse_mode: 'Markdown' });
    console.log('✅ پیام صبحگاهی ارسال شد');
  } catch (err) {
    console.error('❌ خطا در ارسال پیام:', err);
  }
}

// کرون‌جاب
function createJob() {
  return new CronJob('0 3 * * *', () => {
    console.log('🔔 CronJob triggered at:', new Date().toLocaleString('fa-IR'));
    sendDailyMessage();
  }, null, false, 'Asia/Tehran');
}

// start/stop
bot.command('start', async (ctx) => {
  await ctx.reply('✅ پیام صبحگاهی فعال شد.');
  if (!job) job = createJob();
  if (!job.running) job.start();
  sendDailyMessage();
});

bot.command('stop', async (ctx) => {
  if (job && job.running) {
    job.stop();
    await ctx.reply('⛔️ پیام صبحگاهی متوقف شد.');
  } else {
    await ctx.reply('⏹ پیام صبحگاهی قبلاً متوقف شده.');
  }
});

// now
bot.hears('now', async (ctx) => {
  if (ctx.chat.type !== 'private') return;

  const quoteEn = await getMotivationalQuote();
  let quoteFa = '';
  try {
    const translated = await translate(quoteEn, { to: 'fa' });
    quoteFa = translated.text;
  } catch {
    quoteFa = 'باور داشته باش که می‌تونی موفق بشی!';
  }
  const weather = await getWeather();
  const forecast = await getForecastWeather();

  const now = new Date();
  const { jy, jm, jd } = jalaali.toJalaali(now);
  const weekdays = ['یکشنبه','دوشنبه','سه‌شنبه','چهارشنبه','پنج‌شنبه','جمعه','شنبه'];
  const persianMonths = ['','فروردین','اردیبهشت','خرداد','تیر','مرداد','شهریور','مهر','آبان','آذر','دی','بهمن','اسفند'];

  const todayJalali = `${weekdays[now.getDay()]}، ${jd} ${persianMonths[jm]} ${jy}`;
  const todayGregorian = now.toLocaleDateString('en-GB', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
  });

  const message = `📅 ${todayJalali} (${todayGregorian})\n\n💬 پیام عن‌گیزشی:\n${quoteEn}\n\n📌 ترجمه:\n${quoteFa}\n\n${weather}\n\n${forecast}`;

  await ctx.reply(message, { parse_mode: 'Markdown' });
});

bot.hears(/^پیام روز$/, async (ctx) => {
  await ctx.reply('همه واحدا بجز شبکه عنن 💩');
});

// Webhook سرور
const secretPath = `/telegraf/${bot.token}`;
const server = http.createServer((req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Bot is running\n');
  } else if (req.url === secretPath && req.method === 'POST') {
    bot.webhookCallback(secretPath)(req, res);
  } else {
    res.writeHead(404);
    res.end();
  }
});

server.listen(PORT, async () => {
  console.log(`🌐 Server is running on port ${PORT}`);
  await bot.telegram.setWebhook(`${process.env.RENDER_EXTERNAL_URL}${secretPath}`);
  console.log('🤖 Bot webhook set and ready.');
});