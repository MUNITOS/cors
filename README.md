# MUNITOS CORS Gateway

دروازهٔ CORS مبتنی بر **Cloudflare Workers** با مدیریت Session و Cookie Jar سمت سرور، کنترل Redirect، Streaming، محدودیت مصرف، Service Registry، SDK مرورگر و WebSocket برای درخواست‌های دسته‌ای.

> **ساختار پروژه عمداً Flat و پنج‌فایلی است.** هر پنج فایل مستقیماً در ریشهٔ مخزن GitHub قرار می‌گیرند؛ پوشهٔ `src` یا پوشهٔ والد را آپلود نکنید.

```text
/
├── README.md
├── index.js
├── package.json
├── test.js
└── wrangler.jsonc
```

---

## ۱. نصب روی Cloudflare از طریق GitHub

1. فایل ZIP را استخراج کنید. باید همین پنج فایل را مستقیماً ببینید.
2. یک Repository در GitHub بسازید و **خود پنج فایل** را در ریشهٔ Repository آپلود کنید.
3. در Cloudflare وارد **Workers & Pages → Create application → GitHub** شوید.
4. حساب GitHub را متصل و Repository را انتخاب کنید.
5. تنظیمات Build را به این شکل قرار دهید:

   | تنظیم | مقدار |
   |---|---|
   | Root directory | `/` (ریشهٔ Repository) |
   | Build command | `npm test` |
   | Deploy command | `npm run deploy` |

6. گزینهٔ **Save and Deploy** را بزنید. نام Worker باید با مقدار `name` در `wrangler.jsonc` یعنی `munitos-cors-gateway` هماهنگ باشد.
7. پس از Deploy، آدرس Worker شبیه `https://munitos-cors-gateway.<subdomain>.workers.dev` خواهد بود.
8. سلامت سرویس را در این مسیر بررسی کنید:

```text
https://YOUR-WORKER.workers.dev/health
```

پاسخ سالم شبیه این است:

```json
{
  "ok": true,
  "service": "MUNITOS CORS Gateway",
  "version": "1.1.0",
  "durableState": true,
  "services": ["jsonplaceholder"]
}
```

**ساخت منابع:** Binding و کلاس Durable Object به نام `StateStore` در `wrangler.jsonc` تعریف شده‌اند. Wrangler از بخش `exports` برای ثبت Durable Object با SQLite استفاده می‌کند؛ بنابراین برای این نسخه نیازی به ساخت دستی D1، KV، Redis، شناسهٔ دیتابیس یا Namespace نیست. وضعیت Session، Cookie Jar و Rate Limit در Durable Object ذخیره می‌شود.

### اجرای محلی (اختیاری)

Node.js و npm لازم است. در پوشهٔ پروژه اجرا کنید:

```bash
npm install --no-package-lock
npm test
npm run dev
```

برای Deploy دستی:

```bash
npm run deploy
```

`npm install --no-package-lock` از ساخت `package-lock.json` جلوگیری می‌کند تا پوشه همچنان پنج فایل اصلی داشته باشد. اجرای Deploy واقعی به احراز هویت Cloudflare نیاز دارد.

---

## ۲. قبل از اولین استفاده: دامنه‌های مجاز

برای جلوگیری از تبدیل‌شدن سرویس به Open Proxy، مقصدهای پیش‌فرض محدود شده‌اند. در `wrangler.jsonc` مقدار `vars.CONFIG_YAML` را پیدا کنید. در نسخهٔ فعلی فقط این دامنه مجاز است:

```yaml
target_allowlist:
  - jsonplaceholder.typicode.com
```

دامنهٔ API خود را به فهرست اضافه کنید و دوباره Deploy کنید:

```yaml
target_allowlist:
  - jsonplaceholder.typicode.com
  - api.example.com
  - services.example.org
```

برای مسدودکردن مقصد مشخص از `target_blocklist` استفاده کنید:

```yaml
target_blocklist:
  - blocked.example.com
```

Blocklist بر Allowlist اولویت دارد. در تنظیمات مقصد، فقط دامنه‌هایی را وارد کنید که اجازهٔ استفاده از آن‌ها را دارید.

### کلید API اختیاری

برای محافظت از Proxy، از تنظیمات Worker در Cloudflare یک **Secret** با نام `API_KEY` بسازید. مقدار آن را در `wrangler.jsonc` یا GitHub قرار ندهید.

