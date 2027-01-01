/*
 * Бэкенд студии «Море красок» — Cloudflare Worker.
 *
 * Живёт вне России, поэтому достаёт и Telegram, и МАКС. Из Яндекс Облака
 * Telegram недоступен: соединение режется по имени домена в TLS-рукопожатии
 * (по «голому» IP связь есть, по имени — таймаут). Отсюда переезд.
 *
 * Маршруты:
 *   GET  /schedule.json  — график работы для сайта (публично, с CORS)
 *   GET  /slots          — свободные окна под услугу на день
 *   GET  /busy           — занятое время дня: только часы, без имён и телефонов
 *   POST /book           — запись на время; без времени — просьба перезвонить
 *   POST /tg             — вебхук Telegram, бот мастера
 *   POST /tgc            — вебхук Telegram, бот для клиентов
 *   GET  /planer         — планер дня для мастера, по отдельному ключу
 *   POST /max            — вебхук МАКС
 *   GET  /calendar.ics   — подписка на календарь телефона, по отдельному ключу
 *   GET  /diag           — проверка связи и настроек
 *   GET  /setup          — разовая привязка вебхуков, требует ADMIN_KEY
 *
 * Хранилище: база D1 (привязка DB).
 *   open_months  — месяцы, за которые график опубликован
 *   off_days     — выходные, по строке на день
 *   bookings     — записи клиентов: день, время, услуга, имя, телефон, пометка
 *   notes        — блокнот мастера
 *   settings     — служебное, в том числе чат мастера в МАКСе
 *
 * Персональные данные лежат только в bookings и наружу не отдаются:
 * публичный /busy показывает лишь занятые часы. Имя и телефон видит
 * только мастер в мессенджере.
 *
 * Секреты (задаются в Cloudflare, в коде их нет):
 *   TG_TOKEN, TG_ADMIN_ID, TG_CLIENT_TOKEN, MAX_TOKEN, MAX_ADMIN_ID, ADMIN_KEY
 */

const SITE = 'https://more-krasok.ru';
const SELF_URL = 'https://mk-bot.more-krasok-bot.workers.dev';
const MAX_API = 'https://botapi.max.ru';
const PHONE = '+7 950 207-43-02';
const NL = String.fromCharCode(10); // перенос строки, устойчивый к правкам файла

const MONTHS = [
  'Январь',
  'Февраль',
  'Март',
  'Апрель',
  'Май',
  'Июнь',
  'Июль',
  'Август',
  'Сентябрь',
  'Октябрь',
  'Ноябрь',
  'Декабрь',
];
const MGEN = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря',
];

// ---------- график ----------

/* Хранилище — D1, а не KV, и это принципиально.
KV кэширует чтение примерно на минуту: бот читал устаревшую копию графика,
дописывал в неё день и сохранял обратно, затирая предыдущие нажатия. Мастер
видел, что календарь не меняется, а часть отметок пропадала. В D1 чтение
сразу видит запись, поэтому такой потери быть не может. */

async function loadSchedule(env) {
  /* Оба запроса одной посылкой: раздельно это два обращения к базе и вдвое
     больше задержки. В МАКСе из-за неё кнопки не успевали ответить вовремя. */
  const [open, days] = await env.DB.batch([
    env.DB.prepare('SELECT ym FROM open_months'),
    env.DB.prepare('SELECT ym, day FROM off_days ORDER BY day'),
  ]);
  const off = {};
  for (const r of open.results) off[r.ym] = [];
  for (const r of days.results) {
    if (!off[r.ym]) off[r.ym] = [];
    off[r.ym].push(r.day);
  }
  return { off: off };
}

async function isMonthOpen(env, ym) {
  const r = await env.DB.prepare('SELECT 1 FROM open_months WHERE ym = ?').bind(ym).first();
  return !!r;
}

async function getSetting(env, k) {
  const r = await env.DB.prepare('SELECT v FROM settings WHERE k = ?').bind(k).first();
  return r ? r.v : null;
}

async function setSetting(env, k, v) {
  await env.DB.prepare(
    'INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
  )
    .bind(k, String(v))
    .run();
}

function ym(y, m) {
  return y + '-' + String(m + 1).padStart(2, '0');
}

/* Раскладка месяца: недели по 7 ячеек, понедельник первый.
Возвращает сетку чисел, где 0 — пустая клетка до начала или после конца месяца. */
function monthGrid(y, m) {
  const first = (new Date(Date.UTC(y, m, 1)).getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const cells = [];
  for (let i = 0; i < first; i++) cells.push(0);
  for (let d = 1; d <= days; d++) cells.push(d);
  while (cells.length % 7) cells.push(0);
  const rows = [];
  for (let i = 0; i < cells.length; i += 7) rows.push(cells.slice(i, i + 7));
  return rows;
}

function monthText(sched, y, m) {
  const key = ym(y, m);
  const off = sched.off[key];
  const head = MONTHS[m] + ' ' + y;
  if (!off) {
    return (
      head +
      '\n\nМесяц закрыт — на сайте написано, что график ещё не готов.\n' +
      'Нажмите «месяц закрыт», чтобы открыть его, потом отметьте выходные.'
    );
  }
  const days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return (
    head +
    '\n\nВыходные: ' +
    (off.length ? off.join(', ') : 'пока нет') +
    '\nРабочих дней: ' +
    (days - off.length) +
    '\n\nНажмите дату, чтобы поменять день. × — выходной.\nПн   Вт   Ср   Чт   Пт   Сб   Вс'
  );
}

/* Одна раскладка кнопок для обоих мессенджеров: у них разный формат,
но одинаковая логика, поэтому строим нейтральный массив и переводим ниже. */
function calendarButtons(sched, y, m) {
  const key = ym(y, m);
  const off = new Set(sched.off[key] || []);
  const isOpen = Object.prototype.hasOwnProperty.call(sched.off, key);
  const rows = monthGrid(y, m).map(function (week) {
    return week.map(function (d) {
      if (!d) return { text: '·', data: 'x' };
      return { text: off.has(d) ? '×' + d : String(d), data: 'd:' + key + ':' + d };
    });
  });
  const prev = m === 0 ? ym(y - 1, 11) : ym(y, m - 1);
  const next = m === 11 ? ym(y + 1, 0) : ym(y, m + 1);
  rows.push([
    { text: '←', data: 'm:' + prev },
    { text: isOpen ? '✅ месяц открыт' : '⛔ месяц закрыт', data: 'o:' + key },
    { text: '→', data: 'm:' + next },
  ]);
  return rows;
}

/* Общая обработка нажатия: возвращает текст для всплывашки и месяц,
который надо перерисовать.

Каждое нажатие меняет ровно одну строку в базе, без чтения всего графика
и записи его целиком. Поэтому два быстрых нажатия подряд не могут затереть
друг друга, даже если придут почти одновременно. */
async function applyTap(env, data) {
  if (data.startsWith('d:')) {
    const parts = data.split(':');
    const ym = parts[1],
      d = parseInt(parts[2], 10);
    if (!(await isMonthOpen(env, ym))) {
      return { toast: 'Сначала откройте месяц кнопкой внизу', key: ym };
    }
    const has = await env.DB.prepare('SELECT 1 FROM off_days WHERE ym = ? AND day = ?').bind(ym, d).first();
    if (has) {
      await env.DB.prepare('DELETE FROM off_days WHERE ym = ? AND day = ?').bind(ym, d).run();
    } else {
      await env.DB.prepare('INSERT OR IGNORE INTO off_days (ym, day) VALUES (?, ?)').bind(ym, d).run();
    }
    env.archiveDirty=true;
    const mm = parseInt(ym.slice(5), 10) - 1;
    return { toast: d + ' ' + MGEN[mm] + ' — ' + (has ? 'рабочий день' : 'выходной'), key: ym };
  }

  if (data.startsWith('o:')) {
    const ym = data.slice(2);
    if (await isMonthOpen(env, ym)) {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM open_months WHERE ym = ?').bind(ym),
        env.DB.prepare('DELETE FROM off_days WHERE ym = ?').bind(ym),
      ]);
      env.archiveDirty=true;
      return { toast: 'Месяц закрыт', key: ym };
    }
    await env.DB.prepare('INSERT OR IGNORE INTO open_months (ym) VALUES (?)').bind(ym).run();
    env.archiveDirty=true;
    return { toast: 'Месяц открыт — отметьте выходные', key: ym };
  }

  if (data.startsWith('m:')) return { toast: '', key: data.slice(2) };
  return { toast: '', key: null };
}

// ---------- персональные данные: хранятся в России ----------

/* Имя, телефон и пометки лежат не здесь, а в закрытом бакете Яндекса.
   Закон требует, чтобы база с персональными данными россиян физически
   находилась в России, а Cloudflare — это не Россия. Тут остаются только
   день, время и услуга: по ним человека не опознать.

   Обращение идёт через российский шлюз и закрыто общим секретом PD_KEY.
   Если хранилище недоступно, запись всё равно состоится — время займётся,
   мастер получит уведомление, просто без имени. Терять запись из-за
   недоступности хранилища хуже, чем показать «имя не загрузилось». */

let pdLastError = null; // последняя ошибка обращения к хранилищу — для диагностики
let pdDownUntil = 0; // хранилище молчит — до этого времени туда не ходим
let pdCheckedUntil = 0; // когда в последний раз сверялись с отметкой в базе
let pdFails = 0; // отказы подряд
const PD_URL = 'https://d5dlpkp30bicbqp0edul.7qsg961h.apigw.yandexcloud.net/pd/';
const PD_READ = 3000; // чтение имён: хранилище после простоя отвечает за секунду с лишним
const PD_WRITE = 5000; // запись имени: тут лучше подождать, чем потерять
const PD_PAUSE = 20000; // после двух отказов подряд делаем паузу, чтобы не ждать таймаут каждый раз

/* Отметку о сбое держим в базе, а не только в памяти: каждый запрос может
   попасть на свежий обработчик, и тот снова ждал бы таймаут. Из-за этого
   планер получал ответ через восемь секунд и писал «нет сети». */
async function pdDownNow(env) {
  if (Date.now() < pdDownUntil) return true;
  if (Date.now() < pdCheckedUntil) return false;
  pdCheckedUntil = Date.now() + 15000;
  try {
    const v = await getSetting(env, 'pd_down_until');
    if (v && +v > Date.now()) {
      pdDownUntil = +v;
      return true;
    }
  } catch (e) {
    /* нет связи с базой — просто попробуем хранилище */
  }
  return false;
}

/* Паузу берём не с первого отказа, а со второго подряд: хранилище после
   аварии отвечает через раз, и из-за одной неудачи имена пропадали у всех
   на целую минуту — мастер видела их секунду и дальше пустые записи. */
async function pdNoteDown(env) {
  if (++pdFails < 2) return;
  pdDownUntil = Date.now() + PD_PAUSE;
  try {
    await setSetting(env, 'pd_down_until', String(pdDownUntil));
  } catch (e) {
    /* не записалось — останется хотя бы в памяти обработчика */
  }
}

/* Когда Облако недоступно, каждый вызов висел до победного, а планеру нужны
   имена сразу для всего дня — страница открывалась двадцать секунд и дольше.
   Теперь у запроса есть срок, а после отказа минуту к хранилищу не обращаемся:
   день рисуется мгновенно, только вместо имён «имя не загрузилось». */
async function pdCall(env, action, body, ms, force) {
  if (!env.PD_KEY) return null;
  // force — мастер сама нажала «сохранить имя»: пробуем, даже если была отметка о сбое
  if (!force && (await pdDownNow(env))) return null;
  try {
    const r = await fetch(PD_URL + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Pd-Key': env.PD_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms || PD_READ),
    });
    if (!r.ok) {
      // текст ответа сохраняем: по нему видно, отказ это по ключу или ошибка бакета
      const text = (await r.text()).slice(0, 200);
      console.log('pd/' + action + ': HTTP ' + r.status + ' ' + text);
      pdLastError = 'HTTP ' + r.status + ': ' + text;
      await pdNoteDown(env);
      return null;
    }
    pdLastError = null;
    pdFails = 0;
    return await r.json();
  } catch (e) {
    console.log('pd/' + action + ': ' + e.message);
    pdLastError = e.message;
    await pdNoteDown(env);
    return null;
  }
}

function pdDown() {
  return Date.now() < pdDownUntil;
}

/* До трёх попыток: хранилище в Облаке после простоя просыпается секунду-другую,
   и первая попытка может не пройти. Без имени и телефона мастеру некому звонить.
   Если хранилище молчит совсем, pdCall вернёт отказ сразу и попытки не затянутся. */
async function pdSave(env, id, name, phone, note, force) {
  // по нажатию мастера — одна попытка: она ждёт ответа и не должна сидеть полминуты
  const tries = force ? 1 : 3;
  for (let i = 0; i < tries; i++) {
    const r = await pdCall(env, 'put', { id: id, name: name, phone: phone, note: note || '' }, PD_WRITE, force);
    if (r && r.ok) return true;
    if (!force && pdDown()) break;
    await new Promise(function (ok) {
      setTimeout(ok, 800);
    });
  }
  console.log('pd: имя и телефон записи ' + id + ' не сохранились');
  return false;
}

async function pdLoad(env, id) {
  const r = await pdCall(env, 'get', { id: id });
  return (r && r.data) || null;
}

/* Имена сразу для нескольких записей — планеру и списку нужен весь день,
   а не по одной записи за раз. */
async function pdLoadMany(env, ids) {
  if (!ids.length) return {};
  // вторая попытка: после аварии хранилище часто отвечает только со второго раза
  let r = await pdCall(env, 'many', { ids: ids });
  if (!(r && r.data) && !pdDown()) r = await pdCall(env, 'many', { ids: ids });
  return (r && r.data) || {};
}

async function pdDelete(env, id) {
  await pdCall(env, 'del', { id: id });
}

/* Подставить имя и телефон в список записей, пришедший из базы.
   Если хранилище не ответило — ставим понятную заглушку, а не пустоту. */
async function withPersonal(env, rows) {
  const ids = rows.map(function (r) {
    return r.id;
  });
  const pd = await pdLoadMany(env, ids);
  return rows.map(function (r) {
    const p = pd[r.id];
    return Object.assign({}, r, {
      name: (p && p.name) || (pdDown() ? 'имя вернётся — сбой хранилища' : 'имя не загрузилось'),
      phone: (p && p.phone) || '',
      note: (p && p.note) || '',
    });
  });
}

// ---------- запись по времени ----------

/* Длительности услуг в минутах. Это то, на сколько занимается кресло,
а не «сколько идёт процедура» — на них строится сетка свободных окон.
Значения взяты из описаний услуг на сайте, мастеру их стоит подтвердить. */
// >>> CATALOG — генерируется из prices.json скриптом update-prices.py, руками не править
const CATALOG = [{"name":"Стрижки","services":[{"n":"Стрижка женская","m":30,"p":600},{"n":"Стрижка женская (густые волосы)","m":60,"p":800},{"n":"Стрижка пенсионерам","m":30,"p":400},{"n":"Стрижка мужская (под насадку)","m":30,"p":300},{"n":"Стрижка мужская","m":30,"p":450},{"n":"Стрижка детская","m":30,"p":400},{"n":"Подравнивание / чёлка","m":30,"p":250}]},{"name":"Окрашивание","services":[{"n":"Окрашивание / тонирование в один тон до 15 см","m":90,"p":2000},{"n":"Окрашивание / тонирование в один тон до 30 см","m":90,"p":2500},{"n":"Окрашивание / тонирование в один тон до 45 см","m":120,"p":3000},{"n":"Окрашивание корней","m":90,"p":1700},{"n":"Окрашивание прядей (1 прядь)","m":90,"p":350}]},{"name":"Мелирование","services":[{"n":"Мелирование корней","m":120,"p":2500},{"n":"Мелирование до 15 см","m":120,"p":2500},{"n":"Мелирование до 30 см","m":120,"p":3000},{"n":"Мелирование до 45 см","m":180,"p":4000}]},{"name":"Химическая завивка","services":[{"n":"Химическая завивка до 15 см","m":120,"p":3000},{"n":"Химическая завивка до 30 см","m":180,"p":3500},{"n":"Химическая завивка до 45 см","m":180,"p":4000}]},{"name":"Комплексы","services":[{"n":"Стрижка + окрашивание в один тон до 15 см","m":120,"p":2600},{"n":"Стрижка + окрашивание в один тон до 30 см","m":120,"p":3100},{"n":"Стрижка + окрашивание в один тон до 45 см","m":150,"p":3600},{"n":"Стрижка + мелирование до 15 см","m":150,"p":3100},{"n":"Стрижка + мелирование до 30 см","m":150,"p":3600},{"n":"Стрижка + мелирование до 45 см","m":210,"p":4600},{"n":"Стрижка + мелирование + тонирование до 15 см","m":180,"p":5000},{"n":"Стрижка + мелирование + тонирование до 30 см","m":180,"p":6500},{"n":"Стрижка + мелирование + тонирование до 45 см","m":240,"p":7500},{"n":"Мелирование + окрашивание до 15 см","m":150,"p":4500},{"n":"Мелирование + окрашивание до 30 см","m":150,"p":6000},{"n":"Мелирование + окрашивание до 45 см","m":240,"p":7000}]},{"name":"Маникюр","services":[{"n":"Маникюр без покрытия (комбинированный)","m":30,"p":1000},{"n":"Маникюр с покрытием гель-лак","m":120,"p":1800},{"n":"Маникюр с покрытием гель-лак + наращивание","m":180,"p":2800},{"n":"Японский маникюр","m":90,"p":1600},{"n":"Снятие чужого покрытия","m":30,"p":200}]},{"name":"Педикюр","services":[{"n":"Педикюр комбинированный (стопы и пальчики)","m":60,"p":1400},{"n":"Педикюр + гель-лак (без обработки стоп)","m":90,"p":1800},{"n":"Педикюр комбинированный (полная обработка)","m":120,"p":2500},{"n":"Подстричь ногти на ногах","m":15,"p":100}]},{"name":"Брови","services":[{"n":"Окрашивание бровей","m":30,"p":300},{"n":"Коррекция бровей","m":30,"p":300},{"n":"Окрашивание + коррекция бровей","m":60,"p":600}]}];
// <<< CATALOG

