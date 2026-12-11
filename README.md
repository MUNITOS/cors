# MUNITOS CORS Gateway

دروازهٔ CORS مبتنی بر **Cloudflare Workers** با مدیریت Session و Cookie Jar سمت سرور، کنترل Redirect، Streaming، کنترل مصرف منابع، Service Registry، SDK مرورگر و WebSocket برای درخواست‌های دسته‌ای.

> **ساختار Worker عمداً Flat و پنج‌فایلی است.** پنج فایل اصلی مستقیماً در ریشهٔ مخزن GitHub قرار می‌گیرند؛ پوشهٔ `src` یا پوشهٔ والد نسازید. پوشهٔ `wpcrack-patch` فقط Patch محلی کلاینت است و نباید به‌عنوان فایل Worker Deploy شود.

```text
/
├── README.md
├── index.js
├── package.json
├── test.js
├── wrangler.jsonc
└── wpcrack-patch/                 # Patch محلی wpcrack؛ برای Deploy Worker آپلود نشود
    ├── INTEGRATION.md
    └── wpcrack-network-helpers.js
```

---

## ۱. آدرس Gateway و مقصدهای قابل‌استفاده

آدرس فعال سرویس:

```text
https://cors.mwqarjlalyh-938.workers.dev
```

برای بررسی سلامت:

```text
GET https://cors.mwqarjlalyh-938.workers.dev/health
```

پاسخ سالم شامل `ok: true`، نسخهٔ سرویس، وضعیت Durable Object، مقادیر مؤثر `timeoutMs` و `maxRedirects` و نام سرویس‌های ثبت‌شده است.

**هیچ ثبت قبلی برای دامنهٔ مقصد لازم نیست.** هر نشانی عمومی HTTP یا HTTPS را می‌توان مستقیماً در درخواست قرار داد؛ هیچ تنظیم دامنهٔ مقصد یا فهرست مجاز/مسدود در فایل پیکربندی وجود ندارد.

در این نسخه سقف حجمی اختصاصی برای بدنهٔ درخواست/پاسخ و Rate Limit در سطح برنامه اعمال نمی‌شود. برای جلوگیری از درخواست‌های طولانی، Timeout کل درخواست و سقف تعداد Redirect قابل تنظیم‌اند: مقدار پیش‌فرض Timeout برابر ۳۰ ثانیه و سقف Redirect برابر ۵ مرحله است. محدودیت‌های ذاتی زمان اجرا و شبکهٔ Cloudflare مستقل از این کد همچنان برقرارند.

### کلید API اختیاری

برای محافظت از Proxy، از تنظیمات Worker در Cloudflare یک **Secret** با نام `API_KEY` بسازید. مقدار آن را در `wrangler.jsonc` یا GitHub قرار ندهید.

درخواست‌های محافظت‌شده باید این هدر را بفرستند:

```http
X-API-Key: YOUR_PROXY_SECRET
```

این کلید برای احراز هویت با خود Gateway است؛ به مقصد نهایی ارسال نمی‌شود. اگر API مقصد به کلید جداگانه نیاز دارد، از `X-Upstream-API-Key` استفاده کنید تا Gateway آن را به `X-API-Key` مقصد تبدیل کند.

**هشدار:** کلید محرمانهٔ مشترک را داخل JavaScript مرورگر قرار ندهید. کد مرورگر برای بازدیدکننده قابل مشاهده است. در صورت فعال‌بودن `API_KEY`، درخواست‌های دارای کلید را از Backend خودتان بفرستید.

---

## ۲. سریع‌ترین روش استفاده

ابتدا آدرس Worker را در برنامه تعریف کنید:

```js
const PROXY = 'https://cors.mwqarjlalyh-938.workers.dev';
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
curl 'https://cors.mwqarjlalyh-938.workers.dev/cors/https%3A%2F%2Fjsonplaceholder.typicode.com%2Fposts%2F1'
```

برای Envelope:

```bash
curl 'https://cors.mwqarjlalyh-938.workers.dev/api/proxy' \
  -H 'Content-Type: application/json' \
  --data '{"url":"https://jsonplaceholder.typicode.com/posts/1","method":"GET","mode":"cors"}'
```