درخواست‌های محافظت‌شده باید این هدر را بفرستند:

```http
X-API-Key: YOUR_PROXY_SECRET
```

این کلید برای احراز هویت با خود Gateway است؛ به مقصد نهایی ارسال نمی‌شود. اگر API مقصد به کلید جداگانه نیاز دارد، از `X-Upstream-API-Key` استفاده کنید تا Gateway آن را به `X-API-Key` مقصد تبدیل کند.

**هشدار:** کلید محرمانهٔ مشترک را داخل JavaScript مرورگر قرار ندهید. کد مرورگر برای بازدیدکننده قابل مشاهده است. در صورت فعال‌بودن `API_KEY`، درخواست‌های دارای کلید را از Backend خودتان بفرستید.

---

## ۳. سریع‌ترین روش استفاده

ابتدا آدرس Worker را در برنامه تعریف کنید:

```js
const PROXY = 'https://YOUR-WORKER.workers.dev';
```

### مثال اول: GET ساده

```js
const target = 'https://jsonplaceholder.typicode.com/posts/1';
const response = await fetch(`${PROXY}/cors/${encodeURIComponent(target)}`);

if (!response.ok) {
  const error = await response.json();
  throw new Error(error.error?.message || `Proxy failed: ${response.status}`);
}

const post = await response.json();
console.log(post);
```

در این مدل، URL مقصد باید با `encodeURIComponent` کدگذاری شود. Gateway از طرف سرور درخواست را به API مقصد می‌فرستد و پاسخ موفق را با Status و Body اصلی مقصد برمی‌گرداند؛ هدرهای CORS و اطلاعات تشخیصی Gateway نیز اضافه می‌شوند.

### مثال دوم: JSON Envelope (پیشنهادی برای برنامه‌ها)

در این روش درخواست را به `POST /api/proxy` می‌فرستید و مشخصات درخواست مقصد را در JSON قرار می‌دهید:

```js
const response = await fetch(`${PROXY}/api/proxy`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    url: 'https://jsonplaceholder.typicode.com/posts',
    method: 'POST',
    mode: 'cors',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: {
      title: 'Hello from MUNITOS',
      body: 'Example post',
      userId: 1
    },
    redirect: 'follow'
  })
});

const result = await response.json();
console.log('HTTP status:', response.status);
console.log('Final URL:', response.headers.get('X-Final-URL'));
console.log('Upstream result:', result);
```

نکتهٔ مهم: **بدنهٔ درخواست Envelope از نوع JSON است، اما پاسخ موفق، پاسخ خام API مقصد است؛ در پاسخ موفق آن را داخل یک JSON Envelope دیگر نمی‌پیچیم.** خطاهای خود Gateway در قالب JSON استاندارد برمی‌گردند.

فیلدهای قابل استفاده در Envelope:

| فیلد | کاربرد |
|---|---|
| `url` | نشانی مطلق HTTP یا HTTPS مقصد؛ خارج از Service mode الزامی است |
| `method` | `GET`، `POST`، `OPTIONS`، `HEAD`، `PUT`، `PATCH` یا `DELETE` |
| `mode` | `passthrough`، `cors`، `session` یا `service` |
| `headers` | هدرهای درخواست مقصد؛ فقط هدرهای مجاز فوروارد می‌شوند |
| `body` | متن خام، رشته یا شیء JSON |
| `bodyBase64` | بدنهٔ باینری Base64؛ در صورت وجود بر `body` اولویت دارد |
| `sessionId` | شناسهٔ Cookie Jar برای حالت `session` |
| `redirect` | یکی از `manual`، `follow` یا `error` |
| `timeoutMs` | Timeout اختصاصی درخواست، در محدودهٔ تنظیمات Worker |
| `cacheTtl` | مدت Cache برای GET، از ۱ تا ۳۶۰۰ ثانیه |
| `service`، `op`، `params` | انتخاب Service و عملیات آن |

اگر `body` یک شیء باشد و Content-Type تعیین نشده باشد، Gateway به‌صورت خودکار `application/json; charset=utf-8` تنظیم می‌کند. برای فایل یا دادهٔ باینری از `bodyBase64` استفاده کنید.

### مثال سوم: POST خام با Path endpoint