/* Плоские представления каталога. Номер услуги в SERVICE_NAMES — это то,
   что уходит в кнопки ботов: название в кнопку целиком не влезает. */
const DURATION = {};
const PRICE = {};
const SERVICE_NAMES = [];
const SERVICE_CAT = [];
CATALOG.forEach(function (c, k) {
  c.services.forEach(function (x) {
    DURATION[x.n] = x.m;
    PRICE[x.n] = x.p;
    SERVICE_NAMES.push(x.n);
    SERVICE_CAT.push(k);
  });
});

/* Названия услуг до нового прайса. Страница сайта, открытая до обновления
   (вкладка в телефоне живёт днями), присылает старое название — раньше такой
   клиент получал «Выберите услугу» и не мог записаться. Длительность у замены
   не меньше прежней, чтобы окно в графике не оказалось короче работы. */
const LEGACY_SERVICE = {
  Маникюр: 'Маникюр с покрытием гель-лак',
  Педикюр: 'Педикюр комбинированный (полная обработка)',
  Окрашивание: 'Окрашивание / тонирование в один тон до 45 см',
  Химзавивка: 'Химическая завивка до 15 см',
  'Женская стрижка': 'Стрижка женская',
  'Мужская стрижка': 'Стрижка мужская',
  'Детская стрижка': 'Стрижка детская',
  Брови: 'Коррекция бровей',
};
function canonService(s) {
  return DURATION[s] ? s : LEGACY_SERVICE[s] || s;
}

function priceText(p) {
  return p == null ? 'цена по запросу' : p + ' ₽';
}
function durText(m) {
  if (m < 60) return m + ' мин';
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h + ' ч' + (r ? ' ' + r + ' мин' : '');
}

/* Кнопки выбора услуги — в два шага: категория, потом услуга.
   В прайсе 45 позиций, одним списком их никто не пролистает.
   Нейтральный формат {text, data} — ниже он переводится в формат
   Telegram или МАКСа. */
function categoryRows(prefix) {
  return CATALOG.map(function (c, k) {
    return [{ text: c.name, data: prefix + k }];
  });
}
function serviceRows(k, prefix, backData) {
  const rows = [];
  SERVICE_NAMES.forEach(function (n, i) {
    if (SERVICE_CAT[i] !== k) return;
    rows.push([{ text: n + ' · ' + priceText(PRICE[n]) + ' · ' + durText(DURATION[n]), data: prefix + i }]);
  });
  rows.push([{ text: '← Другая категория', data: backData }]);
  return rows;
}
function asTg(rows) {
  return rows.map(function (r) {
    return r.map(function (b) {
      return { text: b.text, callback_data: b.data };
    });
  });
}
const WORK_FROM = 8 * 60; // 8:00 — по просьбе мастера, раньше было 9:00
const WORK_TO = 20 * 60; // 20:00 — по просьбе мастера, раньше было 19:00
const STEP = 30; // шаг сетки — полчаса
const EKB = 5 * 60; // Екатеринбург, UTC+5

function hhmm(min) {
  return String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0');
}

/* Сейчас по Екатеринбургу. Сервер живёт по UTC, поэтому все сравнения
«уже прошло / ещё нет» делаем через смещение, а не через часовой пояс машины. */
function nowEkb() {
  const t = new Date(Date.now() + EKB * 60000);
  return {
    day: t.toISOString().slice(0, 10),
    min: t.getUTCHours() * 60 + t.getUTCMinutes(),
  };
}

async function isWorkingDay(env, day) {
  const ym = day.slice(0, 7);
  if (!(await isMonthOpen(env, ym))) return false;
  const d = parseInt(day.slice(8), 10);
  const off = await env.DB.prepare('SELECT 1 FROM off_days WHERE ym = ? AND day = ?').bind(ym, d).first();
  return !off;
}

async function busyOn(env, day) {
  const r = await env.DB.prepare(
    "SELECT start_min, end_min FROM bookings WHERE day = ? AND status != 'cancelled' ORDER BY start_min",
  )
    .bind(day)
    .all();
  return r.results;
}

/* Свободные окна под конкретную услугу: перебираем сетку с шагом в полчаса
и оставляем те начала, где услуга целиком помещается до конца рабочего дня
и не задевает уже занятое время. */
async function freeSlots(env, day, service) {
  service = canonService(service);
  const dur = DURATION[service];
  if (!dur) return { error: 'Неизвестная услуга' };
  if (!(await isWorkingDay(env, day))) return { slots: [], reason: 'выходной' };

  const busy = await busyOn(env, day);
  return { slots: slotsIn(day, dur, busy, nowEkb()), duration: dur };
}

function slotsIn(day, dur, busy, now) {
  const slots = [];
  for (let s = WORK_FROM; s + dur <= WORK_TO; s += STEP) {
    if (day < now.day) break;
    // на сегодня не предлагаем то, что уже началось, и оставляем час на сборы
    if (day === now.day && s < now.min + 60) continue;
    const clash = busy.some(function (b) {
      return s < b.end_min && b.start_min < s + dur;
    });
    if (!clash) slots.push({ start: hhmm(s), end: hhmm(s + dur), min: s });
  }
  return slots;
}

function cleanField(v, max) {
  return String(v == null ? '' : v)
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, max);
}

/* Бронирование. Проверку на занятость делаем ещё раз прямо перед записью:
между тем, как клиент увидел окно и нажал кнопку, его мог занять другой. */
/* ctx есть у запроса с сайта. С ним клиент получает ответ сразу после записи
   в базу, а сохранение имени в хранилище и уведомления мастеру идут уже после
   ответа. Раньше сайт ждал всю цепочку — хранилище (секунды), Telegram, МАКС —
   и не дожидался: запись создавалась, а клиент видел «не удалось записаться». */
// The fourth argument is supplied only by the authenticated planner.
async function createBooking(env, body, ctx, manual = null) {
  const name = cleanField(body.name, 80);
  const phone = cleanField(body.phone, 30);
  const service = canonService(cleanField(body.service, 80));
  const day = cleanField(body.day, 10);
  const start = Number(body.start);

  if (cleanField(body.website, 50)) return { ok: false, error: 'Обновите страницу и повторите запись' };
  if (!name || !phone) return { ok: false, error: 'Укажите имя и телефон' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { ok: false, error: 'Выберите день' };
  const custom = manual && service === 'Запись вручную';
  const dur = custom ? manual.duration : DURATION[service];
  if (!Number.isInteger(dur) || dur < 15 || dur % 15 !== 0) return { ok:false, error:'Проверьте услугу и длительность' };
  if (!Number.isInteger(start) || start % STEP !== 0 || start < WORK_FROM || start + dur > WORK_TO)
    return { ok:false, error:'Выберите время с 08:00 до 20:00' };
  if (!Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0,10) !== day)
    return { ok:false, error:'Выберите день' };
  if (!(custom && manual.allowOff === true) && !(await isWorkingDay(env, day)))
    return { ok: false, error: 'В этот день мастер не работает' };

  const now = nowEkb();
  if (day < now.day || (day === now.day && start < now.min)) {
    return { ok: false, error: 'Это время уже прошло' };
  }

  /* Повтор запроса подтверждаем только после сверки контактов. Совпадение
     услуги и времени само по себе не доказывает, что это тот же клиент. */
  const same = await env.DB.prepare(
    'SELECT id, start_min, end_min FROM bookings ' +
      "WHERE day = ? AND start_min = ? AND service = ? AND status != 'cancelled' AND created_at > ? " +
      'ORDER BY id DESC LIMIT 1',
  )
    .bind(day, start, service, new Date(Date.now() - 180000).toISOString())
    .first();
  if (same && same.end_min === start + dur) {
    const personal = await pdLoad(env, same.id);
    if (personal && personal.name === name && phone.replace(/\D/g, '') === String(personal.phone || '').replace(/\D/g, '')) {
      return { ok: true, id: same.id, start: hhmm(same.start_min), end: hhmm(same.end_min), повтор: true };
    }
  }

  const res = await env.DB.prepare(
    /* Имя и телефон сюда больше не пишутся — они уходят в российское
       хранилище сразу после того, как станет известен номер записи. */
    'INSERT INTO bookings (day, start_min, end_min, service, status, created_at, client_chat, client_kind) ' +
      'SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS (' +
      "SELECT 1 FROM bookings WHERE day = ? AND status != 'cancelled' AND start_min < ? AND end_min > ?)",
  )
    .bind(
      day,
      start,
      start + dur,
      service,
      'new',
      new Date().toISOString(),
      body.clientChat ? String(body.clientChat) : null,
      body.clientKind || (body.silent ? 'master' : 'site'),
      day,
      start + dur,
      start,
    )
    .run();

  if (!res.meta.changes) return { ok: false, error: 'Это время только что заняли. Выберите другое, пожалуйста' };
  env.archiveDirty=true;
  const id = res.meta.last_row_id;
  /* Имя и телефон — в российское хранилище. Ждём ответа: у вызова есть срок
     в несколько секунд, а если хранилище молчит, отказ приходит сразу. Зато
     мастер сразу видит, сохранилось имя или нет. */
  const saved = await pdSave(env, id, name, phone, '');
  // если запись завела сама мастер — уведомлять её о ней же незачем
  const tail = body.silent
    ? null
    : Promise.resolve(
        notifyMaster(env, {
          id: id,
          day: day,
          start: start,
          end: start + dur,
          service: service,
          name: name,
          phone: phone,
        }),
      ).catch(function (e) {
        console.log('Уведомление о записи ' + id + ': ' + e.message);
      });
  if (tail) {
    if (ctx) ctx.waitUntil(tail);
    else await tail;
  }
  const out = { ok: true, id: id, start: hhmm(start), end: hhmm(start + dur) };
  if (!saved) out.безИмени = 'Имя и телефон не сохранились — хранилище недоступно';
  return out;
}

function bookingText(b) {
  const p = b.day.split('-');
  const d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
  return (
    '🔔 Новая запись\n\n' +
    '📅 ' +
    +p[2] +
    ' ' +
    MGEN[+p[1] - 1] +
    ', ' +
    WDAYS[d.getUTCDay()] +
    '\n' +
    '🕐 ' +
    hhmm(b.start) +
    ' — ' +
    hhmm(b.end) +
    '\n' +
    '💅 ' +
    b.service +
    '\n\n' +
    '👤 ' +
    b.name +
    '\n' +
    '📞 ' +
    b.phone
  );
}

const WDAYS = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];

/* Файл-приглашение прямо в чат.
   Подписка на календарь по ссылке — теория: Google обновляет такие календари
   по своему расписанию, иногда сутками, и на телефоне ничего не появляется.
   Файл .ics работает мгновенно и в любом календаре, включая встроенный
   самсунговский: мастер нажимает на него и подтверждает добавление. */
function icsForBooking(b) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//more-krasok//RU',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    'UID:booking-' + b.id + '@more-krasok.ru',
    'DTSTAMP:' + stamp,
    'DTSTART:' + icsTime(b.day, b.start),
    'DTEND:' + icsTime(b.day, b.end),
    'SUMMARY:' + icsEscape(b.name + ' — ' + b.service),
    'DESCRIPTION:' + icsEscape(b.phone),
    'LOCATION:' + icsEscape('ул. 40-летия Октября, 15, кв. 24, Екатеринбург'),
    'BEGIN:VALARM',
    'TRIGGER:-PT1H',
    'ACTION:DISPLAY',
    'DESCRIPTION:' + icsEscape('Через час: ' + b.name),
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

async function sendIcsToMaster(env, b) {
  if (!env.TG_TOKEN || !env.TG_ADMIN_ID) return;
  const form = new FormData();
  form.append('chat_id', String(env.TG_ADMIN_ID));
  form.append('caption', '📅 Нажмите, чтобы добавить в календарь телефона');
  form.append(
    'document',
    new Blob([icsForBooking(b)], { type: 'text/calendar' }),
    'zapis-' + b.day + '-' + hhmm(b.start).replace(':', '') + '.ics',
  );
  const r = await fetch('https://api.telegram.org/bot' + env.TG_TOKEN + '/sendDocument', {
    method: 'POST',
    body: form,
  });
  if (!r.ok) console.log('ics: ' + (await r.text()).slice(0, 200));
}

async function notifyMaster(env, b) {
  const text = bookingText(b);
  const jobs = [];
  if (env.TG_TOKEN && env.TG_ADMIN_ID) {
    jobs.push(
      tg(env, 'sendMessage', {
        chat_id: env.TG_ADMIN_ID,
        text: text + '\n\n💬 Ответьте на это сообщение, чтобы добавить фамилию или пометку',
        reply_markup: { inline_keyboard: [[{ text: '✖ Отменить запись', callback_data: 'c:' + b.id }]] },
      })
        .then(function (r) {
          // запоминаем номер сообщения: по ответу на него найдём эту запись
          if (r && r.ok && r.result) {
            return env.DB.prepare('UPDATE bookings SET tg_msg_id = ? WHERE id = ?')
              .bind(r.result.message_id, b.id)
              .run();
          }
        })
        .catch(function (e) {
          console.log('TG: ' + e.message);
        }),
    );
  }
  if (env.MAX_TOKEN) {
    jobs.push(
      (async function () {
        const chat = await getSetting(env, 'max_chat');
        if (chat) {
          await maxSend(env, chat, text, [[{ text: '✖ Отменить запись', data: 'c:' + b.id }]]);
        }
      })().catch(function (e) {
        console.log('MAX: ' + e.message);
      }),
    );
  }
  await Promise.all(jobs);
  // файл для календаря — отдельным сообщением, чтобы не мешал кнопке отмены
  await sendIcsToMaster(env, b).catch(function (e) {
    console.log('ics: ' + e.message);
  });
}

/* Список записей на ближайшие дни — для команды /zapisi в боте. */
async function upcomingText(env) {
  const now = nowEkb();
  const r = await env.DB.prepare(
    'SELECT id, day, start_min, end_min, service FROM bookings ' +
      "WHERE (day > ? OR (day = ? AND end_min > ?)) AND status != 'cancelled' ORDER BY day, start_min LIMIT 20",
  )
    .bind(now.day, now.day, now.min)
    .all();
  if (!r.results.length) return 'Записей пока нет.';
  // имена и телефоны лежат в России — подтягиваем их отдельным обращением
  const rows = await withPersonal(env, r.results);
  let out = 'Ближайшие записи:\n';
  let lastDay = '';
  for (const b of rows) {
    if (b.day !== lastDay) {
      const p = b.day.split('-');
      const d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
      out += '\n📅 ' + +p[2] + ' ' + MGEN[+p[1] - 1] + ', ' + WDAYS[d.getUTCDay()] + '\n';
      lastDay = b.day;
    }
    out +=
      '  ' +
      hhmm(b.start_min) +
      '–' +
      hhmm(b.end_min) +
      '  ' +
      b.service +
      '\n     ' +
      b.name +
      ', ' +
      b.phone +
      '\n';
    if (b.note) out += '     💬 ' + b.note.replace(/\n/g, '\n        ') + '\n';
  }
  return out;
}

