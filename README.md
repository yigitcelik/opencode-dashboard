# ⚡ opencode-dashboard

opencode kullanımını görselleştiren ve komut göndermeyi sağlayan dashboard. İki yüzeyi var:

1. **Lokal panel** — `http://127.0.0.1:8787` → gerçek zamanlı istatistikler + doğrudan aksiyonlar
2. **GitHub Pages** — `https://yigitcelik.github.io/opencode-dashboard/` → her yerden erişilebilir
   salt-okunur istatistikler + butonlar **GitHub issue'su açar**; Mac'inde çalışan watcher bu
   issue'ları yakalar, opencode'a komutu çalıştırır, sonucu yorum olarak yazar ve kapatır.

## Kurulum & Çalıştırma

```bash
node server.js        # veya: npm start
# → http://127.0.0.1:8787  (issue watcher da otomatik acilir)
```

Gereksinimler: Node.js >= 22.5 (`node:sqlite`), macOS (Terminal entegrasyonu için `osascript`),
`gh` (GitHub kimligiyle) ve `opencode` kurulu ve PATH'te. Harici bağımlılık yok.

## GitHub Pages akışı

```
Pages butonu ──> onceden doldurulmus issue (label: opencode)
                        │  (60 sn'de bir watcher poll)
Mac: server.js watcher ─┤ gh issue list
                        ├── opencode run (--attach) komutu calistirir
                        ├── sonucu yorum olarak yazar
                        └── issue'yu kapatir
```