اگر `API_KEY` فعال است، درخواست سمت سرور باید هدر `X-API-Key` را نیز بفرستد.

---

## ۳. Endpointها و حالت‌های عملکرد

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

## ۴. مدیریت هدرها و CORS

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

## ۵. Session و Cookie Jar سمت سرور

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

## ۶. JavaScript SDK خودکار (Fetch و XHR)

برای صفحه‌ای که Origin آن در `cors.origins` مجاز شده، اسکریپت زیر را اضافه کنید:

```html
<script src="https://cors.mwqarjlalyh-938.workers.dev/sdk.js"></script>
```

SDK به‌صورت خودکار نصب می‌شود. پس از آن درخواست‌های Cross-Origin با Fetch و XMLHttpRequest از Gateway عبور می‌کنند:

```js
const response = await fetch('https://jsonplaceholder.typicode.com/posts/1');
const post = await response.json();
console.log(post);
```

برای انتخاب Session:

```js
const created = await fetch('https://cors.mwqarjlalyh-938.workers.dev/api/session', {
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

SDK درخواست‌های Cross-Origin را هنگام فعال‌بودن Interceptor به `/cors/` یا در صورت انتخاب Session به `/session/` می‌فرستد. برای مقصدهای عمومی ثبت دامنه لازم نیست. **از SDK مرورگر همراه Secret مشترک `API_KEY` استفاده نکنید.**

---

## ۷. Service Registry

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

`preprocess` مشخصات درخواست مقصد را می‌سازد و می‌تواند ورودی را اعتبارسنجی کند. `postprocess` پاسخ نهایی را تغییر می‌دهد. برای Service جدید، کافی است تعریف سرویس و عملیات آن را به `SERVICE_REGISTRY` اضافه کنید؛ مقصد عمومی نیاز به ثبت جداگانه ندارد.

به‌دلیل محدودیت پنج فایل، تعریف Serviceها فعلاً داخل `index.js` قرار دارد؛ افزودن Service جدید نیازمند ساخت فایل جداگانه نیست.

---

## ۸. WebSocket برای درخواست‌های دسته‌ای (اختیاری)

Endpoint:

```text
GET /ws/batch
```

پس از Upgrade، یک شیء JSON یا آرایه‌ای با حداکثر پنج درخواست بفرستید:

```js
const socket = new WebSocket('wss://cors.mwqarjlalyh-938.workers.dev/ws/batch');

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
- سقف حجمی اختصاصی برای پیام ورودی یا پاسخ در کد Gateway اعمال نمی‌شود
- در صورت فعال‌بودن `API_KEY`، کلاینت باید بتواند هدر `X-API-Key` را در Handshake بفرستد؛ WebSocket بومی مرورگر اجازهٔ تنظیم هدر دلخواه در Handshake را نمی‌دهد. برای این حالت از کلاینت Server-side استفاده کنید.

---

## ۹. Cache و آمار

- `GET /api/metrics`: آمار درخواست‌ها و تجمیع Originها؛ نیازمند API Key است.
- Cache پاسخ GET: با `cacheTtl` از ۱ تا ۳۶۰۰ ثانیه فعال می‌شود. پاسخ‌های خصوصی، دارای Cookie یا احراز هویت و پاسخ‌هایی با سیاست `no-store` یا `no-cache` وارد Cache نمی‌شوند.
- `X-Proxy-Cache`: هنگام درخواست Cache، وضعیت `HIT` یا `MISS` را نشان می‌دهد.
- عمر پیش‌فرض Session: هفت روز.
- اگر مقصد خودش `Retry-After` بفرستد، Gateway همان هدر را به کلاینت منتقل می‌کند؛ Gateway بر اساس آن Retry یا Sleep انجام نمی‌دهد.

### سه حالت Redirect

| مقدار | رفتار |
|---|---|
| `manual` | Redirect را دنبال نمی‌کند و `Location` را به فراخواننده نشان می‌دهد |
| `follow` | Redirectها را تا سقف `max_redirects` دنبال می‌کند؛ مقدار پیش‌فرض ۵ است |
| `error` | هر پاسخ 3xx را خطا می‌داند |