/* ---- Заметки ----
Сайт спрашивает у клиента только имя, а мастеру нужна фамилия и мелочи
вроде «гель красный». Поэтому любой обычный текст, отправленный боту,
сохраняется: ответом на уведомление о записи — прямо к этой записи,
просто так — в общий блокнот. Никаких команд запоминать не нужно. */

async function addNoteToBooking(env, id, text) {
  // пометка живёт рядом с именем и телефоном — в российском хранилище
  const b = await pdLoad(env, id);
  if (!b) return null;
  const note = (b.note ? b.note + '\n' : '') + text;
  await pdSave(env, id, b.name || '', b.phone || '', note);
  return note;
}

async function addFreeNote(env, text) {
  await env.DB.prepare('INSERT INTO notes (text, created_at) VALUES (?, ?)')
    .bind(text, new Date().toISOString())
    .run();
}

async function notesText(env) {
  const r = await env.DB.prepare('SELECT text, created_at FROM notes ORDER BY id DESC LIMIT 30').all();
  if (!r.results.length) {
    return (
      'Блокнот пуст.\n\nПросто напишите боту любой текст — он сохранится сюда.\n' +
      'А если ответить на сообщение о записи, заметка прицепится к ней.'
    );
  }
  let out = '📓 Блокнот:\n';
  for (const n of r.results) {
    const d = new Date(new Date(n.created_at).getTime() + EKB * 60000);
    out +=
      '\n' +
      String(d.getUTCDate()).padStart(2, '0') +
      '.' +
      String(d.getUTCMonth() + 1).padStart(2, '0') +
      ' — ' +
      n.text;
  }
  return out;
}

/* По какой записи пришёл ответ. Telegram сообщает, на какое сообщение
отвечают, а мы при отправке уведомления запомнили его номер. */
async function bookingByTgMessage(env, msgId) {
  if (!msgId) return null;
  return env.DB.prepare('SELECT id FROM bookings WHERE tg_msg_id = ?').bind(msgId).first();
}

async function cancelBooking(env, id) {
  const b = await env.DB.prepare('SELECT id FROM bookings WHERE id = ?').bind(id).first();
  if (!b) return 'Запись не найдена';
  const p = await pdLoad(env, id);
  await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").bind(id).run();
  env.archiveDirty=true;
  return (
    'Запись отменена, время снова свободно.' +
    (p && p.phone ? '\nПозвоните клиенту: ' + p.phone : '')
  );
}

// ---------- меню, состояние, запись мастером ----------


/* Постоянные кнопки под полем ввода: мастеру не нужно помнить команды
и что-то печатать — всё делается нажатиями. */
function plannerLinks(key) {
  return [
    [{ text: 'Открыть планер', url: SITE + '/planer.html?key=' + key }],
    [{ text: 'Планер 2 · найти окно', url: SITE + '/planer-v2.html#key=' + key }],
  ];
}
const PLAN_HELP = 'Обе версии показывают одни и те же записи. В Планере 2 выберите услугу, чтобы найти ближайшее окно.' +
  NL + 'Ссылки только для вас. Без сети видны сохранённые дни.';

async function masterDay(env, tomorrow) {
  const d = new Date(Date.now() + EKB * 60000 + (tomorrow ? 86400000 : 0)).toISOString().slice(0,10);
  const day = await dayData(env, d, false);
  const text = [(tomorrow ? 'Завтра' : 'Сегодня') + ' · ' + day.подпись];
  if (!day.рабочий) text.push('Выходной');
  if (!day.записи.length && day.рабочий) text.push('Записей пока нет');
  for (const b of day.записи) {
    const phone = b.телефон && b.телефон !== 'не указан' ? ' · ' + b.телефон : '';
    text.push(b.время + '  ' + b.имя + NL + b.услуга + phone);
  }
  if (day.рабочий) {
    let from = tomorrow ? WORK_FROM : Math.max(WORK_FROM, Math.ceil(nowEkb().min / STEP) * STEP);
    const gaps = [];
    for (const b of [...day.записи, {начало:WORK_TO,конец:WORK_TO}]) {
      if (from + 15 <= b.начало) gaps.push(hhmm(from) + '–' + hhmm(b.начало));
      from = Math.max(from, Math.ceil(b.конец / STEP) * STEP);
    }
    text.push(gaps.length ? 'Свободно · ' + gaps.join(', ') : 'Свободного времени не осталось');
  }
  return text.join(NL + NL);
}