```js
const target = 'https://api.example.com/items';
const response = await fetch(`${PROXY}/cors/${encodeURIComponent(target)}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: 'sample' })
});

const data = await response.json();
console.log(data);
```

### مثال cURL

```bash
curl 'https://YOUR-WORKER.workers.dev/cors/https%3A%2F%2Fjsonplaceholder.typicode.com%2Fposts%2F1'
```

برای Envelope:

```bash
curl 'https://YOUR-WORKER.workers.dev/api/proxy' \
  -H 'Content-Type: application/json' \
  --data '{"url":"https://jsonplaceholder.typicode.com/posts/1","method":"GET","mode":"cors"}'
```

اگر `API_KEY` فعال است، درخواست سمت سرور باید هدر `X-API-Key` را نیز بفرستد.

---

## ۴. Endpointها و حالت‌های عملکرد

### دو شکل اصلی API

| Endpoint | روش | کاربرد |
|---|---|---|
| `/api/proxy` | `POST` | JSON Envelope برای کلاینت برنامه‌ای |
| `/fwd/<encoded-url>` | همهٔ متدهای پشتیبانی‌شده | Path-based بدون افزودن CORS |
| `/cors/<encoded-url>` | همهٔ متدهای پشتیبانی‌شده | Path-based با CORS |
| `/session/<encoded-url>` | همهٔ متدهای پشتیبانی‌شده | Path-based با Cookie Jar |
| `/s/<service>/<operation>` | بسته به سرویس | اجرای عملیات معنایی از Service Registry |
| `/api/session` | `POST` | ساخت Session |
| `/api/session/<id>` | `GET`، `DELETE` | مشاهده یا حذف Session |
| `/api/session/<id>/cookies` | `GET`، `DELETE` | مشاهده یا حذف کوکی‌ها |
| `/api/metrics` | `GET` | آمار Gateway؛ نیازمند API Key |
| `/health` | `GET` | بررسی سلامت |
| `/sdk.js` | `GET` | دریافت JavaScript SDK |
| `/ws/batch` | `GET` با Upgrade | اتصال WebSocket برای درخواست‌های دسته‌ای |

### چهار Mode

| Mode | عملکرد | کاربرد رایج |
|---|---|---|
| `passthrough` | انتقال Status و Body مقصد، بدون افزودن CORS و `X-Final-*`؛ هدرهای Hop-by-hop و کوکی‌ها همچنان فیلتر می‌شوند | cURL و ابزارهای Server-to-server |
| `cors` | فوروارد درخواست، افزودن هدرهای CORS و Metadata، انتقال پاسخ | Fetch و Axios در مرورگر |
| `session` | تمام قابلیت‌های CORS به‌علاوه Cookie Jar سمت سرور | APIهایی که به Session یا ورود نیاز دارند |
| `service` | اجرای چرخهٔ Preprocess، درخواست به مقصد و Postprocess از طریق Service Registry | ساخت API ساده و ثابت روی سرویس مشخص |

پاسخ موفق معمولاً بدنه و Status خود مقصد را حفظ می‌کند. خطاهای تولیدشده توسط Gateway در JSON استاندارد هستند.

**نکتهٔ OPTIONS:** درخواست Preflight مرورگر (دارای `Access-Control-Request-Method`) در خود Worker پاسخ داده می‌شود. یک OPTIONS واقعی که Preflight مرورگر نیست، می‌تواند به مقصد فوروارد شود.

---

## ۵. مدیریت هدرها و CORS

### هدرهای درخواست

مجموعهٔ پیش‌فرض قابل فوروارد شامل این موارد است:

- `Accept`، `Accept-Language`، `Content-Type`
- `User-Agent`، `Referer`، `X-Requested-With`
- `Authorization`
- هدرهای Cache و Conditional که در `forward_headers` مجاز شده‌اند

مقدار `forward_headers` در YAML فهرست مجاز را کنترل می‌کند. هدرهای داخلی و Hop-by-hop مانند `Host`، `Content-Length`، `Connection`، `Transfer-Encoding` و `Upgrade` از کلاینت به مقصد کپی نمی‌شوند. کوکی مرورگر نیز مستقیم فوروارد نمی‌شود؛ برای نگهداری کوکی از Session استفاده کنید.

### هدرهای پاسخ

در Modeهای `cors`، `session` و `service` این Metadataها اضافه می‌شوند:

| هدر | معنی |
|---|---|
| `X-Request-ID` | شناسهٔ یکتای درخواست در Gateway |
| `X-Final-URL` | URL نهایی پس از Redirect |
| `X-Final-Status` | Status پاسخ مقصد |
| `Location` | آدرس Redirect مقصد، در صورت وجود |
| `X-Proxy-Set-Cookie-JSON` | آرایهٔ JSON از خطوط `Set-Cookie` مقصد |
| `Retry-After` | زمان انتظار اعلام‌شده از مقصد یا محدودکنندهٔ Gateway |
| `X-Proxy-Cache` | وضعیت Cache مانند `HIT` یا `MISS`، وقتی Cache درخواست شده باشد |

برای خواندن این هدرها از JavaScript مرورگر، نامشان باید در `cors.expose_headers` قرار داشته باشد.

### Preflight و Credentials

Gateway هدرهای زیر را متناسب با تنظیمات تولید می‌کند:

- `Access-Control-Allow-Origin`
- `Access-Control-Allow-Methods`
- `Access-Control-Allow-Headers`
- `Access-Control-Expose-Headers`
- `Access-Control-Max-Age`
- `Access-Control-Allow-Credentials` در صورت فعال‌بودن Credentials

برای `credentials: true` باید Originهای دقیق را بنویسید؛ ترکیب Credentials با `origins: ['*']` نامعتبر است.

---

## ۶. Session و Cookie Jar سمت سرور

### ساخت Session

```js
const createResponse = await fetch(`${PROXY}/api/session`, {
  method: 'POST'
});
const { sessionId, expiresIn } = await createResponse.json();
console.log(sessionId, expiresIn);
```

پاسخ نمونه:

```json
{
  "ok": true,
  "sessionId": "SESSION_TOKEN",
  "expiresIn": 604800
}
```

### استفاده از Session در درخواست بعدی

```js
const response = await fetch(`${PROXY}/api/proxy`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    url: 'https://api.example.com/account',
    method: 'GET',
    mode: 'session',
    sessionId
  })
});
```

یا با Path endpoint:

```js
const target = 'https://api.example.com/account';
const response = await fetch(`${PROXY}/session/${encodeURIComponent(target)}`, {
  headers: { 'X-Proxy-Session': sessionId }
});
```

### رفتار Cookie Jar

- کوکی‌ها در Durable Object ذخیره می‌شوند؛ نه در حافظهٔ موقت یک درخواست.
- جداسازی بر اساس Session و Origin مقصد انجام می‌شود.
- ویژگی‌های `Domain`، `Path`، `Expires`، `Max-Age` و `Secure` هنگام انتخاب کوکی بررسی می‌شوند.
- `Set-Cookie` مقصد دریافت و برای درخواست‌های بعدی همان Origin مدیریت می‌شود.
- کوکی‌های مقصد به‌عنوان کوکی سایت Worker در مرورگر کاربر Set نمی‌شوند؛ خود Gateway آن‌ها را سمت سرور نگه می‌دارد.

### API مدیریت Session

| درخواست | عملکرد |
|---|---|
| `POST /api/session` | ساخت Session و دریافت `sessionId` |
| `GET /api/session/<id>` | مشاهدهٔ اطلاعات انقضای Session |
| `GET /api/session/<id>/cookies` | فهرست اطلاعات کوکی‌ها؛ مقدار کوکی به‌طور پیش‌فرض مخفی است |
| `GET /api/session/<id>/cookies?origin=https://api.example.com` | فهرست کوکی‌های یک Origin |
| `DELETE /api/session/<id>/cookies` | حذف همهٔ کوکی‌های Session |
| `DELETE /api/session/<id>/cookies?origin=https://api.example.com` | حذف کوکی‌های همان Origin |
| `DELETE /api/session/<id>` | حذف Session و تمام کوکی‌های آن |