در Redirect بین دو Origin متفاوت، اطلاعات محرمانه مثل Authorization، Cookie و کلیدهای API از درخواست بعدی حذف می‌شوند.


---

## ۱۰. تنظیمات اصلی

تنظیمات YAML داخل رشتهٔ `vars.CONFIG_YAML` در `wrangler.jsonc` قرار دارد. مقادیر مهم:

| کلید | مقدار پیش‌فرض | کاربرد |
|---|---:|---|
| `session_ttl_seconds` | `604800` | عمر Session بر حسب ثانیه |
| `timeout_ms` | `30000` | Timeout کل درخواست مقصد بر حسب میلی‌ثانیه؛ بازهٔ مجاز ۱۰۰ تا ۳۰۰۰۰۰ |
| `max_redirects` | `5` | بیشترین تعداد Redirectهای دنبال‌شده؛ بازهٔ مجاز ۰ تا ۲۰ |
| `cors.origins` | `['*']` | Originهای مجاز مرورگر |
| `cors.allow_methods` | متدهای HTTP | متدهای مجاز CORS |
| `cors.allow_headers` | هدرهای متداول | هدرهای مجاز Preflight |
| `cors.expose_headers` | Metadataهای Proxy | هدرهای قابل خواندن از JavaScript |
| `cors.max_age` | `86400` | زمان Cache شدن Preflight |
| `cors.credentials` | `false` | اجازهٔ Credentials برای Originهای دقیق |
| `forward_headers` | هدرهای متداول | هدرهایی که اجازهٔ فوروارد دارند |
| `log` | `true` | ثبت لاگ ساختاریافته با Redact هدرهای حساس |

Parser داخلی، زیرمجموعهٔ سادهٔ YAML شامل Map تو در تو، مقدارهای Scalar و Listهای تورفته را پشتیبانی می‌کند؛ همچنین JSON را می‌پذیرد. این Parser یک پیاده‌سازی کامل YAML 1.2 نیست. پیکربندی نامعتبر با `CONFIG_INVALID` گزارش می‌شود و بی‌صدا به تنظیمات پیش‌فرض برنمی‌گردد.

---

## ۱۱. شکل پاسخ و خطاها

### پاسخ موفق

پاسخ موفق، Status و Body مقصد را برمی‌گرداند. برای مثال اگر API مقصد `201 Created` و یک JSON بدهد، Gateway نیز Status `201` و همان JSON را برمی‌گرداند. در Modeهای CORS، هدرهای CORS و Metadata نیز اضافه می‌شوند.

### پاسخ خطای Gateway

خطاهای خود Gateway از این ساختار استفاده می‌کنند:

```json
{
  "ok": false,
  "error": {
    "code": "UPSTREAM_FETCH_FAILED",
    "message": "Could not fetch the upstream destination"
  }
}
```

کدهای مهم خطا:

| Code | معنی |
|---|---|
| `INVALID_URL` | URL ورودی نامعتبر است |
| `UNSUPPORTED_PROTOCOL` | فقط HTTP و HTTPS پشتیبانی می‌شوند |
| `UNAUTHORIZED` | API Key نامعتبر یا غایب است |
| `SESSION_REQUIRED` | برای Mode سشن، شناسه لازم است |
| `SESSION_NOT_FOUND` | Session پیدا نشد یا منقضی شده است |
| `UPSTREAM_FETCH_FAILED` | دریافت پاسخ از مقصد ناموفق بوده است |
| `UPSTREAM_TIMEOUT` | درخواست یا جریان پاسخ از Timeout تنظیم‌شده عبور کرده است؛ Status برابر 504 است |
| `REDIRECT_LIMIT_EXCEEDED` | تعداد Redirectها به سقف پیکربندی‌شده رسیده است |
| `UPSTREAM_REDIRECT` | حالت Redirect روی `error` است و مقصد Redirect داده است |
| `CONFIG_INVALID` | پیکربندی Worker نامعتبر است |


---

## ۱۲. نکات امنیتی و محدودیت‌های شناخته‌شده