const MENU_TG = {
  keyboard: [
    [{ text: 'Сегодня' }, { text: 'Завтра' }],
    [{ text: '✍️ Записать клиента' }, { text: '📋 Мои записи' }],
    [{ text: '📅 График' }],
    [{ text: '📖 Планер дня' }, { text: '📱 Календарь на телефон' }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};
const MENU_MAX = [
  [{ text: 'Сегодня', data: 'menu:today' }, { text: 'Завтра', data: 'menu:tomorrow' }],
  [{ text: '📖 Планер и запись', data: 'menu:planer' }],
  [{ text: '📋 Ближайшие записи', data: 'menu:zapisi' }, { text: 'График', data: 'menu:grafik' }],
  [{ text: 'Календарь на телефон', data: 'menu:cal' }],
];

/* Состояние пошаговой записи. Мастер тычет день → услугу → время,
между нажатиями надо помнить, что уже выбрано. */
async function getState(env, channel = 'tg') {
  const raw = await getSetting(env, 'state:' + channel);
  try {
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {};
  }
}
async function setState(env, st, channel = 'tg') {
  await setSetting(env, 'state:' + channel, JSON.stringify(st));
}
async function clearState(env, channel = 'tg') {
  await setSetting(env, 'state:' + channel, '{}');
}

/* Календарь для выбора дня записи: выходные не нажимаются,
прошедшие дни тоже. Отличается от календаря графика только смыслом нажатия. */
function bookDayButtons(sched, y, m) {
  const key = ym(y, m);
  const off = new Set(sched.off[key] || []);
  const open = Object.prototype.hasOwnProperty.call(sched.off, key);
  const now = nowEkb();
  const rows = monthGrid(y, m).map(function (week) {
    return week.map(function (d) {
      if (!d) return { text: '·', data: 'x' };
      const day = key + '-' + String(d).padStart(2, '0');
      if (!open || off.has(d) || day < now.day) return { text: '·', data: 'x' };
      return { text: String(d), data: 'bd:' + day };
    });
  });
  const prev = m === 0 ? ym(y - 1, 11) : ym(y, m - 1);
  const next = m === 11 ? ym(y + 1, 0) : ym(y, m + 1);
  rows.push([
    { text: '←', data: 'bm:' + prev },
    { text: MONTHS[m] + ' ' + y, data: 'x' },
    { text: '→', data: 'bm:' + next },
  ]);
  return rows;
}

function serviceButtons() {
  return categoryRows('bg:');
}

async function slotButtons(env, day, service) {
  const res = await freeSlots(env, day, service);
  const rows = [];
  const list = res.slots || [];
  for (let i = 0; i < list.length; i += 3) {
    rows.push(
      list.slice(i, i + 3).map(function (s) {
        return { text: s.start, data: 'bt:' + s.min };
      }),
    );
  }
  return { rows: rows, count: list.length };
}

/* Последний шаг записи клиента: мастер пишет «Иванова 89001234567» одной
   строкой. Длинную цепочку цифр считаем телефоном, остальное — именем.
   Общая для обоих мессенджеров, чтобы поведение не разъезжалось. */
async function bookFromLine(env, st, raw) {
  /* Разбор строки «Иванова 89001234567».
     Раньше бралось первое совпадение подряд идущих цифр и пробелов —
     и на строке вроде «886 64 79506562515» телефоном становился хвост,
     а именем оставался обрывок «886 64». Теперь ищем все куски, похожие
     на телефон, и берём последний с десятью и более цифрами: имя человек
     пишет первым, телефон — в конце. */
  const line = String(raw || '').trim();
  const all = line.match(/\+?\d[\d\s()-]{8,}\d/g) || [];
  const phones = all.filter(function (x) {
    return (x.match(/\d/g) || []).length >= 10;
  });
  const phone = phones.length ? phones[phones.length - 1].trim() : '';
  // сначала убираем пробелы, потом хвостовую пунктуацию: иначе «Ольга, » остаётся с запятой
  const name = (phone ? line.replace(phone, '') : line).trim().replace(/[,;.\s]+$/, '') || 'Без имени';

  const res = await createBooking(env, {
    name: name,
    phone: phone || 'не указан',
    service: st.service,
    day: st.day,
    start: st.start,
    silent: true, // записала сама мастер — уведомлять её же незачем
  });
  if (!res.ok) return { ok: false, text: '❌ ' + res.error };
  return {
    ok: true,
    text:
      '✅ Записала' +
      NL +
      NL +
      '📅 ' +
      ruDay(st.day) +
      NL +
      '🕐 ' +
      res.start +
      ' — ' +
      res.end +
      NL +
      '💅 ' +
      st.service +
      NL +
      '👤 ' +
      name +
      (phone ? NL + '📞 ' + phone : ''),
  };
}

function ruDay(day) {
  const p = day.split('-');
  const d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
  return +p[2] + ' ' + MGEN[+p[1] - 1] + ', ' + WDAYS[d.getUTCDay()];
}

// ---------- календарь на телефон (подписка ICS) ----------

/* Ссылка на календарь попадает в телефон и живёт там долго, поэтому у неё
отдельный ключ: если он утечёт, это откроет только просмотр записей,
а не управление ботом. */
async function calendarKey(env) {
  let k = await getSetting(env, 'cal_key');
  if (!k) {
    k = crypto.randomUUID().replace(/-/g, '');
    await setSetting(env, 'cal_key', k);
  }
  return k;
}

function icsTime(day, min) {
  // время храним по Екатеринбургу, в календарь отдаём в UTC — так не нужен
  // блок описания часового пояса, и телефон покажет верное время в любом поясе
  const p = day.split('-');
  const t = Date.UTC(+p[0], +p[1] - 1, +p[2], 0, min - EKB);
  return new Date(t)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

function icsEscape(s) {
  return String(s || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n?|\n/g, '\\n');
}

// В iCalendar длина ограничена в байтах. Не разрываем кириллицу и эмодзи.
function foldCalendarLine(line) {
  let size = 0, out = '';
  for (const ch of line) {
    const cp = ch.codePointAt(0);
    const n = cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    if (size + n > 75) { out += '\r\n '; size = 1; }
    out += ch;
    size += n;
  }
  return out;
}

async function calendarIcs(env) {
  const from = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
  const r = await env.DB.prepare(
    'SELECT id, day, start_min, end_min, service FROM bookings ' +
      "WHERE day >= ? AND status != 'cancelled' ORDER BY day, start_min",
  )
    .bind(from)
    .all();
  // имена для календаря тоже приходят из России
  const rows = await withPersonal(env, r.results);

  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//more-krasok//RU',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:Море красок — записи',
    'X-WR-TIMEZONE:Asia/Yekaterinburg',
    'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
    'X-PUBLISHED-TTL:PT15M',
  ];
  for (const b of rows) {
    lines.push('BEGIN:VEVENT');
    lines.push('UID:booking-' + b.id + '@more-krasok.ru');
    lines.push('DTSTAMP:' + stamp);
    lines.push('DTSTART:' + icsTime(b.day, b.start_min));
    lines.push('DTEND:' + icsTime(b.day, b.end_min));
    lines.push('SUMMARY:' + icsEscape(b.name + ' — ' + b.service));
    lines.push('DESCRIPTION:' + icsEscape(b.phone + (b.note ? '\n' + b.note : '')));
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(foldCalendarLine).join('\r\n') + '\r\n';
}

// ---------- бот для клиентов ----------

/* Отдельный бот: мастеру — свой, клиентам — свой. Один бот на двоих был бы
   опасен: любая ошибка в проверке «свой-чужой» открыла бы посторонним
   управление графиком и телефоны клиентов.

   Запись целиком кнопками: услуга → день → время → телефон одной кнопкой
   «поделиться контактом». Печатать не нужно ничего. */

async function cstate(env, chat) {
  const raw = await getSetting(env, 'c:' + chat);
  try {
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {};
  }
}
async function setCstate(env, chat, st) {
  await setSetting(env, 'c:' + chat, JSON.stringify(st));
}

async function tgc(env, method, payload) {
  const r = await fetch('https://api.telegram.org/bot' + env.TG_CLIENT_TOKEN + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const j = await r.json();
  if (!j.ok) console.log('Клиентский бот ' + method + ': ' + j.description);
  return j;
}

/* Дни месяца, где под услугу есть время. Раньше клиенту показывались только
   ближайшие 8 рабочих дней — дальше начала октября записаться было нельзя.
   Теперь месяц целиком и стрелки на соседние. Список, а не сетка-календарь:
   сетку с пустыми кнопками МАКС отказывался нажимать.
   График и записи за месяц читаются одной посылкой к базе — иначе
   тридцать дней по три запроса, и мессенджер не дожидается ответа. */
async function clientMonth(env, service, want) {
  service = canonService(service);
  const dur = DURATION[service];
  const now = nowEkb();
  const cur = now.day.slice(0, 7);
  const sched = await loadSchedule(env);
  const months = Object.keys(sched.off)
    .filter(function (k) {
      return k >= cur;
    })
    .sort();
  if (!dur || !months.length) return { ym: want || cur, days: [], prev: null, next: null };

  async function daysOf(key) {
    const r = await env.DB.prepare(
      "SELECT day, start_min, end_min FROM bookings WHERE day LIKE ? AND status != 'cancelled'",
    )
      .bind(key + '-%')
      .all();
    const off = new Set(sched.off[key] || []);
    const p = key.split('-');
    const dim = new Date(Date.UTC(+p[0], +p[1], 0)).getUTCDate();
    const out = [];
    for (let d = 1; d <= dim; d++) {
      const day = key + '-' + String(d).padStart(2, '0');
      if (day < now.day || off.has(d)) continue;
      const busy = r.results.filter(function (b) {
        return b.day === day;
      });
      const free = slotsIn(day, dur, busy, now).length;
      if (free) out.push({ day: day, free: free });
    }
    return out;
  }

  // без выбора — первый месяц, где есть свободное время
  let key = want && months.indexOf(want) !== -1 ? want : months[0];
  let days = await daysOf(key);
  if (!want) {
    for (let i = months.indexOf(key) + 1; !days.length && i < months.length; i++) {
      key = months[i];
      days = await daysOf(key);
    }
  }
  const i = months.indexOf(key);
  return { ym: key, days: days, prev: i > 0 ? months[i - 1] : null, next: i < months.length - 1 ? months[i + 1] : null };
}

function monthName(key) {
  const p = key.split('-');
  return MONTHS[+p[1] - 1] + ' ' + p[0];
}

/* Кнопки выбора дня — общие для Telegram и МАКСа (в Telegram — через asTg). */
function clientMonthView(service, res) {
  const head =
    '💅 ' + service + ' · ' + durText(DURATION[service]) + ' · ' + priceText(PRICE[service]) + NL + NL +
    '📅 ' + monthName(res.ym) + NL +
    (res.days.length
      ? 'Выберите день:'
      : 'В этом месяце свободного времени под эту услугу нет' +
        (res.next ? ' — посмотрите следующий.' : '. Позвоните: ' + PHONE));
  const rows = [];
  const weekdays = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  for (let i = 0; i < res.days.length; i += 3) {
    rows.push(res.days.slice(i, i + 3).map(({ day }) => ({
      text: weekdays[new Date(day).getUTCDay()] + ', ' + Number(day.slice(-2)),
      data: 'cd:' + day,
    })));
  }
  const nav = [];
  if (res.prev) nav.push({ text: '← ' + MONTHS[+res.prev.slice(5) - 1], data: 'cm:' + res.prev });
  if (res.next) nav.push({ text: MONTHS[+res.next.slice(5) - 1] + ' →', data: 'cm:' + res.next });
  if (nav.length) rows.push(nav);
  rows.push([{ text: '← Другая услуга', data: 'cb:svc' }]);
  return { text: head, rows: rows };
}

function clientServiceButtons() {
  return asTg(categoryRows('cg:'));
}

async function clientStart(env, chat) {
  await setCstate(env, chat, {});
  await tgc(env, 'sendMessage', {
    chat_id: chat,
    text:
      'Море красок' +
      NL +
      'Екатеринбург, ул. 40-летия Октября, 15, кв. 24' +
      NL +
      NL +
      'Записаться можно прямо здесь — выберите услугу:',
    reply_markup: { inline_keyboard: clientServiceButtons() },
  });
}

// ---------- клиентский бот в МАКСе ----------

/* Второй бот МАКСа — для клиентов. Логика та же, что в телеграмном,
   но МАКС не умеет кнопку «поделиться контактом», поэтому телефон человек
   пишет текстом. Это единственное расхождение между ботами. */

async function maxc(env, path, payload, query) {
  const r = await fetch(MAX_API + path + (query || ''), {
    method: payload ? 'POST' : 'GET',
    headers: payload
      ? { Authorization: env.MAX_CLIENT_TOKEN, 'Content-Type': 'application/json' }
      : { Authorization: env.MAX_CLIENT_TOKEN },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const text = await r.text();
  if (!r.ok) console.log('maxc ' + path + ': ' + r.status + ' ' + text.slice(0, 150));
  try {
    return JSON.parse(text);
  } catch (e) {
    return { raw: text, status: r.status };
  }
}

async function maxcSend(env, chatId, text, rows) {
  const body = { text: text };
  if (rows) body.attachments = maxKeyboard(rows);
  return maxc(env, '/messages', body, '?chat_id=' + encodeURIComponent(chatId));
}

function maxServiceButtons() {
  return categoryRows('cg:');
}

// Старые кнопки из чата не должны выбрать время для другой даты или услуги.
async function selectClientTime(env, st, payload) {
  const [,raw,day,index] = payload.split(':');
  const start = Number(raw);
  if (!st.day || !DURATION[st.service] || day !== st.day || SERVICE_NAMES[index] !== st.service)
    return {error:'Эта кнопка из предыдущего выбора. Выберите услугу заново.'};
  const {slots=[]} = await freeSlots(env, day, st.service);
  const slot = slots.find(x=>x.min===start);
  if (!slot) return clientTimeView(st, slots);
  st.start=start;
  st.name=null;
  st.awaitPhone=false;
  return {slot};
}

function clientTimeView(st, slots) {
  const rows = [];
  for (let i = 0; i < slots.length; i += 2) {
    rows.push(slots.slice(i, i + 2).map(slot => ({
      text: slot.start + '–' + slot.end,
      data: 'ct:' + slot.min + ':' + st.day + ':' + SERVICE_NAMES.indexOf(st.service),
    })));
  }
  rows.push([{ text: '← Другой день', data: 'cm:' + st.day.slice(0, 7) },
    {text:'Другая услуга',data:'cb:svc'}]);
  const text = st.service + ' · ' + priceText(PRICE[st.service]) + NL +
    ruDay(st.day) + ' · ' + durText(DURATION[st.service]) + NL + NL +
    (slots.length ? 'Выберите время начала' : 'Свободных окон уже нет. Выберите другой день.');
  return { text, rows };
}

async function handleMaxClient(env, update) {
  if (update.update_type === 'bot_started' && update.chat_id) {
    await setCstate(env, 'max:' + update.chat_id, {});
    await maxcSend(env, update.chat_id, 'Море красок' + NL + 'Выберите категорию', maxServiceButtons());
    return;
  }
  const type = update.update_type || '';

  if (type === 'message_created' && update.message) {
    const m = update.message;
    const chat = m.recipient && m.recipient.chat_id;
    const text = ((m.body && m.body.text) || '').trim();
    if (!chat) return;

    const st = await cstate(env, 'max:' + chat);
    // ждём телефон — значит человек уже выбрал услугу, день и время
    if (text.toLowerCase() === '/start') {
      await setCstate(env, 'max:' + chat, {});
      await maxcSend(env, chat, 'Выберите категорию', maxServiceButtons());
      return;
    }
    if (st.start && st.awaitPhone) {
      const digits = (text.match(/\d/g) || []).length;
      if (digits < 10 || digits > 15) {
        await maxcSend(env, chat, 'Не похоже на номер. Напишите телефон, например: 8 900 123-45-67');
        return;
      }
      const res = await createBooking(env, {
        name: st.name || 'Клиент',
        phone: text,
        service: st.service,
        day: st.day,
        start: st.start,
        clientChat: chat,
        clientKind: 'max',
      });
      await setCstate(env, 'max:' + chat, {});
      await maxcSend(
        env,
        chat,
        res.ok
          ? '✅ Вы записаны!' + NL + NL +
            '📅 ' + ruDay(st.day) + NL +
            '🕐 ' + res.start + ' — ' + res.end + NL +
            '💅 ' + st.service + NL + NL +
            'Адрес: ул. 40-летия Октября, 15, кв. 24' + NL +
            'Если планы изменятся — позвоните: ' + PHONE
          : res.error + NL + 'Выберите категорию заново.',
        res.ok ? undefined : maxServiceButtons(),
      );
      return;
    }

    // имя перед телефоном
    if (st.start && !st.name) {
      st.name = text.slice(0, 80) || 'Клиент';
      st.awaitPhone = true;
      await setCstate(env, 'max:' + chat, st);
      await maxcSend(env, chat, 'Теперь напишите номер телефона.',
        [[{text:'← Изменить время', data:'cd:' + st.day},{text:'Другая услуга',data:'cb:svc'}]]);
      return;
    }

    await setCstate(env, 'max:' + chat, {});
    await maxcSend(
      env,
      chat,
      'Море красок' + NL +
        'Екатеринбург, ул. 40-летия Октября, 15, кв. 24' + NL + NL +
        'Записаться можно прямо здесь — выберите услугу:',
      maxServiceButtons(),
    );
    return;
  }

  if (type === 'message_callback' && update.callback) {
    const cbk = update.callback;
    const chat = update.message && update.message.recipient && update.message.recipient.chat_id;
    const data = cbk.payload || '';
    if (!chat) return;
    const st = await cstate(env, 'max:' + chat);

    const answer = async function (text, rows) {
      const r = await maxc(
        env,
        '/answers',
        { message: { text: text, attachments: rows ? maxKeyboard(rows) : [] } },
        '?callback_id=' + encodeURIComponent(cbk.callback_id),
      ).catch(() => null);
      if ((!r || r.code || r.success === false || r.status >= 400) && chat) await maxcSend(env, chat, text, rows);
    };

    if (data === 'cb:svc') {
      await setCstate(env, 'max:' + chat, {});
      await answer('Выберите категорию:', maxServiceButtons());
      return;
    }

    // категория → услуги в ней
    if (data.startsWith('cg:')) {
      const k = parseInt(data.slice(3), 10);
      await setCstate(env, 'max:' + chat, {});
      await answer(CATALOG[k].name + ':', serviceRows(k, 'cs:', 'cb:svc'));
      return;
    }
    if (data.startsWith('cs:') || data.startsWith('cm:')) {
      st.start = null;
      st.day = null;
      st.name = null;
      st.awaitPhone = false;
      if (data.startsWith('cs:')) st.service = SERVICE_NAMES[parseInt(data.slice(3), 10)];
      if (!st.service) {
        await answer('Выберите категорию:', maxServiceButtons());
        return;
      }
      const [res] = await Promise.all([
        clientMonth(env, st.service, data.startsWith('cm:') ? data.slice(3) : null),
        setCstate(env, 'max:' + chat, st),
      ]);
      const v = clientMonthView(st.service, res);
      await answer(v.text, v.rows);
      return;
    }

    if ((data.startsWith('cd:') || data.startsWith('ct:')) &&
        (!DURATION[st.service] || (data.startsWith('ct:') && !st.day))) {
      await answer('Выберите категорию заново', maxServiceButtons());
      return;
    }
    if (data.startsWith('cd:')) {
      st.day = data.slice(3);
      st.start = null;
      st.awaitPhone = false;
      st.name = null;
      const [availability] = await Promise.all([
        freeSlots(env, st.day, st.service), setCstate(env, 'max:' + chat, st),
      ]);
      const view = clientTimeView(st, availability.slots || []);
      await answer(view.text, view.rows);
      return;
    }

    if (data.startsWith('ct:')) {
      const choice = await selectClientTime(env, st, data);
      if (choice.error) { await answer(choice.error,maxServiceButtons()); return; }
      if (!choice.slot) { await answer('Это время уже недоступно.' + NL + choice.text,choice.rows); return; }
      await setCstate(env, 'max:' + chat, st);
      await answer(st.service + ' · ' + priceText(PRICE[st.service]) + NL + ruDay(st.day) +
        ' · ' + choice.slot.start + '–' + choice.slot.end + NL + NL + 'Как вас зовут? Напишите имя одним сообщением.',
        [[{text:'← Изменить время', data:'cd:' + st.day},{text:'Другая услуга',data:'cb:svc'}]]);
    }
  }
}

async function handleClientBot(env, update) {
  const msg = update.message;
  const cb = update.callback_query;
  const chat = (msg && msg.chat && msg.chat.id) || (cb && cb.message.chat.id);
  if (!chat) return;

  if (msg && msg.contact && msg.contact.phone_number) {
    // человек нажал «поделиться контактом» — это последний шаг
    const st = await cstate(env, chat);
    if (!st.start) return clientStart(env, chat);
    const name = [msg.contact.first_name, msg.contact.last_name].filter(Boolean).join(' ') || 'Клиент';
    const res = await createBooking(env, {
      name: name,
      phone: msg.contact.phone_number,
      service: st.service,
      day: st.day,
      start: st.start,
      clientChat: chat,
      clientKind: 'tg',
    });
    await setCstate(env, chat, {});
    await tgc(env, 'sendMessage', {
      chat_id: chat,
      text: res.ok
        ? '✅ Вы записаны!' +
          NL +
          NL +
          '📅 ' +
          ruDay(st.day) +
          NL +
          '🕐 ' +
          res.start +
          ' — ' +
          res.end +
          NL +
          '💅 ' +
          st.service +
          NL +
          NL +
          'Адрес: ул. 40-летия Октября, 15, кв. 24' +
          NL +
          'Если планы изменятся — позвоните: ' +
          PHONE
        : '❌ ' + res.error,
      reply_markup: { remove_keyboard: true },
    });
    if (!res.ok) await clientStart(env, chat);
    return;
  }

  if (msg && msg.text) {
    await clientStart(env, chat);
    return;
  }

  if (cb) {
    const data = cb.data || '';
    const st = await cstate(env, chat);

    // категория → услуги в ней
    if (data.startsWith('cg:')) {
      const k = parseInt(data.slice(3), 10);
      await setCstate(env, chat, {});
      await tgc(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      await tgc(env, 'editMessageText', {
        chat_id: chat,
        message_id: cb.message.message_id,
        text: CATALOG[k].name + ':',
        reply_markup: { inline_keyboard: asTg(serviceRows(k, 'cs:', 'cb:svc')) },
      });
      return;
    }
    if (data.startsWith('cs:') || data.startsWith('cm:')) {
      st.start = null;
      st.day = null;
      st.name = null;
      st.awaitPhone = false;
      if (data.startsWith('cs:')) st.service = SERVICE_NAMES[parseInt(data.slice(3), 10)];
      await tgc(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      if (!st.service) {
        await tgc(env, 'editMessageText', {
          chat_id: chat,
          message_id: cb.message.message_id,
          text: 'Выберите категорию:',
          reply_markup: { inline_keyboard: clientServiceButtons() },
        });
        return;
      }
      const [res] = await Promise.all([
        clientMonth(env, st.service, data.startsWith('cm:') ? data.slice(3) : null),
        setCstate(env, chat, st),
      ]);
      const v = clientMonthView(st.service, res);
      await tgc(env, 'editMessageText', {
        chat_id: chat,
        message_id: cb.message.message_id,
        text: v.text,
        reply_markup: { inline_keyboard: asTg(v.rows) },
      });
      return;
    }

    if (data === 'cb:svc') {
      await setCstate(env, chat, {});
      await tgc(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      await tgc(env, 'editMessageText', {
        chat_id: chat,
        message_id: cb.message.message_id,
        text: 'Выберите категорию:',
        reply_markup: { inline_keyboard: clientServiceButtons() },
      });
      return;
    }

    if ((data.startsWith('cd:') || data.startsWith('ct:')) &&
        (!DURATION[st.service] || (data.startsWith('ct:') && !st.day))) {
      await tgc(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      await clientStart(env, chat);
      return;
    }
    if (data.startsWith('cd:')) {
      st.day = data.slice(3);
      st.start = null;
      st.awaitPhone = false;
      st.name = null;
      await tgc(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      const [availability] = await Promise.all([
        freeSlots(env, st.day, st.service), setCstate(env, chat, st),
      ]);
      const view = clientTimeView(st, availability.slots || []);
      await tgc(env, 'editMessageText', {
        chat_id: chat, message_id: cb.message.message_id, text: view.text,
        reply_markup: { inline_keyboard: asTg(view.rows) },
      });
      return;
    }

    if (data.startsWith('ct:')) {
      await tgc(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      const choice = await selectClientTime(env, st, data);
      if (choice.error || !choice.slot) {
        await tgc(env, 'editMessageText', {
          chat_id:chat, message_id:cb.message.message_id,
          text:choice.error || 'Это время уже недоступно.' + NL + choice.text,
          reply_markup:{inline_keyboard:choice.error ? clientServiceButtons() : asTg(choice.rows)},
        });
        return;
      }
      await setCstate(env, chat, st);
      await tgc(env, 'editMessageText', {
        chat_id:chat, message_id:cb.message.message_id,
        text:st.service + ' · ' + priceText(PRICE[st.service]) + NL + ruDay(st.day) +
          ' · ' + choice.slot.start + '–' + choice.slot.end,
        reply_markup:{inline_keyboard:asTg([[{text:'← Изменить время',data:'cd:' + st.day},{text:'Другая услуга',data:'cb:svc'}]])},
      });
      await tgc(env, 'sendMessage', {
        chat_id: chat,
        text: 'Нажмите кнопку внизу — номер подставится сам.',
        reply_markup: {
          keyboard: [[{ text: '📞 Отправить мой номер', request_contact: true }]],
          resize_keyboard: true,
          one_time_keyboard: true,
        },
      });
      return;
    }
  }
}

// ---------- напоминания ----------

/* Раз в день: клиентам, записанным через бота, — напоминание накануне,
   мастеру — расписание на сегодня. Неявки чаще всего от забывчивости,
   и одно сообщение накануне снимает большую их часть. */
/* Сообщение клиенту в тот мессенджер, через который он записался.
   true — только если мессенджер подтвердил доставку: иначе запись
   не помечаем, и следующий запуск попробует ещё раз. */
async function sendToClient(env, b, text) {
  if (b.client_kind === 'tg' && env.TG_CLIENT_TOKEN) {
    const j = await tgc(env, 'sendMessage', { chat_id: b.client_chat, text: text });
    return !!(j && j.ok);
  }
  if (b.client_kind === 'max' && env.MAX_CLIENT_TOKEN) {
    const j = await maxcSend(env, b.client_chat, text);
    // успешный ответ — {message: {...}}; ошибка — {code, message: 'текст'}
    return !!(j && j.message && typeof j.message === 'object');
  }
  return false;
}

async function sendReminders(env, утро) {
  const now = nowEkb();

  /* Напоминание за сутки — единственное, по просьбе мастера (трёхчасовое убрано).
     Смотрим завтрашний день и шлём тем, кому ещё не отправляли. Окно с 10:00
     до 11:00: не будим человека, а запуск каждые полчаса даёт вторую попытку,
     если мессенджер в первый раз не ответил. Записи с сайта без чата сюда
     не попадают — написать им некуда. */
  const tomorrow = new Date(Date.now() + EKB * 60000 + 86400000).toISOString().slice(0, 10);
  let sent = 0;
  if (now.min >= 600 && now.min < 660) {
    const d = await env.DB.prepare(
      'SELECT id, day, start_min, end_min, service, client_chat, client_kind FROM bookings ' +
        "WHERE day = ? AND status != 'cancelled' AND reminded_day = 0 AND client_chat IS NOT NULL",
    )
      .bind(tomorrow)
      .all();
    for (const b of d.results) {
      const text =
        'Напоминаем о записи 🌸' + NL + NL +
        '📅 завтра, ' + ruDay(b.day) + NL +
        '🕐 ' + hhmm(b.start_min) + ' — ' + hhmm(b.end_min) + NL +
        '💅 ' + b.service + NL + NL +
        'Студия «Море красок», ул. 40-летия Октября, 15, кв. 24' + NL +
        'Если планы изменились, позвоните: ' + PHONE;
      try {
        if (await sendToClient(env, b, text)) {
          await env.DB.prepare('UPDATE bookings SET reminded_day = 1 WHERE id = ?').bind(b.id).run();
          sent++;
        } else {
          console.log('Напоминание за сутки ' + b.id + ' не доставлено (' + b.client_kind + ')');
        }
      } catch (e) {
        console.log('Напоминание за сутки ' + b.id + ': ' + e.message);
      }
    }
  }

  // мастеру — что сегодня; только в утренний запуск
  if (!утро) return { напомнили: sent, записей_сегодня: null };
  const today = await env.DB.prepare(
    'SELECT id, start_min, end_min, service FROM bookings ' +
      "WHERE day = ? AND status != 'cancelled' ORDER BY start_min",
  )
    .bind(now.day)
    .all();
  if (today.results.length) {
    // имена приходят из российского хранилища
    const todayRows = await withPersonal(env, today.results);
    let out = 'Доброе утро! Сегодня, ' + ruDay(now.day) + ':' + NL;
    for (const b of todayRows) {
      out +=
        NL +
        hhmm(b.start_min) +
        '–' +
        hhmm(b.end_min) +
        '  ' +
        b.service +
        NL +
        '   ' +
        b.name +
        ', ' +
        b.phone +
        (b.note ? NL + '   💬 ' + b.note : '');
    }
    if (env.TG_TOKEN && env.TG_ADMIN_ID) {
      await tg(env, 'sendMessage', { chat_id: env.TG_ADMIN_ID, text: out });
    }
    const mc = await getSetting(env, 'max_chat');
    if (env.MAX_TOKEN && mc) await maxSend(env, mc, out);
  }
  return { напомнили: sent, записей_сегодня: today.results.length };
}

// ---------- планер дня ----------

/* Страница на замену планеру из «Lubava»: лента дня с 8:00 до 20:00,
   занятые часы блоками, свободные — нажимаются и открывают быстрое добавление.
   Отдаёт её сам сервер по ссылке с ключом: на статическом сайте пароль
   спрятать негде, а здесь проверка происходит до отдачи страницы. */

async function planerKey(env) {
  let k = await getSetting(env, 'planer_key');
  if (!k) {
    k = crypto.randomUUID().replace(/-/g, '');
    await setSetting(env, 'planer_key', k);
  }
  return k;
}

function plannerServices(withServices) {
  return withServices ? SERVICE_NAMES.map((n, i) => ({
    имя: n, мин: DURATION[n], цена: PRICE[n], группа: CATALOG[SERVICE_CAT[i]].name,
  })) : [];
}

function plannerRow(b) {
  return {
    id: b.id, начало: b.start_min, конец: b.end_min,
    время: hhmm(b.start_min) + '–' + hhmm(b.end_min),
    услуга: b.service, пришёл: b.attended == null ? null : !!b.attended,
  };
}

// Один снимок на весь месяц, без запроса имён, телефонов или заметок.
async function monthData(env, day, withServices) {
  const month = day.slice(0, 7);
  const [open, off, visits] = await env.DB.batch([
    env.DB.prepare('SELECT ym FROM open_months WHERE ym = ?').bind(month),
    env.DB.prepare('SELECT day FROM off_days WHERE ym = ?').bind(month),
    env.DB.prepare('SELECT id, day, start_min, end_min, service, attended FROM bookings ' +
      "WHERE day BETWEEN ? AND ? AND status != 'cancelled' ORDER BY day, start_min")
      .bind(month + '-01', month + '-31'),
  ]);
  const days = {};
  const closed = new Set(off.results.map(r => +r.day));
  const last = new Date(Date.UTC(+month.slice(0,4), +month.slice(5), 0)).getUTCDate();
  for (let i = 1; i <= last; i++) {
    const d = month + '-' + String(i).padStart(2, '0');
    days[d] = { day: d, manual: true, подпись: ruDay(d), рабочий: !!open.results.length && !closed.has(i), записи: [] };
  }
  for (const b of visits.results) if (days[b.day]) days[b.day].записи.push(plannerRow(b));
  return { month, days, услуги: plannerServices(withServices) };
}

async function dayData(env, day, withServices) {
  const [rows, working] = await Promise.all([
    env.DB.prepare('SELECT id, start_min, end_min, service, attended FROM bookings ' +
      "WHERE day = ? AND status != 'cancelled' ORDER BY start_min")
      .bind(day).all().then(r => r.results.length ? withPersonal(env, r.results) : []),
    isWorkingDay(env, day),
  ]);
  return {
    day, manual: true, подпись: ruDay(day), рабочий: working,
    хранилище: rows.length && pdDown() ? 'недоступно' : 'ок',
    услуги: plannerServices(withServices),
    записи: rows.map(b => ({ ...plannerRow(b), имя: b.name, телефон: b.phone, пометка: b.note || '' })),
  };
}

function planerHtml() {
  return `<!DOCTYPE html><html lang="ru"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow"><title>Планер — Море красок</title>
<style>
:root{--bg:#faf7f4;--card:#fff;--ink:#1c1917;--ink2:#57534e;--ink3:#a8a29e;--line:#ebe4dc;
--rose:#d4a5a5;--rose2:#b27d7d;--soft:#f7ebeb;--ok:#1d7a3f;--okbg:#e7f6ec;--off:#c07816;--offbg:#fdf3e3}
*{margin:0;padding:0;box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{font:15px/1.5 -apple-system,system-ui,Roboto,sans-serif;background:var(--bg);color:var(--ink);padding-bottom:40px}
.top{position:sticky;top:0;z-index:5;background:rgba(250,247,244,.94);backdrop-filter:blur(12px);
border-bottom:1px solid var(--line);padding:12px 14px}
.nav{display:flex;align-items:center;gap:10px}
.nav button{flex:none;width:44px;height:44px;border:1px solid var(--line);background:var(--card);
border-radius:14px;font-size:19px;color:var(--ink)}
.nav .t{flex:1;text-align:center}
.nav .t b{display:block;font-size:16px}
.nav .t span{font-size:12px;color:var(--ink3)}
.badge{display:inline-block;margin-top:8px;padding:4px 12px;border-radius:99px;font-size:12px;font-weight:700}
.badge.w{background:var(--okbg);color:var(--ok)}
.badge.o{background:var(--offbg);color:var(--off)}
.wrap{padding:14px}
.row{display:flex;gap:10px;margin-bottom:6px}
.hh{flex:none;width:46px;font-size:12px;color:var(--ink3);font-weight:700;padding-top:12px}
.cell{flex:1;min-height:40px;border:1px dashed var(--line);border-radius:12px;background:var(--card);
display:flex;align-items:center;justify-content:center;color:var(--ink3);font-size:13px}
.cell.free:active{background:var(--soft);border-color:var(--rose)}
.bk{flex:1;border-radius:14px;padding:12px 14px;background:linear-gradient(135deg,#d4a5a5,#b27d7d);color:#fff;
box-shadow:0 6px 16px rgba(212,165,165,.35)}
.bk b{display:block;font-size:15px}
.bk .s{font-size:13px;opacity:.92}
.bk .p{font-size:13px;opacity:.92;margin-top:2px}
.bk .n{font-size:12.5px;opacity:.92;margin-top:6px;padding-top:6px;border-top:1px solid rgba(255,255,255,.3)}
.bk a{color:#fff}
.empty{text-align:center;color:var(--ink2);padding:28px 10px}
dialog{border:none;border-radius:20px;padding:0;width:min(420px,92vw);background:var(--card)}
dialog::backdrop{background:rgba(28,25,23,.45)}
.dlg{padding:20px}
.dlg h3{font-size:17px;margin-bottom:14px}
.dlg label{display:block;font-size:11px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;
color:var(--ink3);margin:12px 0 5px}
.dlg input,.dlg select{width:100%;padding:13px 14px;border:1px solid var(--line);border-radius:14px;
font:15px inherit;background:var(--bg);color:var(--ink)}
.btns{display:flex;gap:8px;margin-top:18px}
.btns button{flex:1;padding:14px;border:none;border-radius:14px;font:700 15px inherit;color:#fff;
background:linear-gradient(135deg,#d4a5a5,#b27d7d)}
.btns button.gray{background:var(--bg);color:var(--ink2);border:1px solid var(--line)}
.btns button.red{background:#c0392b}
.msg{padding:10px 14px;border-radius:12px;font-size:13.5px;margin-top:12px;display:none}
.msg.err{display:block;background:#fdeceb;color:#c0392b}
</style></head><body>
<div class="top">
  <div class="nav">
    <button id="prev" aria-label="Назад">←</button>
    <div class="t"><b id="dt">—</b><span id="cnt"></span></div>
    <button id="next" aria-label="Вперёд">→</button>
  </div>
  <div style="text-align:center"><span class="badge" id="wd"></span></div>
</div>
<div class="wrap" id="grid"></div>

<dialog id="add"><form class="dlg" method="dialog" id="addForm">
  <h3 id="addTitle">Новая запись</h3>
  <label>Услуга</label><select id="svc"></select>
  <label>Имя и фамилия</label><input id="nm" placeholder="Иванова Мария" maxlength="80">
  <label>Телефон</label><input id="ph" type="tel" placeholder="8 900 123-45-67" maxlength="30">
  <div class="msg" id="addMsg"></div>
  <div class="btns"><button type="button" class="gray" id="addCancel">Отмена</button>
  <button type="button" id="addOk">Записать</button></div>
</form></dialog>

<dialog id="info"><div class="dlg">
  <h3 id="infoTitle">Запись</h3>
  <div id="infoBody"></div>
  <div class="btns"><button type="button" class="gray" id="infoClose">Закрыть</button>
  <button type="button" class="red" id="infoDel">Отменить запись</button></div>
</div></dialog>

<script>
var KEY=new URLSearchParams(location.search).get('key');
var day=new URLSearchParams(location.search).get('day')||new Date(Date.now()+5*3600000).toISOString().slice(0,10);
var data=null,pickStart=null,pickId=null;
var FROM=480,TO=1200,STEP=30;
function hhmm(m){return String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0')}
// 1 запись, 2 записи, 5 записей — иначе получается «1 записи»
function plural(n){
  if(!n)return 'записей нет';
  var d=n%10,dd=n%100;
  if(d===1&&dd!==11)return n+' запись';
  if(d>=2&&d<=4&&(dd<12||dd>14))return n+' записи';
  return n+' записей';
}
function shift(n){var p=day.split('-');var d=new Date(Date.UTC(+p[0],+p[1]-1,+p[2]));d.setUTCDate(d.getUTCDate()+n);
  day=d.toISOString().slice(0,10);load()}
function api(path,opts){return fetch('/planer/'+path+'?key='+encodeURIComponent(KEY)+'&day='+day,opts).then(function(r){return r.json()})}

function load(){
  api('data').then(function(d){
    data=d;
    document.getElementById('dt').textContent=d.подпись;
    document.getElementById('cnt').textContent=plural(d.записи.length);
    var wd=document.getElementById('wd');
    wd.textContent=d.рабочий?'рабочий день':'выходной';
    wd.className='badge '+(d.рабочий?'w':'o');
    var svc=document.getElementById('svc');
    svc.innerHTML=d.услуги.map(function(s){return '<option value="'+s.имя+'">'+s.имя+' · '+s.мин+' мин</option>'}).join('');
    draw();
  });
}

function draw(){
  var g=document.getElementById('grid');g.innerHTML='';
  if(!data.рабочий&&!data.записи.length){g.innerHTML='<p class="empty">В этот день вы не работаете.<br>Записей нет.</p>';return}
  var m=FROM;
  while(m<TO){
    var bk=data.записи.find(function(b){return b.начало===m});
    var busy=data.записи.find(function(b){return m>=b.начало&&m<b.конец});
    var row=document.createElement('div');row.className='row';
    row.innerHTML='<div class="hh">'+hhmm(m)+'</div>';
    if(bk){
      var el=document.createElement('div');el.className='bk';el.dataset.id=bk.id;
      el.innerHTML='<b>'+esc(bk.имя)+'</b><span class="s">'+esc(bk.услуга)+' · '+bk.время+'</span>'+
        '<div class="p">'+esc(bk.телефон)+'</div>'+(bk.пометка?'<div class="n">'+esc(bk.пометка)+'</div>':'');
      row.appendChild(el);
      m=bk.конец;
    }else if(busy){
      m+=STEP;continue;
    }else{
      var c=document.createElement('div');c.className='cell free';c.dataset.min=m;c.textContent='свободно';
      row.appendChild(c);m+=STEP;
    }
    g.appendChild(row);
  }
}
function esc(s){return String(s||'').replace(/[<>&]/g,function(c){return {'<':'&lt;','>':'&gt;','&':'&amp;'}[c]})}

document.getElementById('prev').onclick=function(){shift(-1)};
document.getElementById('next').onclick=function(){shift(1)};

document.getElementById('grid').addEventListener('click',function(e){
  var free=e.target.closest('.cell.free');
  if(free){pickStart=+free.dataset.min;
    document.getElementById('addTitle').textContent='Запись на '+hhmm(pickStart);
    document.getElementById('addMsg').className='msg';
    document.getElementById('add').showModal();return}
  var bk=e.target.closest('.bk');
  if(bk){var b=data.записи.find(function(x){return x.id==bk.dataset.id});pickId=b.id;
    document.getElementById('infoTitle').textContent=b.имя;
    document.getElementById('infoBody').innerHTML='<p>'+esc(b.услуга)+'<br>'+b.время+'</p>'+
      '<p style="margin-top:8px"><a href="tel:'+esc(b.телефон)+'">'+esc(b.телефон)+'</a></p>'+
      (b.пометка?'<p style="margin-top:8px;color:#57534e">'+esc(b.пометка)+'</p>':'');
    document.getElementById('info').showModal()}
});
document.getElementById('addCancel').onclick=function(){document.getElementById('add').close()};
document.getElementById('infoClose').onclick=function(){document.getElementById('info').close()};

document.getElementById('addOk').onclick=function(){
  var body={start:pickStart,service:document.getElementById('svc').value,
    name:document.getElementById('nm').value.trim(),phone:document.getElementById('ph').value.trim()};
  api('add',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
    .then(function(r){
      if(r.ok){document.getElementById('add').close();
        document.getElementById('nm').value='';document.getElementById('ph').value='';load()}
      else{var m=document.getElementById('addMsg');m.className='msg err';m.textContent=r.error||'Не получилось'}
    });
};
document.getElementById('infoDel').onclick=function(){
  api('cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:pickId})})
    .then(function(){document.getElementById('info').close();load()});
};
load();
</script></body></html>`;
}

// ---------- Telegram ----------

async function tg(env, method, payload) {
  const r = await fetch('https://api.telegram.org/bot' + env.TG_TOKEN + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const j = await r.json();
  if (!j.ok) console.log('Telegram ' + method + ': ' + j.description);
  return j;
}

function tgKeyboard(rows) {
  return {
    inline_keyboard: rows.map(function (row) {
      return row.map(function (b) {
        return { text: b.text, callback_data: b.data };
      });
    }),
  };
}

async function tgShowMonth(env, chatId, messageId, sched, y, m) {
  const payload = {
    chat_id: chatId,
    text: monthText(sched, y, m),
    reply_markup: tgKeyboard(calendarButtons(sched, y, m)),
  };
  if (messageId) {
    payload.message_id = messageId;
    return tg(env, 'editMessageText', payload);
  }
  return tg(env, 'sendMessage', payload);
}

async function handleTelegram(env, update) {
  const msg = update.message;
  const cb = update.callback_query;
  const from = (msg && msg.from) || (cb && cb.from);
  const chatId = (msg && msg.chat && msg.chat.id) || (cb && cb.message.chat.id);
  if (!from || !chatId || String(from.id) !== String(chatId)) return;

  if (String(from.id) !== String(env.TG_ADMIN_ID)) {
    if (msg) {
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: 'Это служебный бот студии «Море красок».\n\nЗаписаться: ' + SITE + '\nПозвонить: ' + PHONE,
      });
    }
    return;
  }

  const now = new Date(Date.now() + EKB * 60000);

  if (msg && msg.text) {
    const raw = msg.text.trim();
    const cmd = raw.toLowerCase().split('@')[0];

    if (['сегодня','завтра','/today','/tomorrow'].includes(cmd)) {
      const [text] = await Promise.all([masterDay(env, cmd === 'завтра' || cmd === '/tomorrow'),clearState(env)]);
      await tg(env, 'sendMessage', {chat_id:chatId, text, reply_markup:MENU_TG});
      return;
    }
    // ---- нажатия кнопок меню ----
    if (raw === '✍️ Записать клиента') {
      await setState(env, { step: 'day' });
      const now2 = new Date(Date.now() + EKB * 60000);
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: 'Выберите день записи:',
        reply_markup: tgKeyboard(bookDayButtons(await loadSchedule(env), now2.getUTCFullYear(), now2.getUTCMonth())),
      });
      return;
    }
    if (raw === '📋 Мои записи') {
      await clearState(env);
      await tg(env, 'sendMessage', { chat_id: chatId, text: await upcomingText(env), reply_markup: MENU_TG });
      return;
    }
    if (raw === '📅 График') {
      await clearState(env);
      await tgShowMonth(env, chatId, null, await loadSchedule(env), now.getUTCFullYear(), now.getUTCMonth());
      return;
    }
    if (raw === '📓 Блокнот') {
      await tg(env, 'sendMessage', { chat_id: chatId, text: await notesText(env), reply_markup: MENU_TG });
      return;
    }
    if (raw === '📖 Планер дня' || cmd === '/planer' || cmd === 'планер') {
      const [key] = await Promise.all([planerKey(env), clearState(env)]);
      await tg(env, 'sendMessage', {
        chat_id: chatId, text: PLAN_HELP,
        reply_markup: { inline_keyboard: plannerLinks(key) },
      });
      return;
    }
    if (raw === '📱 Календарь на телефон') {
      const k = await calendarKey(env);
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text:
          'Записи в календаре телефона\n\n' +
          'Ссылка для подписки:\n' +
          SELF_URL +
          '/calendar.ics?key=' +
          k +
          '\n\n' +
          'Айфон: Настройки → Календарь → Учётные записи → Добавить → Другое → ' +
          'Подписной календарь → вставить ссылку.\n\n' +
          'Андроид: открыть calendar.google.com на компьютере → слева «Другие календари» → ' +
          '«Подписаться по URL» → вставить ссылку. В телефоне появится само.\n\n' +
          'Дальше записи будут добавляться в календарь без вашего участия.',
        reply_markup: MENU_TG,
      });
      return;
    }

    // ---- пошаговая запись: ждём имя и телефон ----
    const st = await getState(env);
    if (st.step === 'name' && !raw.startsWith('/')) {
      const res = await bookFromLine(env, st, raw);
      await clearState(env);
      await tg(env, 'sendMessage', { chat_id: chatId, text: res.text, reply_markup: MENU_TG });
      return;
    }

    if (cmd === '/start') {
      await clearState(env);
      // кнопки появляются под полем ввода и остаются там — печатать ничего не нужно
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text:
          'Здравствуйте!\n\nВнизу появились кнопки — всё делается нажатиями:\n\n' +
          '✍️ Записать клиента — если позвонили напрямую\n' +
          '📋 Мои записи — кто и когда придёт\n' +
          '📅 График — отметить выходные\n' +
          '📖 Планер дня — весь месяц, окна и контакты\n' +
          '📱 Календарь на телефон — ссылка для подписки',
        reply_markup: MENU_TG,
      });
    } else if (cmd === '/grafik' || cmd === '/график') {
      await tgShowMonth(env, chatId, null, await loadSchedule(env), now.getUTCFullYear(), now.getUTCMonth());
    } else if (cmd === '/zapisi' || cmd === '/записи') {
      await tg(env, 'sendMessage', { chat_id: chatId, text: await upcomingText(env) });
    } else if (cmd === '/zametki' || cmd === '/заметки') {
      await tg(env, 'sendMessage', { chat_id: chatId, text: await notesText(env) });
    } else if (cmd.startsWith('/')) {
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text:
          '/grafik — календарь, отметить выходные\n' +
          '/zapisi — ближайшие записи\n' +
          '/zametki — блокнот\n\n' +
          'Новые записи с сайта приходят сюда сами.\n' +
          'Любой текст без команды сохраняется в блокнот, а ответ на запись — прямо к ней.',
      });
    } else {
      // обычный текст — это заметка
      const reply = msg.reply_to_message && msg.reply_to_message.message_id;
      const b = await bookingByTgMessage(env, reply);
      if (b) {
        const note = await addNoteToBooking(env, b.id, msg.text.trim());
        await tg(env, 'sendMessage', { chat_id: chatId, text: '✅ Записал к этой записи:\n' + note });
      } else {
        await addFreeNote(env, msg.text.trim());
        await tg(env, 'sendMessage', {
          chat_id: chatId,
          text: '✅ Записал в блокнот. Посмотреть — /zametki',
        });
      }
    }
    return;
  }

  if (cb) {
    const data0 = cb.data || '';

    // ---- пошаговая запись клиента мастером ----
    if (data0.startsWith('bm:')) {
      const [yy, mm] = data0.slice(3).split('-').map(Number);
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      await tg(env, 'editMessageReplyMarkup', {
        chat_id: chatId,
        message_id: cb.message.message_id,
        reply_markup: tgKeyboard(bookDayButtons(await loadSchedule(env), yy, mm - 1)),
      });
      return;
    }
    if (data0.startsWith('bd:')) {
      await setState(env, { step: 'service', day: data0.slice(3) });
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      await tg(env, 'editMessageText', {
        chat_id: chatId,
        message_id: cb.message.message_id,
        text: '📅 ' + ruDay(data0.slice(3)) + '\n\nКакая услуга?',
        reply_markup: tgKeyboard(serviceButtons()),
      });
      return;
    }
    // категория услуг → список услуг в ней
    if (data0.startsWith('bg:')) {
      const k = data0.slice(3);
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      await tg(env, 'editMessageText', {
        chat_id: chatId,
        message_id: cb.message.message_id,
        text: k === 'all' ? 'Какая услуга?' : CATALOG[parseInt(k, 10)].name + ':',
        reply_markup: tgKeyboard(
          k === 'all' ? serviceButtons() : serviceRows(parseInt(k, 10), 'bs:', 'bg:all'),
        ),
      });
      return;
    }
    if (data0.startsWith('bs:')) {
      const st = await getState(env);
      st.service = SERVICE_NAMES[parseInt(data0.slice(3), 10)];
      if (!st.day || !DURATION[st.service]) {
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'Нажмите «Записать клиента» заново', show_alert: true });
        return;
      }
      st.step = 'slot';
      const [sb] = await Promise.all([
        slotButtons(env, st.day, st.service), setState(env, st),
        tg(env, 'answerCallbackQuery', { callback_query_id: cb.id }).catch(() => null),
      ]);
      await tg(env, 'editMessageText', {
        chat_id: chatId,
        message_id: cb.message.message_id,
        text:
          '📅 ' +
          ruDay(st.day) +
          '\n💅 ' +
          st.service +
          ' · ' +
          durText(DURATION[st.service]) +
          '\n\n' +
          (sb.count ? 'Во сколько?' : 'Свободного времени в этот день не осталось.'),
        reply_markup: tgKeyboard(
          sb.rows.length ? sb.rows : [[{ text: '← Другой день', data: 'bm:' + st.day.slice(0, 7) }]],
        ),
      });
      return;
    }
    if (data0.startsWith('bt:')) {
      const st = await getState(env);
      st.start = parseInt(data0.slice(3), 10);
      if (!st.day || !DURATION[st.service] || st.step !== 'slot' || !Number.isInteger(st.start)) {
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'Нажмите «Записать клиента» заново', show_alert: true });
        return;
      }
      st.step = 'name';
      await setState(env, st);
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      await tg(env, 'editMessageText', {
        chat_id: chatId,
        message_id: cb.message.message_id,
        text:
          '📅 ' +
          ruDay(st.day) +
          '\n🕐 ' +
          hhmm(st.start) +
          '\n💅 ' +
          st.service +
          '\n\nНапишите одним сообщением имя и телефон.\nНапример: Иванова 89001234567',
      });
      return;
    }

    // отмена записи — отдельная ветка, месяц перерисовывать не нужно
    if ((cb.data || '').startsWith('c:')) {
      const msg2 = await cancelBooking(env, parseInt(cb.data.slice(2), 10));
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'Отменено' });
      await tg(env, 'sendMessage', { chat_id: chatId, text: msg2 });
      return;
    }
    const res = await applyTap(env, cb.data || '');
    await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: res.toast || undefined });
    if (res.key) {
      // перечитываем график после правки, чтобы показать сохранённое, а не ожидаемое
      const fresh = await loadSchedule(env);
      const y = parseInt(res.key.slice(0, 4), 10),
        m = parseInt(res.key.slice(5), 10) - 1;
      await tgShowMonth(env, chatId, cb.message.message_id, fresh, y, m);
    }
  }
}