- **Sayfayi guncelleme:** lokal paneldeki **🌐 Pages'i güncelle** butonu ya da
  `node publish-stats.js --push` (scrub edilmis `pages/data/stats.json`'i commit/push eder;
  Pages workflow'u otomatik yayinlar). Isteyen cron/launchd ile saatlik otomatiklestirebilir.
- **Issue komut formati** (issue govdesindeki ```opencode blok):
  - `{ "action": "run", "prompt": "...", "project": "RAG Assistant", "model": "evren/glm-5.3" }`
  - `{ "action": "summary" | "review" | "commit" | "agentsmd", "project": "..." }`
  - `{ "action": "model", "model": "evren/qwen3.8-flash-next", "target": "model" }`
- Oturum basliklari/tam yollar Pages'e **yayinlanmaz** (yalnizca aggregate veriler).

## Özellikler

### İstatistikler
- Toplam / girdi / çıktı / reasoning / cache token ve maliyet kartları
- Günlük token kullanımı (30 gün, yığılmış grafik)
- Model bazlı dağılım (donut) ve model tablosu
- Gün × saat aktivite haritası (90 gün)
- Proje bazlı toplamlar ve son oturumlar (tek tıkla terminalde devam)
- `/api/export` ile tam JSON dışa aktarımı

### Kontroller (butonlar)
- **Model değiştir** — `~/.config/opencode/opencode.jsonc` içindeki `model` ve `small_model`
  değerlerini günceller (dosyanın geri kalanına dokunmaz)
- **Prompt gönder** — seçili projede/modelde `opencode run` çalıştırır, çıktıyı canlı gösterir;
  hazır komut çipleri: Repo özeti, Kod incelemesi, Commit & push, AGENTS.md
- **Projeler** — `~/Desktop/github` altındaki her proje için: Terminalde `opencode` aç,
  son oturumu `opencode -c` ile devam ettir, prompt paneline yönlendir
- **Son oturumlar** — `opencode --session <id>` ile istediğin oturumu terminalde aç

## Nasıl çalışıyor?

`opencode run` doğrudan macOS'ta `~/Desktop` gibi TCC ile korunan klasörlerde takılabiliyor.
Dashboard, çalışan bir opencode sunucusu varsa (varsayılan `http://127.0.0.1:4096`)
komutları `--attach` ile ona gönderir; yoksa `--pure` ile bağımsız çalıştırır.

## Otomatik güncelleme

Dashboard iki katmanlı kendi kendini günceller (kurulum: `./install-autostart.sh` — kurulu):

1. **Sunucu içinde (her saat):** `PUBLISH_INTERVAL` dk'da bir (varsayılan 60) istatistikler
   yeniden üretilir; **gerçekten değişen bir veri varsa** (salt `updatedAt` sayılmaz) commit+push
   edilir → GitHub Actions Pages'i anında yeniden yayınlar. Sunucunun açık olması yeterlidir.
2. **launchd (oturumdan bağımsız):** `com.opencode.dashboard.server` panele + issue watcher'ı
   oturum açılır açılmaz otomatik başlatır (`KeepAlive`); `com.opencode.dashboard.publish`
   ayrıca her saat bağımsız publish çalıştırır. Loglar: `~/Library/Logs/opencode-dashboard/`.
   Kaldırmak için: `./uninstall-autostart.sh`.

> **Neden `~/src` altında?** macOS TCC, launchd ile başlatılan süreçlerin `~/Desktop`'a
> erişimini engelliyor (sunucu askıda kalıyordu). Repo `~/src/opencode-dashboard`'a taşındı;
> `~/Desktop/github/opencode-dashboard` bir **symlink**. Daemon'u terminalden elle çalıştırırsan
> ikisi de sorun değil.

## Ortam değişkenleri

| Değişken            | Varsayılan                  | Açıklama                                    |
| ------------------- | --------------------------- | ------------------------------------------- |
| `PORT`              | `8787`                      | Dashboard portu                             |
| `PROJECTS_ROOT`     | `~/Desktop/github`          | Proje listesinin okunduğu kök               |
| `OPENCODE_ATTACH`   | `http://127.0.0.1:4096`     | Attach edilecek sunucu (boşluk = devre dışı)|
| `WATCH_INTERVAL`    | `60` (sn)                   | Issue watcher yoklama aralığı               |
| `PUBLISH_INTERVAL`  | `60` (dk) — `off` = kapat   | Pages otomatik yayın aralığı                |
| `PYTHON`            | `python3`                   | MCP Python sunucusu için yol                |

## 🆕 Prompt Optimization MCP (Ek özellik)

Bu dashboard, arka planda çalışan **Python tabanlı Prompt Optimization MCP** içerir. Açık kaynak `prompt_optimization_mcp` modülü sayesinde:

- **English promptlar:** "I think we should basically..." gibi filler'lar çıkarılıp, %33-37 token tasarrufu sağlar.
- **Turkish promptlar:** "Lütfen...", "teşekkür ederim", "basitçe" gibi ifadeler temizlenir, %16-40 token tasarrufu.
- **Otomatik dil tespiti:** Metindeki karakterlere göre EN/TR detection yapılır.
- **Otomatik başlatım:** Dashboard başlatıldığında `python3 prompt_optimization_mcp/app.py` arka planda `spawn` ile çalıştırılır.
- **Bağımlılık yok:** Flask gerektirmez; sadece Python 3 standart kütüphanesi kullanılır.
- **API entegrasyonu:** `POST /optimize` endpointi JSON body ile kullanılır: `{"prompt":"...","lang":"auto|en|tr"}`.
- **Dashboard'da gösterim:** Prompt çalıştırırken "Prompt'u MCP ile sikistir" kutusu açıksa job durumunda `💾 MCP: X% · N token tasarruf` görünür.
- **Birikimli takip:** Optimize edilen her prompt'un tahmini token farkı `~/.local/share/opencode-dashboard/mcp-savings.json` dosyasına yazılır. Dashboard'da "MCP tasarruf" kartı ve ayrı bir panel ile toplam/ortalama/günlük tasarruf gösterilir. Token sayıları tahminidir (EN ≈ 0.75 kelime/token, TR ≈ 0.65 kelime/token).

### Kullanım

```bash
# Dashboard zaten MCP'yi başlatır (ek bir adım yok)
node server.js

# MCP doğrudan(test için):
curl -s -X POST http://127.0.0.1:5050/optimize \
  -H "Content-Type: application/json" \
  -d '{"prompt":"Lütfen bu metni özetle","lang":"tr"}'

# JSON cevabı:
# {
#   "compression_ratio": 0.75,
#   "lang": "tr",
#   "optimized_prompt": "bu metni özetle",
#   "original_tokens": 4,
#   "optimized_tokens": 3,
#   "savings_percent": 25.0
# }
```

### OpenCode Desktop / CLI'da otomatik optimizasyon

Prompt'ları dashboard'dan değil doğrudan OpenCode Desktop'a giriyorsan global plugin'i kur:

Global config dosyasına (`~/.config/opencode/opencode.jsonc`) local plugin yolunu ekle:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/Users/yigitcelik/src/opencode-dashboard/opencode-plugin"],
  // ...mevcut ayarların
}
```

Sonra Desktop'ta `/reload` çalıştır (gerekirse uygulamayı yeniden başlat). alternatives olarak dosyayı `~/.config/opencode/plugins/prompt-optimizer.js` içine de kopyalayabilirsin. Plugin her kullanıcı prompt'unu yerel MCP ile sıkıştırır, model'e sıkıştırılmış hali gönderir ve tasarrufu dashboard defterine kaydeder. Böylece **MCP tasarruf** kartı ve paneli masaüstündeki prompt'larını da sayar.

- Kapatmak için: `PROMPT_OPTIMIZER_DISABLED=1`
- Minimum prompt uzunluğu: `PROMPT_OPTIMIZER_MIN_LENGTH` (varsayılan `8`)
- Servis adresleri: `PROMPT_OPTIMIZER_MCP_URL`, `OPENCODE_DASHBOARD_URL`
- `/` ile başlayan komutlar ve dosya ekli prompt'lar atlanır.
- Sıkıştırılmış metin sohbet geçmişinde görünür; MCP kapalıysa prompt değişmeden geçer.

Plugin hem **V2 Desktop** (`setup` + `session.hook("prompt")`) hem **V1 CLI** (`server()` + `chat.message`) API'sini destekler.

### Ortam Değişkenleri

| Değişken | Varsayılan | Açıklama |
|----------|-----------|----------|
| `PYTHON` | `python3` | MCP Python yolu (gerektiğinde değiştirilebilir) |
| `DASHBOARD_PASSWORD` | — | Açılışta şifreyi kendin belirle (yoksa rastgele üretilir) |
| `OPENCODE_DASHBOARD_AUTH_FILE` | `~/.local/share/opencode-dashboard/auth.json` | Auth dosyasının yolu |
| `DASHBOARD_COOKIE_SECURE` | otomatik | `1` ise çereze her zaman `Secure` ekler |

### MCP Durumunu Kontrol Etmek

```bash
# MCP aktif mi?
curl -s http://127.0.0.1:5050/

# MCP optimize et:
curl -s -X POST http://127.0.0.1:5050/optimize -H "Content-Type: application/json" -d '{"prompt":"...","lang":"en"}'
```

## API

| Endpoint          | Açıklama                                   |
| ----------------- | ------------------------------------------ |
| `GET /api/health`   | Sunucu/opencode durumu, attach modu        |
| `GET /api/stats`    | Tüm istatistikler (`mcpSavings` dahil)     |
| `GET /api/mcp/savings` | Birikimli MCP token tasarrufu           |
| `POST /api/mcp/record` | `{originalTokens, optimizedTokens, source?}` kaydet (plugin) |
| `GET /api/export`   | İstatistikleri JSON dosyası olarak indir   |
| `GET /api/models`   | Kullanılabilir modeller (`opencode models`)|
| `GET /api/config`   | Geçerli `model` / `small_model`            |
| `POST /api/model`   | `{model, target}` varsayılanı değiştir     |
| `POST /api/prompt`  | `{prompt, model?, dir?, auto?, mcp?, optimize?}` çalıştır |
| `GET /api/jobs/:id` | İş durumu ve çıktısı                       |
| `POST /api/terminal`| `{dir, mode: new\|continue\|session, sessionId?}` |

## Kimlik Doğrulama

Dashboard artık **şifreyle korunuyor**. İlk açılışta rastgele bir şifre üretilir ve sadece sende tutulur:

```bash
cat ~/.local/share/opencode-dashboard/password.txt
```

- Şifre repoya yazılmaz; `~/.local/share/opencode-dashboard/auth.json` içinde yalnızca `scrypt` hash + salt ve yerel plugin token'ı saklanır (dosya izni `600`).
- `http://127.0.0.1:8787` açıldığında `/login` ekranına yönlendirilir. Oturum 8 saat sürer, `🚪 Çıkış` ile sonlanır.
- 5 başarısız denemeden sonra IP 15 dakika kilitlenir; şifre karşılaştırması sabit zamanlıdır.
- Yazma istekleri CSRF token'ı (`X-CSRF-Token`) ister; çerezler `HttpOnly` + `SameSite=Strict`, HTTPS üzerinden geliyorsa `Secure` olur.
- OpenCode plugin'i tasarruf kaydı için ayrı bir `x-dashboard-token` kullanır; tarayıcı oturumu gerekmez.
- Şifreyi değiştirmek için `auth.json` + `password.txt` dosyalarını silip servisi yeniden başlatabilir veya `DASHBOARD_PASSWORD` ortam değişkenini ayarlayabilirsin.

## Notlar & Güvenlik

- Sunucu yalnızca `127.0.0.1`'i dinler; API anahtarlarını asla servis etmez.
- **Tünel (ngrok/Cloudflare vb.) açmadan önce giriş ekranının aktif olduğunu doğrula.** Dashboard komut çalıştırabildiği için ek olarak Cloudflare Access / HTTP basic-auth önüne koymak iyi bir fikirdir.
- "Otomatik onay" (`--auto`) opencode'un tüm izinleri otomatik onaylamasını sağlar — dikkatli kullanın.
- Attach modunda işi "Durdur" komutu yalnızca bağdaştırıcıyı koparır; oturum sunucuda çalışmaya devam edebilir.
- Veritabanına yalnızca okunur kopya üzerinden erişilir.