مقدار واقعی کوکی فقط زمانی برگردانده می‌شود که `includeValues=true` درخواست شده باشد و `API_KEY` معتبر نیز تنظیم شده باشد. شناسهٔ Session را مانند رمز عبور محرمانه نگه دارید.

---

## ۷. JavaScript SDK خودکار (Fetch و XHR)

برای صفحه‌ای که Origin آن در `cors.origins` مجاز شده، اسکریپت زیر را اضافه کنید:

```html
<script src="https://YOUR-WORKER.workers.dev/sdk.js"></script>
```

SDK به‌صورت خودکار نصب می‌شود. پس از آن درخواست‌های Cross-Origin با Fetch و XMLHttpRequest از Gateway عبور می‌کنند:

```js
const response = await fetch('https://jsonplaceholder.typicode.com/posts/1');
const post = await response.json();
console.log(post);
```

برای انتخاب Session:

```js
const created = await fetch('https://YOUR-WORKER.workers.dev/api/session', {
  method: 'POST'
});
const { sessionId } = await created.json();

MUNITOS_CORS.setSession(sessionId);
// درخواست‌های Cross-Origin بعدی با Cookie Jar همین Session فرستاده می‌شوند.
```

توابع SDK:

| تابع | عملکرد |
|---|---|
| `MUNITOS_CORS.request(url, options)` | فوروارد دستی یک درخواست |
| `MUNITOS_CORS.setSession(sessionId)` | انتخاب Session؛ با `null` به حالت CORS برمی‌گردد |
| `MUNITOS_CORS.getSession()` | خواندن Session انتخاب‌شده |
| `MUNITOS_CORS.install()` | نصب Interceptor برای Fetch و XHR |
| `MUNITOS_CORS.restore()` | بازگرداندن Fetch و XHR به رفتار اصلی صفحه |