// ---------- МАКС ----------

async function maxApi(env, path, payload, query) {
  const url = MAX_API + path + (query ? query : '');
  const opts = {
    method: payload ? 'POST' : 'GET',
    headers: { Authorization: env.MAX_TOKEN },
  };
  if (payload) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(payload);
  }
  const r = await fetch(url, opts);
  const text = await r.text();
  if (!r.ok) console.log('MAX ' + path + ' -> ' + r.status + ' ' + text.slice(0, 200));
  try {
    return JSON.parse(text);
  } catch (e) {
    return { raw: text, status: r.status };
  }
}

function maxKeyboard(rows) {
  return [
    {
      type: 'inline_keyboard',
      payload: {
        buttons: rows.map(function (row) {
          return row.map(function (b) {
            if (b.url) return { type: 'link', text: b.text, url: b.url };
            return { type: 'callback', text: b.text.trim() || '·', payload: b.data };
          });
        }),
      },
    },
  ];
}

async function maxSend(env, chatId, text, rows) {
  const body = { text: text };
  if (rows) body.attachments = maxKeyboard(rows);
  return maxApi(env, '/messages', body, '?chat_id=' + encodeURIComponent(chatId));
}

async function handleMax(env, update) {
  const type = update.update_type || '';

  // сообщение боту
  if (type === 'message_created' && update.message) {
    const m = update.message;
    const chatId = m.recipient && m.recipient.chat_id;
    const userId = m.sender && m.sender.user_id;
    const text = ((m.body && m.body.text) || '').trim().toLowerCase();
    if (!chatId) return;

    // Доступ только к уже привязанному чату либо к настроенному администратору.
    const known = await getSetting(env, 'max_chat');
    const byId = env.MAX_ADMIN_ID && String(userId) === String(env.MAX_ADMIN_ID);
    if (m.recipient?.chat_type === 'chat' || m.recipient?.chat_type === 'channel') return;
    if (!known && byId) {
      await setSetting(env, 'max_chat', chatId);
    } else if (!byId && (!known || String(known) !== String(chatId))) {
      await maxSend(
        env,
        chatId,
        'Это служебный бот студии «Море красок».\n\nЗаписаться: ' + SITE + '\nПозвонить: ' + PHONE,
      );
      return;
    }

    if (text === '/start') {
      await clearState(env, 'max');
      await maxSend(env, chatId, 'Море красок · Расписание' + NL +
        'Выберите дату в планере. В разделе «График» можно отметить выходные.', MENU_MAX);
    } else if (text === 'планер' || text === '/planer') {
      const [key] = await Promise.all([planerKey(env),clearState(env, 'max')]);
      await maxSend(env,chatId,PLAN_HELP,plannerLinks(key));
    } else if (['сегодня','завтра','/today','/tomorrow'].includes(text)) {
      await maxSend(env,chatId,await masterDay(env, text === 'завтра' || text === '/tomorrow'),MENU_MAX);
    } else if (text === '/grafik' || text === 'график') {
      const t = new Date(Date.now() + EKB * 60000);
      const sc = await loadSchedule(env);
      await maxSend(env, chatId, monthText(sc, t.getUTCFullYear(), t.getUTCMonth()),
        calendarButtons(sc, t.getUTCFullYear(), t.getUTCMonth()));
    } else if (text === '/zapisi' || text === 'записи') {
      await maxSend(env, chatId, await upcomingText(env));
    } else if (text === '/zametki' || text === 'заметки') {
      await maxSend(env, chatId, await notesText(env));
    } else if (text.startsWith('/')) {
      await maxSend(
        env,
        chatId,
        '/grafik — календарь, отметить выходные\n' +
          '/zapisi — ближайшие записи\n' +
          '/zametki — блокнот\n\n' +
          'Новые записи с сайта приходят сюда сами.\n' +
          'Любой текст без команды сохраняется в блокнот.',
      );
    } else {
      const st = await getState(env, 'max');
      if (st.step === 'name') {
        // последний шаг записи клиента: имя и телефон одной строкой
        const res = await bookFromLine(env, st, (m.body && m.body.text) || '');
        await clearState(env, 'max');
        await maxSend(env, chatId, res.text, MENU_MAX);
      } else {
        // ответ на конкретное сообщение в МАКСе не отслеживаем — пишем в общий блокнот
        await addFreeNote(env, ((m.body && m.body.text) || '').trim());
        await maxSend(env, chatId, '✅ Записал в блокнот. Посмотреть — /zametki');
      }
    }
    return;
  }

  // нажатие кнопки
  if (type === 'message_callback' && update.callback) {
    const cbk = update.callback;
    const chatId = update.message && update.message.recipient && update.message.recipient.chat_id;
    const owner = await getSetting(env, 'max_chat');
    const admin = env.MAX_ADMIN_ID && String(cbk.user?.user_id) === String(env.MAX_ADMIN_ID);
    if (['chat','channel'].includes(update.message?.recipient?.chat_type)) return;
    if (!chatId || (!admin && (!owner || String(owner) !== String(chatId)))) return;
    const data = cbk.payload || '';

    // Подтверждение нажатия и загрузка содержимого идут параллельно.
    const query = '?callback_id=' + encodeURIComponent(cbk.callback_id);
    const ack = () => maxApi(env, '/answers', {}, query).catch(() => null);
    if (data === 'x') { await ack(); return; }
    const early = /^(menu:|b[mdgst]:)/.test(data) ? ack() : null;
    const step = (text, rows) => Promise.all([
      early, maxSend(env, chatId, text, rows?.length ? rows : undefined),
    ]);

    if (data === 'menu:zapis' || data.startsWith('bm:')) {
      const sc = await loadSchedule(env);
      let y, mo;
      if (data.startsWith('bm:')) {
        y = parseInt(data.slice(3, 7), 10);
        mo = parseInt(data.slice(8), 10) - 1;
      } else {
        const t = new Date(Date.now() + EKB * 60000);
        y = t.getUTCFullYear();
        mo = t.getUTCMonth();
      }
      await setState(env, { step: 'day' }, 'max');
      await step('Выберите день записи:', bookDayButtons(sc, y, mo));
      return;
    }

    if (data.startsWith('bd:')) {
      await setState(env, { step: 'service', day: data.slice(3) }, 'max');
      await step('📅 ' + ruDay(data.slice(3)) + NL + NL + 'Какая услуга?', serviceButtons());
      return;
    }

    // категория услуг → список услуг в ней
    if (data.startsWith('bg:')) {
      const k = data.slice(3);
      if (k === 'all') {
        await step('Какая услуга?', serviceButtons());
      } else {
        const ki = parseInt(k, 10);
        await step(CATALOG[ki].name + ':', serviceRows(ki, 'bs:', 'bg:all'));
      }
      return;
    }
    if (data.startsWith('bs:')) {
      const st = await getState(env, 'max');
      st.service = SERVICE_NAMES[parseInt(data.slice(3), 10)];
      if (!st.day || !DURATION[st.service]) {
        await step('Выберите дату в планере заново.', MENU_MAX);
        return;
      }
      st.step = 'slot';
      await setState(env, st, 'max');
      const sb = await slotButtons(env, st.day, st.service);
      await step(
        '📅 ' +
          ruDay(st.day) +
          NL +
          '💅 ' +
          st.service +
          ' · ' +
          durText(DURATION[st.service]) +
          ' · ' +
          priceText(PRICE[st.service]) +
          NL +
          NL +
          (sb.count ? 'Во сколько?' : 'Свободного времени в этот день не осталось.'),
        sb.rows.length ? sb.rows : [[{ text: '← Другой день', data: 'bm:' + st.day.slice(0, 7) }]],
      );
      return;
    }

    if (data.startsWith('bt:')) {
      const st = await getState(env, 'max');
      st.start = parseInt(data.slice(3), 10);
      if (!st.day || !DURATION[st.service] || st.step !== 'slot' || !Number.isInteger(st.start)) {
        await step('Выберите дату в планере заново.', MENU_MAX);
        return;
      }
      st.step = 'name';
      await setState(env, st, 'max');
      await step(
        '📅 ' +
          ruDay(st.day) +
          NL +
          '🕐 ' +
          hhmm(st.start) +
          NL +
          '💅 ' +
          st.service +
          NL +
          NL +
          'Напишите одним сообщением имя и телефон.' +
          NL +
          'Например: Иванова 89001234567',
        [],
      );
      return;
    }

    if (data.startsWith('menu:')) {
      const what = data.slice(5);
      let out = '';
      if (what === 'today' || what === 'tomorrow') {
        [out] = await Promise.all([masterDay(env, what === 'tomorrow'),clearState(env,'max')]);
      } else if (what === 'zapisi') {
        out = await upcomingText(env);
      } else if (what === 'zametki') {
        out = await notesText(env);
      } else if (what === 'planer') {
        const [key] = await Promise.all([planerKey(env),clearState(env, 'max')]);
        await step(PLAN_HELP, plannerLinks(key));
        return;
      } else if (what === 'cal') {
        const k = await calendarKey(env);
        out =
          'Ссылка для подписки на календарь:' +
          NL +
          SELF_URL +
          '/calendar.ics?key=' +
          k +
          NL +
          NL +
          'Айфон: Настройки → Календарь → Учётные записи → Добавить → Другое → Подписной календарь.' +
          NL +
          'Андроид: calendar.google.com на компьютере → «Другие календари» → «Подписаться по URL».';
      } else if (what === 'grafik') {
        const sc = await loadSchedule(env);
        const t = new Date(Date.now() + EKB * 60000);
        await step(monthText(sc, t.getUTCFullYear(), t.getUTCMonth()),
          calendarButtons(sc, t.getUTCFullYear(), t.getUTCMonth()));
        return;
      }
      await step(out || 'Выберите действие', MENU_MAX);
      return;
    }

    if (data.startsWith('c:')) {
      const msg2 = await cancelBooking(env, parseInt(data.slice(2), 10));
      await maxApi(
        env,
        '/answers',
        { message: { text: msg2 }, notification: 'Отменено' },
        '?callback_id=' + encodeURIComponent(cbk.callback_id),
      );
      return;
    }
    const res = await applyTap(env, data);
    if (res.key) {
      const fresh = await loadSchedule(env);
      const y = parseInt(res.key.slice(0, 4), 10),
        mo = parseInt(res.key.slice(5), 10) - 1;
      const text = monthText(fresh, y, mo);
      const buttons = calendarButtons(fresh, y, mo);
      const result = await maxApi(env, '/answers', {
        message: { text, attachments: maxKeyboard(buttons) }, notification: res.toast || undefined,
      }, query).catch(() => null);
      if (!result || result.code || result.success === false || result.status >= 400)
        await maxSend(env, chatId, text, buttons);
    }
  }
}