1. مقصدهای عمومی HTTP و HTTPS بدون ثبت دامنه قابل استفاده‌اند؛ بنابراین این سرویس در عمل یک Gateway عمومی برای مقصدهای اینترنتی است. آن را فقط در چهارچوب مجوز و شرایط استفادهٔ مقصدها به‌کار ببرید.
2. فیلتر IP خصوصی/شبکهٔ داخلی در این نسخه وجود ندارد؛ بنابراین Worker را بدون `API_KEY` روی یک آدرس عمومی منتشر نکنید. دسترسی به مقصدهای خصوصی/داخلی باید فقط در محیط کنترل‌شده و با مجوز روشن آزمایش شود.
3. Timeout و سقف Redirect در سطح برنامه فعال‌اند؛ اما سقف حجمی اختصاصی برای بدنهٔ درخواست/پاسخ و Rate Limit در این نسخه اعمال نمی‌شود.
4. Cookie مرورگر را در Header دلخواه نفرستید؛ از Cookie Jar مجزای Session استفاده کنید.
5. کلید Proxy را فقط به‌صورت Cloudflare Secret ذخیره کنید و در کد یا GitHub قرار ندهید.
6. وضعیت Session در Durable Object ذخیره می‌شود. در این نسخه Redis یا Backend حافظه‌ای جایگزین وجود ندارد.
7. مسیر WebSocket در Worker پیاده‌سازی شده؛ اما Handshake موفق `101` باید بعد از Deploy واقعی روی Cloudflare آزمایش شود. تست Node فقط مسیر رد درخواست غیر-WebSocket را بررسی می‌کند.
8. تست‌های Node از Fetch و Durable Object شبیه‌سازی‌شده استفاده می‌کنند. آن‌ها منطق Gateway را می‌سنجند، نه API زندهٔ اشخاص ثالث، سهمیهٔ حساب Cloudflare یا Deploy واقعی را.

---

## ۱۳. تست و عیب‌یابی

اجرای تست‌ها:

```bash
npm test
```

بررسی Syntax:

```bash
npm run check
```

مجموعهٔ فعلی **۳۵ تست** دارد و سناریوهای زیر را بررسی می‌کند:

- Parser تنظیمات و تشخیص YAML نامعتبر
- پذیرش مقصدهای HTTP/HTTPS بدون فهرست مقصد و بدون فیلتر IP خصوصی
- فیلتر هدرها و جلوگیری از ارسال کلید Proxy به مقصد
- Body خام، JSON و باینری Base64
- متدهای GET، POST، OPTIONS، HEAD، PUT، PATCH و DELETE
- CORS Preflight، Credentials و هدرهای Expose
- Redirect در سه حالت، سقف شمارش Redirect و رد زنجیره‌های بیش از حد
- Timeout برای دریافت Header و خواندن بدنهٔ Streaming و لغو درخواست بالادستی
- انتقال هدر `Retry-After` دریافتی از مقصد
- عبور بدنه‌های درخواست و پاسخ بدون سقف حجمی اختصاصی در سطح برنامه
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
2. اگر `UPSTREAM_TIMEOUT` دریافت کردید، مقدار `timeout_ms` و زمان پاسخ مقصد را بررسی کنید.
3. اگر `REDIRECT_LIMIT_EXCEEDED` دریافت کردید، زنجیرهٔ Redirect مقصد را بررسی کنید؛ مقدار `max_redirects` قابل تنظیم است.
4. اگر `UNAUTHORIZED` دریافت کردید، وجود Secret با نام دقیق `API_KEY` و مقدار Header `X-API-Key` را بررسی کنید.
5. اگر مرورگر خطای CORS می‌دهد، Origin صفحه را در `cors.origins` و هدر/متد موردنیاز را در تنظیمات CORS بررسی کنید.
6. اگر مقصد پاسخ `429` داد، هدر `Retry-After` دریافتی از همان مقصد به کلاینت منتقل می‌شود.
7. اگر درخواست Session خطا می‌دهد، Session را دوباره بسازید و مطمئن شوید `sessionId` در درخواست بعدی همان مقدار است.