SDK درخواست‌های Cross-Origin را هنگام فعال‌بودن Interceptor به `/cors/` یا در صورت انتخاب Session به `/session/` می‌فرستد. مقصد همچنان باید در `target_allowlist` مجاز باشد. **از SDK مرورگر همراه Secret مشترک `API_KEY` استفاده نکنید.**

---

## ۸. Service Registry

Service Registry اجازه می‌دهد برای یک API مشخص، عملیات نام‌گذاری‌شده بسازید. هر Service می‌تواند `preprocess`، `postprocess` و عملیات اختصاصی (`ops`) داشته باشد.

نمونهٔ موجود:

| Service | Operation | مسیر نمونه |
|---|---|---|
| `jsonplaceholder` | `listPosts` | `/s/jsonplaceholder/listPosts` |
| `jsonplaceholder` | `getPost` | `/s/jsonplaceholder/getPost?id=1` |

استفاده:

```js
const response = await fetch(`${PROXY}/s/jsonplaceholder/getPost?id=1`);
const post = await response.json();
console.log(post);
```

ساختار یک Service جدید در `SERVICE_REGISTRY` داخل `index.js`:

```js
myService: {
  baseUrl: 'https://api.example.com',
  methods: ['GET', 'POST'],
  ops: {
    getUser: ({ params }) => ({
      url: `/users/${encodeURIComponent(String(params.id))}`,
      method: 'GET'
    })
  },
  preprocess({ op, params }) {
    const operation = this.ops[op];
    if (!operation) {
      throw new ProxyError('UNKNOWN_SERVICE_OPERATION', 'Unknown operation', 404);
    }
    return operation({ params });
  },
  async postprocess({ response }) {
    return response;
  }
}
```

`preprocess` مشخصات درخواست مقصد را می‌سازد و می‌تواند ورودی را اعتبارسنجی کند. `postprocess` پاسخ نهایی را تغییر می‌دهد. برای Service جدید، دامنهٔ API مقصد را نیز به `target_allowlist` اضافه کنید.

به‌دلیل محدودیت پنج فایل، تعریف Serviceها فعلاً داخل `index.js` قرار دارد؛ افزودن Service جدید نیازمند ساخت فایل جداگانه نیست.

---

## ۹. WebSocket برای درخواست‌های دسته‌ای (اختیاری)

Endpoint:

```text
GET /ws/batch
```

پس از Upgrade، یک شیء JSON یا آرایه‌ای با حداکثر پنج درخواست بفرستید:

```js
const socket = new WebSocket('wss://YOUR-WORKER.workers.dev/ws/batch');

socket.addEventListener('open', () => {
  socket.send(JSON.stringify([
    { url: 'https://jsonplaceholder.typicode.com/posts/1', method: 'GET' },
    { url: 'https://jsonplaceholder.typicode.com/posts/2', method: 'GET' }
  ]));
});

socket.addEventListener('message', (event) => {
  const result = JSON.parse(event.data);
  console.log(result);
});
```