// ---------- заявка с сайта ----------

function clean(v, max) {
  return String(v == null ? '' : v)
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, max);
}

async function handleBooking(env, body) {
  const name = clean(body.name, 80);
  const phone = clean(body.phone, 30);
  const service = clean(body.service, 80);
  const date = clean(body.date, 20);

  if (!name || !phone) return { ok: false, error: 'Укажите имя и телефон' };
  if (clean(body.website, 50)) return { ok: false, error: 'Обновите страницу и повторите запись' };

  const lines = ['🔔 Новая заявка с сайта', '', '👤 ' + name, '📞 ' + phone];
  if (service) lines.push('💅 ' + service);
  if (date) lines.push('📅 ' + date);
  const text = lines.join('\n');

  // шлём в оба мессенджера; молчание одного не должно ронять заявку
  const jobs = [];
  if (env.TG_TOKEN && env.TG_ADMIN_ID) {
    jobs.push(
      tg(env, 'sendMessage', { chat_id: env.TG_ADMIN_ID, text: text }).catch(function (e) {
        console.log('TG: ' + e.message);
      }),
    );
  }
  if (env.MAX_TOKEN) {
    jobs.push(
      (async function () {
        const chat = await getSetting(env, 'max_chat');
        if (chat) await maxSend(env, chat, text);
      })().catch(function (e) {
        console.log('MAX: ' + e.message);
      }),
    );
  }
  await Promise.all(jobs);
  return { ok: true };
}