برای هر آیتم یک پیام نتیجه ارسال می‌شود. پاسخ موفق شامل `ok`، `requestId`، `status`، `headers` و `bodyBase64` است.

محدودیت‌های WebSocket:

- حداکثر پنج درخواست در هر Batch
- حداکثر ۶۴ کیلوبایت برای پیام ورودی
- حداکثر ۲۵۶ کیلوبایت برای پاسخ هر درخواست
- در صورت فعال‌بودن `API_KEY`، کلاینت باید بتواند هدر `X-API-Key` را در Handshake بفرستد؛ WebSocket بومی مرورگر اجازهٔ تنظیم هدر دلخواه در Handshake را نمی‌دهد. برای این حالت از کلاینت Server-side استفاده کنید.

---

## ۱۰. Cache، آمار، Timeout و Rate Limit

- `GET /api/metrics`: آمار درخواست‌ها و تجمیع Originها؛ نیازمند API Key است.
- Cache پاسخ GET: با `cacheTtl` از ۱ تا ۳۶۰۰ ثانیه فعال می‌شود. پاسخ‌های خصوصی، دارای Cookie یا احراز هویت و پاسخ‌هایی با سیاست `no-store` یا `no-cache` وارد Cache نمی‌شوند.
- `X-Proxy-Cache`: هنگام درخواست Cache، وضعیت `HIT` یا `MISS` را نشان می‌دهد.
- Timeout پیش‌فرض مقصد: ۱۵ ثانیه.
- سقف پیش‌فرض Body ورودی: ۱۰ MiB.
- سقف پیش‌فرض Response: ۲۵ MiB.
- حداکثر Redirect پیش‌فرض: ۵ مرحله.
- عمر پیش‌فرض Session: هفت روز.
- Rate Limit در بازه‌های ثابت ۶۰ ثانیه‌ای اعمال می‌شود: ۶۰ درخواست برای هر Session/Client، تعداد ۳۰۰ برای هر Origin و ۱۰۰۰ درخواست کلی.

اگر Session ارسال نشده باشد، Bucket اول بر اساس IP کلاینت Cloudflare محاسبه می‌شود. هنگام رد درخواست، Gateway کد `429` و هدر `Retry-After` را برمی‌گرداند. اگر مقصد خودش `Retry-After` بدهد، آن هدر به کلاینت منتقل می‌شود؛ Gateway به‌صورت خودکار Retry یا Sleep انجام نمی‌دهد و تصمیم Retry با برنامهٔ فراخواننده است.

### سه حالت Redirect

| مقدار | رفتار |
|---|---|
| `manual` | Redirect را دنبال نمی‌کند و `Location` را به فراخواننده نشان می‌دهد |
| `follow` | Redirectها را تا سقف `max_redirects` دنبال می‌کند |
| `error` | هر پاسخ 3xx را خطا می‌داند |

در Redirect بین دو Origin متفاوت، اطلاعات محرمانه مثل Authorization، Cookie و کلیدهای API از درخواست بعدی حذف می‌شوند.

### محدودیت اندازهٔ Response در حالت Streaming

اگر مقصد `Content-Length` بزرگ‌تر از سقف اعلام کند، Gateway قبل از شروع Stream خطای JSON با کد `RESPONSE_TOO_LARGE` می‌دهد. اگر مقصد Content-Length ندهد و بدنه هنگام Streaming از سقف عبور کند، Stream بعد از شروع پاسخ قطع می‌شود؛ در این وضعیت دیگر امکان جایگزین‌کردن Status و Header با JSON خطا وجود ندارد و کلاینت خطای خواندن Stream می‌بیند.

---

## ۱۱. تنظیمات اصلی

تنظیمات YAML داخل رشتهٔ `vars.CONFIG_YAML` در `wrangler.jsonc` قرار دارد. مقادیر مهم:

| کلید | مقدار پیش‌فرض | کاربرد |
|---|---:|---|
| `timeout_ms` | `15000` | Timeout پیش‌فرض؛ بازهٔ مجاز ۱۰۰ تا ۱۲۰۰۰۰ میلی‌ثانیه |
| `max_request_bytes` | `10485760` | سقف درخواست ورودی |
| `max_response_bytes` | `26214400` | سقف Response |
| `max_redirects` | `5` | حداکثر Redirect؛ بازهٔ ۰ تا ۱۰ |
| `session_ttl_seconds` | `604800` | عمر Session بر حسب ثانیه |
| `rate_limit.session_per_minute` | `60` | سهمیه Session یا Client در دقیقه |
| `rate_limit.origin_per_minute` | `300` | سهمیه Origin در دقیقه |
| `rate_limit.global_per_minute` | `1000` | سهمیه کلی در دقیقه |
| `cors.origins` | `['*']` | Originهای مجاز مرورگر |
| `cors.allow_methods` | متدهای HTTP | متدهای مجاز CORS |
| `cors.allow_headers` | هدرهای متداول | هدرهای مجاز Preflight |
| `cors.expose_headers` | Metadataهای Proxy | هدرهای قابل خواندن از JavaScript |
| `cors.max_age` | `86400` | زمان Cache شدن Preflight |
| `cors.credentials` | `false` | اجازهٔ Credentials برای Originهای دقیق |
| `target_allowlist` | دامنهٔ JSONPlaceholder | دامنه‌های مقصد مجاز |
| `target_blocklist` | `[]` | دامنه‌های مقصد مسدود |
| `forward_headers` | هدرهای متداول | هدرهایی که اجازهٔ فوروارد دارند |
| `log` | `true` | ثبت لاگ ساختاریافته با Redact هدرهای حساس |

Parser داخلی، زیرمجموعهٔ سادهٔ YAML شامل Map تو در تو، مقدارهای Scalar و Listهای تورفته را پشتیبانی می‌کند؛ همچنین JSON را می‌پذیرد. این Parser یک پیاده‌سازی کامل YAML 1.2 نیست. پیکربندی نامعتبر با `CONFIG_INVALID` گزارش می‌شود و بی‌صدا به تنظیمات پیش‌فرض برنمی‌گردد.

---

## ۱۲. شکل پاسخ و خطاها

### پاسخ موفق

پاسخ موفق، Status و Body مقصد را برمی‌گرداند. برای مثال اگر API مقصد `201 Created` و یک JSON بدهد، Gateway نیز Status `201` و همان JSON را برمی‌گرداند. در Modeهای CORS، هدرهای CORS و Metadata نیز اضافه می‌شوند.

### پاسخ خطای Gateway

خطاهای خود Gateway از این ساختار استفاده می‌کنند:

```json
{
  "ok": false,
  "error": {
    "code": "TARGET_NOT_ALLOWED",
    "message": "Target host is not allowlisted: example.com"
  }
}
```

کدهای مهم خطا:

| Code | معنی |
|---|---|
| `INVALID_URL` | URL ورودی نامعتبر است |
| `UNSUPPORTED_PROTOCOL` | فقط HTTP و HTTPS پشتیبانی می‌شوند |
| `PRIVATE_TARGET_BLOCKED` | مقصد داخلی یا خصوصی مسدود شده است |
| `TARGET_NOT_ALLOWED` | دامنه در Allowlist نیست |
| `TARGET_BLOCKED` | مقصد در Blocklist است |
| `UNAUTHORIZED` | API Key نامعتبر یا غایب است |
| `SESSION_REQUIRED` | برای Mode سشن، شناسه لازم است |
| `SESSION_NOT_FOUND` | Session پیدا نشد یا منقضی شده است |
| `RATE_LIMITED` | سهمیهٔ درخواست تمام شده است |
| `REQUEST_TOO_LARGE` | بدنهٔ درخواست از سقف بزرگ‌تر است |
| `RESPONSE_TOO_LARGE` | اندازهٔ پاسخ از سقف اعلام‌شده بزرگ‌تر است |
| `UPSTREAM_TIMEOUT` | مقصد در زمان تعیین‌شده پاسخ نداده است |
| `UPSTREAM_FETCH_FAILED` | دریافت پاسخ از مقصد ناموفق بوده است |
| `UPSTREAM_REDIRECT` | حالت Redirect روی `error` است و مقصد Redirect داده است |
| `TOO_MANY_REDIRECTS` | تعداد Redirect از سقف گذشته است |
| `CONFIG_INVALID` | پیکربندی Worker نامعتبر است |

در خطاهای Rate Limit، هدر `Retry-After` زمان تقریبی انتظار را اعلام می‌کند.

---

## ۱۳. نکات امنیتی و محدودیت‌های شناخته‌شده