// ---------- служебное ----------

async function handleDiag(env) {
  async function probe(name, url, opts) {
    const t0 = Date.now();
    try {
      const r = await fetch(url, opts);
      return { что: name, итог: 'ответил ' + r.status, мс: Date.now() - t0 };
    } catch (e) {
      return { что: name, итог: 'ошибка: ' + e.message, мс: Date.now() - t0 };
    }
  }
  const sched = await loadSchedule(env);

  /* Проверка хранилища в России: пишем пробную запись, читаем обратно, стираем.
     Так видно не «ключ задан», а что цепочка работает целиком. */
  let pdCheck = 'не проверялось';
  if (env.PD_KEY) {
    const t0 = Date.now();
    const testId = 999999;
    const put = await pdCall(env, 'put', { id: testId, name: 'проверка', phone: '000', note: '' });
    const got = await pdLoad(env, testId);
    await pdDelete(env, testId);
    pdCheck = !put
      ? 'запись не прошла: ' + (pdLastError || 'функция не ответила')
      : got && got.name === 'проверка'
        ? 'работает, ' + (Date.now() - t0) + ' мс'
        : 'записалось, но не читается обратно';
  }

  // состояние вебхука клиентского бота: молчащий бот чаще всего означает,
  // что Telegram не может достучаться, а не ошибку в коде
  let clientHook = null;
  if (env.TG_CLIENT_TOKEN) {
    try {
      const r = await fetch('https://api.telegram.org/bot' + env.TG_CLIENT_TOKEN + '/getWebhookInfo');
      const j = await r.json();
      if (j.ok) {
        clientHook = {
          адрес: j.result.url || 'не задан',
          ждут_доставки: j.result.pending_update_count,
          последняя_ошибка: j.result.last_error_message || 'нет',
        };
      }
    } catch (e) {
      clientHook = 'ошибка: ' + e.message;
    }
  }

  // адрес клиентского бота — нужен, чтобы поставить ссылку на сайт
  let clientBot = null;
  if (env.TG_CLIENT_TOKEN) {
    try {
      const r = await fetch('https://api.telegram.org/bot' + env.TG_CLIENT_TOKEN + '/getMe');
      const j = await r.json();
      if (j.ok) clientBot = '@' + j.result.username;
    } catch (e) {
      clientBot = 'ошибка: ' + e.message;
    }
  }

  /* Чат мастера в МАКСе спрашиваем напрямую по его номеру, а не через список
     диалогов: список возвращает пустоту даже когда переписка есть, и по нему
     нельзя судить, дойдёт уведомление или нет. */
  let maxChatCheck = 'не проверялось';
  const savedChat = await getSetting(env, 'max_chat');
  if (env.MAX_TOKEN && savedChat) {
    try {
      const r = await fetch(MAX_API + '/chats/' + encodeURIComponent(savedChat), {
        headers: { Authorization: env.MAX_TOKEN },
      });
      const t = await r.text();
      maxChatCheck = r.ok ? 'чат доступен, уведомления дойдут' : 'HTTP ' + r.status + ': ' + t.slice(0, 120);
    } catch (e) {
      maxChatCheck = 'ошибка: ' + e.message;
    }
  } else if (!savedChat) {
    maxChatCheck = 'номер чата не сохранён';
  }

  /* Куда мессенджеры шлют сообщения ботам. Если адрес пустой или чужой,
     бот молчит, и снаружи это выглядит как «запись не работает». */
  async function tgHook(token) {
    if (!token) return 'нет токена';
    try {
      const j = await (await fetch('https://api.telegram.org/bot' + token + '/getWebhookInfo')).json();
      const w = j.result || {};
      return {
        адрес: w.url || 'НЕ ПРИВЯЗАН',
        ждут_доставки: w.pending_update_count,
        последняя_ошибка: w.last_error_message || 'нет',
      };
    } catch (e) {
      return 'ошибка: ' + e.message;
    }
  }
  async function maxHook(token) {
    if (!token) return 'нет токена';
    try {
      const j = await (await fetch(MAX_API + '/subscriptions', { headers: { Authorization: token } })).json();
      const subs = (j.subscriptions || []).map(function (x) {
        return x.url;
      });
      return subs.length ? subs : 'НЕ ПРИВЯЗАН';
    } catch (e) {
      return 'ошибка: ' + e.message;
    }
  }
  const hooks = {
    telegram_мастера: await tgHook(env.TG_TOKEN),
    max_мастера: await maxHook(env.MAX_TOKEN),
    max_клиентский: await maxHook(env.MAX_CLIENT_TOKEN),
  };

  /* Список диалогов /chats у МАКСа убран намеренно: он возвращает пустоту
     даже когда переписка с ботом есть, и по нему я однажды сделал неверный
     вывод, что мастер не заходила в бота. Проверка выше спрашивает конкретный
     чат по номеру и отвечает на настоящий вопрос — дойдёт ли уведомление. */

  return {
    чат_мастера_в_максе: maxChatCheck,
    хранилище_в_России: pdCheck,
    клиентский_бот: clientBot,
    вебхук_клиентского: clientHook,
    вебхуки: hooks,
    секреты: {
      TG_TOKEN: !!env.TG_TOKEN,
      TG_ADMIN_ID: !!env.TG_ADMIN_ID,
      MAX_TOKEN: !!env.MAX_TOKEN,
      ADMIN_KEY: !!env.ADMIN_KEY,
    },
    база: {
      месяцев_в_графике: Object.keys(sched.off).length,
      выходных_всего: Object.values(sched.off).reduce(function (a, b) {
        return a + b.length;
      }, 0),
      чат_макса: await getSetting(env, 'max_chat'),
    },
    связь: await Promise.all([
      probe('Telegram getMe', 'https://api.telegram.org/bot' + env.TG_TOKEN + '/getMe'),
      probe('Клиентский бот getMe', 'https://api.telegram.org/bot' + (env.TG_CLIENT_TOKEN || 'нет') + '/getMe'),
      probe('МАКС me', MAX_API + '/me', { headers: { Authorization: env.MAX_TOKEN || '' } }),
    ]),
  };
}

/* Разовая привязка вебхуков. Закрыта ключом, чтобы посторонний
   не мог перенаправить бота на свой адрес. */
async function handleSetup(env, url) {
  if (!env.ADMIN_KEY || url.searchParams.get('key') !== env.ADMIN_KEY) {
    return { ok: false, error: 'Нужен правильный ?key=' };
  }
  const base = url.origin;
  const out = {};
  if (env.TG_TOKEN) {
    const r = await fetch(
      'https://api.telegram.org/bot' + env.TG_TOKEN + '/setWebhook?url=' + encodeURIComponent(base + '/tg'),
    );
    out.telegram = await r.json();
  }
  if (env.TG_CLIENT_TOKEN) {
    const r = await fetch(
      'https://api.telegram.org/bot' +
        env.TG_CLIENT_TOKEN +
        '/setWebhook?url=' +
        encodeURIComponent(base + '/tgc'),
    );
    out.telegram_клиентский = await r.json();
  }
  if (env.MAX_TOKEN) {
    out.макс_мастера = await maxApi(env, '/subscriptions', {
      url: base + '/max',
      update_types: ['message_created', 'message_callback'],
    });
  }
  if (env.MAX_CLIENT_TOKEN) {
    out.макс_клиентский = await maxc(env, '/subscriptions', {
      url: base + '/maxc',
      update_types: ['bot_started', 'message_created', 'message_callback'],
    });
  }
  return out;
}

// ---------- точка входа ----------

// A recoverable schedule outside D1. No names, phones, chat ids, keys or messages.
// Use a separate, non-numeric namespace of the private object API. Contact objects
// stay in Yandex and can be joined by booking id even if the worker is down.
async function archiveObject(env, action, id, note) {
  const r = await fetch(PD_URL + action, {
    method:'POST', redirect:'manual', signal:AbortSignal.timeout(7000),
    headers:{'Content-Type':'application/json','X-Pd-Key':env.PD_KEY},
    body:JSON.stringify({id,note}),
  });
  if (!r.ok) throw Error('archive transport');
  const result = await r.json();
  if (!result.ok) throw Error('archive storage');
  return result.data;
}

async function archiveSchedule(env) {
  if (!env.PD_KEY) throw Error('storage not configured');
  const [bookings,months,days] = await env.DB.batch([
    env.DB.prepare('SELECT id,day,start_min,end_min,service,status,created_at,client_kind,reminded_day,attended,attended_at FROM bookings ORDER BY id'),
    env.DB.prepare('SELECT ym FROM open_months ORDER BY ym'),
    env.DB.prepare('SELECT ym,day FROM off_days ORDER BY ym,day'),
  ]);
  const rows=bookings.results;
  if (!rows.length || rows.some(b=>!Number.isSafeInteger(b.id)||!(b.start_min<b.end_min))) throw Error('archive invalid');
  const payload=JSON.stringify({schema:1,bookings:rows,months:months.results,days:days.results});
  const bytes=new TextEncoder().encode(payload);
  if (bytes.length>700000) throw Error('archive size');
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
  const key='archive_v1';
  const last=JSON.parse(await getSetting(env,key)||'{}');
  const day=nowEkb().day;
  // A reset or severe truncation must never age out the healthy rotation.
  if (last.count && rows.length<last.count*0.7) throw Error('archive large drop');
  const same=last.day===day && last.digest===digest;
  if (same) {
    const saved=await archiveObject(env,'get',last.id);
    let copy;
    try{copy=JSON.parse(saved?.note||'null')}catch{}
    if (copy?.payload===payload && copy.digest===digest && copy.version===last.version)
      return {changed:false, count:rows.length, at:last.at};
  }
  // Seven daily restore points and twelve intermediate checkpoints. Allocate
  // separate change slots even if simultaneous bookings finish out of order.
  const seq=await env.DB.prepare("INSERT INTO settings (k,v) VALUES ('archive_seq','1') ON CONFLICT(k) DO UPDATE SET v=CAST(v AS INTEGER)+1 RETURNING v").first();
  const version=Number(seq.v);
  const slot=last.day!==day?'d'+(Math.floor(Date.parse(day)/86400000)%7):'v'+(version%12);
  const id='mk_schedule_1_'+slot;
  const at=new Date().toISOString();
  const note=JSON.stringify({at,version,digest,payload});
  await archiveObject(env,'put',id,note);
  if ((await archiveObject(env,'get',id))?.note!==note) throw Error('archive readback');
  const meta=JSON.stringify({id,at,version,day,digest,count:rows.length});
  await env.DB.prepare("INSERT INTO settings (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v WHERE CAST(json_extract(settings.v,'$.version') AS INTEGER) < ?")
    .bind(key,meta,version).run();
  return {changed:true,count:rows.length,at};
}

function queueArchive(env,ctx) {
  // Always retry from a new, consistent DB snapshot on the next cron tick.
  if (ctx?.waitUntil) ctx.waitUntil(archiveSchedule(env).catch(()=>console.error('Schedule backup failed, will retry')));
}

async function channelStatus(env) {
  async function check(kind,token,path) {
    if (!token) return {configured:false};
    const request=async url=>{
      const r=await fetch(url,{headers:kind==='max'?{Authorization:token}:{},redirect:'manual',signal:AbortSignal.timeout(6500)});
      if (!r.ok) throw Object.assign(Error(),{status:r.status});
      return r.json();
    };
    try {
      if(kind==='tg'){
        const base='https://api.telegram.org/bot'+token;
        const [me,hook]=await Promise.all([request(base+'/getMe'),request(base+'/getWebhookInfo')]);
        return {online:!!me.ok,hook:hook.result?.url===SELF_URL+path,pending:hook.result?.pending_update_count,lastErrorAt:hook.result?.last_error_date||null};
      }
      const [me,hook]=await Promise.all([request(MAX_API+'/me'),request(MAX_API+'/subscriptions')]);
      const sub=hook.subscriptions?.find(s=>s.url===SELF_URL+path);
      return {online:!!me.user_id,hook:!!sub,callbacks:!!sub&&['message_callback','message_created'].every(k=>sub.update_types?.includes(k))};
    }catch(e){return {online:false,status:e.status||0}}
  }
  const [tg,tgc,max,maxc]=await Promise.all([
    check('tg',env.TG_TOKEN,'/tg'),check('tg',env.TG_CLIENT_TOKEN,'/tgc'),
    check('max',env.MAX_TOKEN,'/max'),check('max',env.MAX_CLIENT_TOKEN,'/maxc')]);
  return {tg,tgc,max,maxc};
}

export default {
  /* Задача идёт каждые полчаса: напоминания за сутки уходят с 10:00 до 11:00,
     и второй запуск в этом окне — повтор, если мессенджер не ответил.
     Уборка и утренняя сводка мастеру нужны раз в день, поэтому они по времени. */
  async scheduled(event, env, ctx) {
    queueArchive(env,ctx);
    const t = new Date(Date.now() + EKB * 60000);
    const утро = t.getUTCHours() === 8 && t.getUTCMinutes() < 30;

    try {
      const rem = await sendReminders(env, утро);
      console.log('Напоминания: ' + JSON.stringify(rem));
    } catch (e) {
      console.log('Напоминания упали: ' + e.message);
    }

    if (!утро) return;

    /* Записи с именами и телефонами храним полгода: этого хватает, чтобы
       узнать постоянного клиента, и телефоны не копятся годами. Заметки — год. */
    const cut = new Date(Date.now() - 182 * 86400000).toISOString().slice(0, 10);
    /* Сначала стираем имена и телефоны в российском хранилище, потом сами
       записи. Обратный порядок оставил бы файлы с телефонами без владельца:
       записи бы исчезли, а данные остались лежать. */
    const old = await env.DB.prepare('SELECT id FROM bookings WHERE day < ?').bind(cut).all();
    for (const row of old.results) await pdDelete(env, row.id);
    const cutNotes = new Date(Date.now() - 365 * 86400000).toISOString();
    const r = await env.DB.batch([
      env.DB.prepare('DELETE FROM bookings WHERE day < ?').bind(cut),
      env.DB.prepare('DELETE FROM notes WHERE created_at < ?').bind(cutNotes),
    ]);
    console.log('Очистка: записей ' + r[0].meta.changes + ', заметок ' + r[1].meta.changes);
  },

  async fetch(request, env, ctx) {
    // Bind dirty state to this request only, never to the shared environment.
    env=Object.create(env);
    const url = new URL(request.url);
    const path = url.pathname;

    /* Кому разрешено обращаться из браузера: боевой сайт и локальная копия
       для проверок. Чужому сайту заявку через браузер посетителя не отправить. */
    const origin = request.headers.get('Origin') || '';
    const allowed = origin === SITE || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    const cors = {
      'Access-Control-Allow-Origin': allowed ? origin : SITE,
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      Vary: 'Origin',
    };
    const json = function (data, status, extra) {
      return new Response(JSON.stringify(data, null, 1), {
        status: status || 200,
        headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, extra || {}),
      });
    };

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      if (path === '/ops/archive' || path === '/ops/channels') {
        const headers={'Cache-Control':'private, no-store'};
        if(!env.ADMIN_KEY||request.headers.get('X-Admin-Key')!==env.ADMIN_KEY)
          return json({ok:false},403,headers);
        if(request.method!==(path==='/ops/archive'?'POST':'GET'))return json({ok:false},405,headers);
        try{
          const info=path==='/ops/archive'?await archiveSchedule(env):await channelStatus(env);
          return json({ok:true,...info},200,headers);
        }catch(e){
          const reason=/^archive [a-z ]+$/.test(e.message)?e.message:String(e.message).startsWith('D1')?'database':'unavailable';
          return json({ok:false,reason},503,headers);
        }
      }
      if (path === '/schedule.json') {
        const sched = await loadSchedule(env);
        return json(sched, 200, Object.assign({ 'Cache-Control': 'public, max-age=120' }, cors));
      }

      // подписка календаря: ключ отдельный, в ссылке, и открывает только просмотр
      if (path === '/calendar.ics') {
        const k = await getSetting(env, 'cal_key');
        if (!k || url.searchParams.get('key') !== k) return new Response('Нет доступа', { status: 403 });
        return new Response(await calendarIcs(env), {
          headers: {
            'Content-Type': 'text/calendar; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'Content-Disposition': 'inline; filename="more-krasok.ics"',
          },
        });
      }

      // ---- планер дня, закрыт собственным ключом ----
      if (path === '/planer' || path.startsWith('/planer/')) {
        const k = await getSetting(env, 'planer_key');
        if (!k || url.searchParams.get('key') !== k) {
          return new Response('Нет доступа', { status: 403, headers: cors });
        }
        if (path === '/planer') {
          // страница переехала на сайт: там российский адрес и работа без сети
          return Response.redirect(SITE + '/planer.html?key=' + k, 302);
        }
        const day = url.searchParams.get('day') || nowEkb().day;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ error: 'Нужен день' }, 400, cors);

        cors['Cache-Control'] = 'private, no-store';
        if (path === '/planer/data' && url.searchParams.get('month') === '1')
          return json(await monthData(env, day, url.searchParams.get('svc') !== '0'), 200, cors);
        if (path === '/planer/data')
          return json(await dayData(env, day, url.searchParams.get('svc') !== '0'), 200, cors);

        // Шлюз пропускает POST /planer/add и /planer/cancel. Сохраняем также прямые пути.
        const action = path === '/planer/add' ? (url.searchParams.get('action') || 'add') : null;
        if (action && !['add','name','visit'].includes(action))
          return json({ ok:false, error:'Неизвестное действие' },400,cors);
        if (action === 'add' && request.method === 'POST') {
          const b = await request.json().catch(function () {
            return {};
          });
          // мастер записывает вручную — уведомлять её же о своей записи незачем
          const res = await createBooking(env, {
            name: b.name || 'Без имени',
            phone: b.phone || 'не указан',
            service: b.service,
            day: day,
            start: b.start,
            silent: true,
          }, ctx, {duration:b.duration, allowOff:b.allowOff});
          return json(res, res.ok ? 200 : 400, cors);
        }

        /* Вписать имя и телефон в уже созданную запись. Нужно после сбоя
           хранилища: запись в такие минуты создаётся, а имя сохранить
           некуда, и мастер вписывает его потом вручную. */
        if ((path === '/planer/name' || action === 'name') && request.method === 'POST') {
          const b = await request.json().catch(function () {
            return {};
          });
          const id = parseInt(b.id, 10);
          const row = await env.DB.prepare("SELECT id FROM bookings WHERE id = ? AND status != 'cancelled'").bind(id).first();
          if (!row) return json({ ok: false, error: 'Запись не найдена' }, 400, cors);
          const old = (await pdLoad(env, id)) || {};
          const ok = await pdSave(
            env,
            id,
            cleanField(b.name, 80) || old.name || '',
            cleanField(b.phone, 30) || old.phone || '',
            cleanField(b.note, 200) || old.note || '',
            true,
          );
          return json(
            ok ? { ok: true } : { ok: false, error: 'Хранилище пока недоступно — попробуйте позже' },
            ok ? 200 : 503,
            cors,
          );
        }

        /* Отметка «пришла / не пришла». Мастер ставит её в планере одним
           нажатием: иначе неявки остаются только у неё в голове. */
        if ((path === '/planer/visit' || action === 'visit') && request.method === 'POST') {
          const b = await request.json().catch(function () {
            return {};
          });
          const id = parseInt(b.id, 10);
          if (!Number.isSafeInteger(id) || ![true, false, 1, 0, null].includes(b.пришёл))
            return json({ok:false, error:'Проверьте отметку'},400,cors);
          const был = b.пришёл === true || b.пришёл === 1 ? 1 : b.пришёл === null ? null : 0;
          const r = await env.DB.prepare("UPDATE bookings SET attended = ?, attended_at = ? WHERE id = ? AND day = ? AND status != 'cancelled'")
            .bind(был, был === null ? null : new Date().toISOString(), id, day)
            .run();
          env.archiveDirty=true;
          return json({ ok: !!r.meta.changes, пришёл: был }, r.meta.changes ? 200 : 404, cors);
        }

        /* Удалить запись насовсем — для служебных и тестовых строк, которые
           не должны портить статистику. Отмена оставляет запись в базе,
           а здесь строка исчезает вместе с именем в хранилище. */
        if (path === '/planer/delete' && request.method === 'POST') {
          const b = await request.json().catch(function () {
            return {};
          });
          const id = parseInt(b.id, 10);
          await pdDelete(env, id);
          const r = await env.DB.prepare('DELETE FROM bookings WHERE id = ?').bind(id).run();
          env.archiveDirty=true;
          return json({ ok: !!r.meta.changes }, r.meta.changes ? 200 : 404, cors);
        }

        if (path === '/planer/cancel' && request.method === 'POST') {
          const b = await request.json().catch(function () {
            return {};
          });
          await cancelBooking(env, parseInt(b.id, 10));
          return json({ ok: true }, 200, cors);
        }
        return new Response('Не найдено', { status: 404, headers: cors });
      }

      /* Временная проверка: сколько кнопок принимает МАКС.
         Шлём в заведомо несуществующий чат — если клавиатура велика,
         ошибка придёт про неё, а не про чат, и мамин чат не засоряется. */
      if (path === '/diag' || path === '/diag/max') {
        if (!env.ADMIN_KEY || request.headers.get('X-Admin-Key') !== env.ADMIN_KEY) {
          return new Response('Нет доступа', { status: 403 });
        }
      }
      if (path === '/diag/max') {
        const cases = {
          'обычные кнопки': [[{ text: '1', data: 'a' }, { text: '2', data: 'b' }]],
          'текст из пробела': [[{ text: ' ', data: 'x' }, { text: '2', data: 'b' }]],
          'пустой текст': [[{ text: '', data: 'x' }, { text: '2', data: 'b' }]],
          'точка вместо пробела': [[{ text: '·', data: 'x' }, { text: '2', data: 'b' }]],
          'одинаковый data у двух': [[{ text: '1', data: 'x' }, { text: '2', data: 'x' }]],
          'настоящий календарь': null,
        };
        const t0 = Date.now();
        const sc = await loadSchedule(env);
        const tLoad = Date.now() - t0;
        const t = new Date();
        const cal = bookDayButtons(sc, t.getUTCFullYear(), t.getUTCMonth());
        const t1 = Date.now();
        await setState(env, { step: 'проверка' });
        const tState = Date.now() - t1;

        const out = [{ шаг: 'чтение графика из базы', мс: tLoad }, { шаг: 'запись состояния', мс: tState }];

        // тот же метод, которым бот отвечает на нажатия
        for (const [имя, rows] of [
          ['ответ: маленькая клавиатура', [[{ text: '1', data: 'a' }]]],
          ['ответ: календарь целиком', cal],
        ]) {
          const t2 = Date.now();
          const r = await maxApi(
            env,
            '/answers',
            { message: { text: 'тест', attachments: maxKeyboard(rows) } },
            '?callback_id=zzz',
          );
          out.push({ шаг: имя, мс: Date.now() - t2, ответ: JSON.stringify(r).slice(0, 200) });
        }
        return json(out);
      }

      /* Витрина для анализа: только агрегаты — сколько записей, по каким
         каналам, как рано записываются, доходят ли напоминания. Имён
         и телефонов здесь нет и быть не может: они в российском хранилище,
         а в этой базе их нет вовсе. Ключ — тот же, что у планера. */
      /* Разовая правка таблицы: колонка явки. Без неё нельзя считать неявки —
         отмена и неявка это разное: отменённое время мастер успевает занять. */
      if (path === '/migrate') {
        const pk = await getSetting(env, 'planer_key');
        if (!pk || url.searchParams.get('key') !== pk) {
          return new Response('Нет доступа', { status: 403, headers: cors });
        }
        const cols = await env.DB.prepare('PRAGMA table_info(bookings)').all();
        const есть = cols.results.some(function (c) {
          return c.name === 'attended';
        });
        if (!есть) {
          await env.DB.batch([
            env.DB.prepare('ALTER TABLE bookings ADD COLUMN attended INTEGER'),
            env.DB.prepare('ALTER TABLE bookings ADD COLUMN attended_at TEXT'),
          ]);
        }
        return json({ ok: true, добавлено: !есть }, 200, cors);
      }

      /* Построчная выгрузка для анализа. Персональных данных здесь нет:
         имя и телефон лежат в российском хранилище, а в этой базе их нет.
         Отдаём только то, из чего строятся витрины: когда записались,
         на когда, что за услуга, чем закончилось. */
      if (path === '/export') {
        const pk = await getSetting(env, 'planer_key');
        if (!pk || url.searchParams.get('key') !== pk) {
          return new Response('Нет доступа', { status: 403, headers: cors });
        }
        const r = await env.DB.prepare(
          'SELECT id, day, start_min, end_min, service, status, created_at, ' +
            'client_kind, reminded_day, attended, attended_at FROM bookings ORDER BY id',
        ).all();
        return json({ строк: r.results.length, записи: r.results }, 200, cors);
      }

      if (path === '/stats') {
        const pk = await getSetting(env, 'planer_key');
        if (!pk || url.searchParams.get('key') !== pk) {
          return new Response('Нет доступа', { status: 403, headers: cors });
        }
        const [cols, byMonth, byStatus, byChannel, byService, lead, rem, visits] = await env.DB.batch([
          env.DB.prepare('PRAGMA table_info(bookings)'),
          env.DB.prepare(
            "SELECT substr(day,1,7) AS месяц, count(*) AS всего, " +
              "sum(CASE WHEN status='cancelled' THEN 1 ELSE 0 END) AS отменено, " +
              "sum(CASE WHEN client_chat IS NULL THEN 1 ELSE 0 END) AS без_чата " +
              'FROM bookings GROUP BY месяц ORDER BY месяц',
          ),
          env.DB.prepare('SELECT status AS статус, count(*) AS сколько FROM bookings GROUP BY status'),
          env.DB.prepare(
            "SELECT coalesce(client_kind,'сайт_или_мастер') AS канал, count(*) AS сколько FROM bookings GROUP BY канал",
          ),
          env.DB.prepare(
            "SELECT service AS услуга, count(*) AS сколько FROM bookings WHERE status != 'cancelled' " +
              'GROUP BY service ORDER BY сколько DESC LIMIT 15',
          ),
          env.DB.prepare(
            "SELECT round(avg(julianday(day) - julianday(substr(created_at,1,10))),2) AS дней_вперёд, " +
              'min(created_at) AS первая, max(created_at) AS последняя FROM bookings',
          ),
          env.DB.prepare(
            'SELECT count(*) AS с_чатом, sum(reminded_day) AS напомнили FROM bookings WHERE client_chat IS NOT NULL',
          ),
          env.DB.prepare(
            "SELECT substr(day,1,7) AS месяц, " +
              'sum(CASE WHEN attended = 1 THEN 1 ELSE 0 END) AS пришли, ' +
              'sum(CASE WHEN attended = 0 THEN 1 ELSE 0 END) AS не_пришли, ' +
              "sum(CASE WHEN attended IS NULL AND status != 'cancelled' THEN 1 ELSE 0 END) AS без_отметки " +
              'FROM bookings GROUP BY месяц ORDER BY месяц',
          ),
        ]);
        return json(
          {
            колонки: cols.results.map(function (c) {
              return c.name;
            }),
            по_месяцам: byMonth.results,
            по_статусам: byStatus.results,
            по_каналам: byChannel.results,
            топ_услуг: byService.results,
            горизонт: lead.results[0],
            напоминания: rem.results[0],
            явка: visits.results,
          },
          200,
          cors,
        );
      }

      if (path === '/diag') return json(await handleDiag(env));
      if (path === '/setup') return json(await handleSetup(env, url));

      // свободные окна под услугу на конкретный день
      if (path === '/slots') {
        const day = url.searchParams.get('day') || '';
        const service = url.searchParams.get('service') || '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ error: 'Нужен день' }, 400, cors);
        return json(await freeSlots(env, day, service), 200, cors);
      }

      // занятое время — только часы, без имён и телефонов
      if (path === '/busy') {
        const day = url.searchParams.get('day') || '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ error: 'Нужен день' }, 400, cors);
        const busy = await busyOn(env, day);
        return json(
          {
            busy: busy.map(function (b) {
              return { start: hhmm(b.start_min), end: hhmm(b.end_min) };
            }),
          },
          200,
          cors,
        );
      }

      if (path === '/book' && request.method === 'POST') {
        const body = await request.json().catch(function () {
          return {};
        });
        /* с выбранным временем — бронь; без него — просто просьба перезвонить.
           Из формы берём только её поля: silent и чат клиента ставят сами боты,
           и снаружи их подсунуть нельзя — иначе мастер не узнала бы о записи. */
        const form = {
          name: body.name,
          phone: body.phone,
          service: body.service,
          day: body.day,
          start: body.start,
          website: body.website,
        };
        const res =
          form.day && form.start != null ? await createBooking(env, form, ctx) : await handleBooking(env, body);
        return json(res, res.ok ? 200 : 400, cors);
      }

      // вебхуки: всегда отвечаем 200, иначе мессенджер шлёт одно и то же по кругу
      if (path === '/tg' && request.method === 'POST') {
        const body = await request.json().catch(function () {
          return {};
        });
        await handleTelegram(env, body);
        return new Response('ok');
      }
      if (path === '/maxc' && request.method === 'POST') {
        const body = await request.json().catch(function () {
          return {};
        });
        if (env.MAX_CLIENT_TOKEN) await handleMaxClient(env, body);
        return new Response('ok');
      }

      if (path === '/tgc' && request.method === 'POST') {
        const body = await request.json().catch(function () {
          return {};
        });
        if (env.TG_CLIENT_TOKEN) await handleClientBot(env, body);
        return new Response('ok');
      }
      if (path === '/max' && request.method === 'POST') {
        const body = await request.json().catch(function () {
          return {};
        });
        await handleMax(env, body);
        return new Response('ok');
      }

      return new Response('Море красок', { status: 200 });
    } catch (e) {
      console.log('Ошибка: ' + e.stack);
      if (path.startsWith('/planer/')) return json({ok:false, error:'Не удалось получить ответ планера'}, 503, cors);
      if (path === '/book')
        return json({ ok: false, error: 'Не удалось отправить. Позвоните: ' + PHONE }, 500, cors);
      return new Response('ok'); // мессенджеру всё равно отвечаем успехом
    } finally {
      if(env.archiveDirty)queueArchive(env,ctx);
    }
  },
};