1. Allowlist مقصدها را محدود نگه دارید؛ این Gateway نباید به Forward Proxy عمومی و بدون محدودیت تبدیل شود.
2. IPهای خصوصی/رزروشده، `localhost` و نام‌های رایج Metadata مسدود می‌شوند و مقصد Redirect نیز دوباره اعتبارسنجی می‌شود. Allowlist دفاع اصلی در برابر SSRF مبتنی بر نام دامنه است؛ فقط به بررسی IP اکتفا نکنید.
3. Cookie مرورگر را در Header دلخواه نفرستید؛ از Cookie Jar مجزای Session استفاده کنید.
4. کلید Proxy را فقط به‌صورت Cloudflare Secret ذخیره کنید و در کد یا GitHub قرار ندهید.
5. شمارندهٔ Global در یک Durable Object مرکزی قرار دارد. برای ترافیک بسیار بالا می‌تواند به گلوگاه تبدیل شود؛ توزیع Rate Limit در چند Object تغییر معماری جداگانه‌ای است.
6. Session و Rate Limit در Durable Object ذخیره می‌شوند. در این نسخه Redis یا Backend حافظه‌ای جایگزین وجود ندارد.
7. مسیر WebSocket در Worker پیاده‌سازی شده؛ اما Handshake موفق `101` باید بعد از Deploy واقعی روی Cloudflare آزمایش شود. تست Node فقط مسیر رد درخواست غیر-WebSocket را بررسی می‌کند.
8. تست‌های Node از Fetch و Durable Object شبیه‌سازی‌شده استفاده می‌کنند. آن‌ها منطق Gateway را می‌سنجند، نه API زندهٔ اشخاص ثالث، سهمیهٔ حساب Cloudflare یا Deploy واقعی را.

---

## ۱۴. تست و عیب‌یابی

اجرای تست‌ها:

```bash
npm test
```

بررسی Syntax:

```bash
npm run check
```

مجموعهٔ فعلی **۴۰ تست** دارد و سناریوهای زیر را بررسی می‌کند:

- Parser تنظیمات و تشخیص YAML نامعتبر
- Allowlist، Blocklist، IP خصوصی و جلوگیری از SSRF
- فیلتر هدرها و جلوگیری از ارسال کلید Proxy به مقصد
- Body خام، JSON و باینری Base64
- متدهای GET، POST، OPTIONS، HEAD، PUT، PATCH و DELETE
- CORS Preflight، Credentials و هدرهای Expose
- Redirect در سه حالت و محدودیت تعداد Redirect
- Timeout، محدودیت حجم و `Retry-After`
- Rate Limit جداگانهٔ Session، Origin و Global
- Cookie Jar، ویژگی‌های کوکی و جداسازی Originها
- ساخت، مشاهده و حذف Session
- API Key و Metrics
- Cache و رفتار HIT/MISS
- Preprocess و Postprocess در Service Registry
- SDK برای Fetch، Request و XHR و قابلیت Restore
- لاگ و Redact اطلاعات حساس
- پاسخ خطای WebSocket برای درخواست بدون Upgrade

### چک‌لیست عیب‌یابی پس از Deploy

1. ابتدا `GET /health` را باز کنید. اگر JSON سالم دریافت نشد، Deploy یا نام Worker را بررسی کنید.
2. اگر `TARGET_NOT_ALLOWED` دریافت کردید، Host مقصد را در `target_allowlist` اضافه و دوباره Deploy کنید.
3. اگر `UNAUTHORIZED` دریافت کردید، وجود Secret با نام دقیق `API_KEY` و مقدار Header `X-API-Key` را بررسی کنید.
4. اگر مرورگر خطای CORS می‌دهد، Origin صفحه را در `cors.origins` و هدر/متد موردنیاز را در تنظیمات CORS بررسی کنید.
5. اگر پاسخ `429` است، `Retry-After` را بخوانید؛ ممکن است Bucket مربوط به Session، Origin یا Global پر شده باشد.
6. اگر درخواست Session خطا می‌دهد، Session را دوباره بسازید و مطمئن شوید `sessionId` در درخواست بعدی همان مقدار است.
7. اگر یک Redirect به دامنهٔ دیگری می‌رود و متوقف می‌شود، دامنهٔ نهایی نیز باید در Allowlist مجاز باشد.

