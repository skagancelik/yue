# Serkanify Studio


Suno/noiz.ai tarzı **cover** servisi: bir şarkı yüklersin, kendi sözlerin ve stilinle
[YuE2](https://github.com/multimodal-art-projection/YuE) yeni bir versiyonunu üretir.
AWS'de çalışır; GPU yalnızca şarkı üretilirken açıktır. Üretilen şarkıdan vokal BS-RoFormer ile
ayrılabilir (vokalsiz altyapı + vokal). Hedef adres: `studio.serkanify.com`.

```
Tarayıcı ──► CloudFront ──► S3 (web/)                         [her zaman açık, ~$0]
                  └─ /api/* ─► Lambda (yue-api) ─► DynamoDB (yue-jobs)
                                   │  iş gelince EC2 StartInstances
                                   ▼
                GPU EC2 g6.xlarge (L4 24GB) — normalde STOPPED
                  yue-agent ─► YuE2-Turbo (vLLM) /v1/covers
                     SheetSage2: yüklenen şarkı → melodi (ABC)
                     YuE2-3B: melodi + söz + stil → yeni şarkı (48 kHz)
                  sonuç ─► S3 outputs/ (MP3 320k + FLAC + ABC nota)
                  ya da ACE-Music V1 Flash (acemusic serve): nota + söz + stil → şarkı
                     (iki modelden biri GPU'da; iş hangisini isterse o yüklenir)
                  BS-RoFormer: şarkı → altyapı + vokal (YuE2 durdurulur, GPU'yu tek başına kullanır)
                  "Üretim sonunda GPU'yu durdur" seçiliyse iş bitince ~30 sn'de,
                  değilse 10 dk iş yoksa kendini kapatır
yue-janitor (dakikada bir): boştaki/ölü GPU'yu durdurur, bekleyen iş varsa başlatır
```

## Nasıl çalışır (cover)
1. SheetSage2 kaynak kayıttan vokal + enstrüman melodisini akor olmadan ABC notasına çevirir.
2. YuE2 bu melodiyi `cot=melody` ile, senin **stil** ve **söz** girdinle yeniden seslendirir.
3. Orijinal şarkıcının sesi klonlanmaz; melodi korunur, vokal ve düzenleme stile göre üretilir.

İyi sonuç için sözlerin bölüm sırası (`[Verse]`, `[Chorus]`…) ve hece sayısı orijinal melodiye yakın olmalı.

## Ses kaydı ve YouTube
"Ses kaydet" telefonda ya da bilgisayarda mikrofonla kaydeder; kayıt bir şarkıya eklenir ve yüklenen her ses gibi düzenlenir. YouTube hesabı bağlıysa `yue-publish` Lambda'sı kaydı siyah zeminde adı yazan bir videoya çevirip liste dışı yükler (GPU gerekmez). Bir kerelik Google kurulumu stüdyoda "YouTube hesabı" penceresinde yazar: web istemcisine `https://studio.serkanify.com/` yönlendirme adresi, istemci gizli anahtarı, uygulamayı "In production"a almak (Testing'de izin 7 günde düşer).

### iPhone'da uygulama gibi
Safari'de `studio.serkanify.com` → Paylaş → "Ana Ekrana Ekle" (`web/manifest.json`, `web/sw.js`). Tam ekran açılır, bağlantı yokken de açılıp kaydeder; kayıt cihazda bekler. Ana ekran uygulamasının deposu Safari'den ayrıdır: şifre bir kez daha girilir. iOS mikrofon iznini uygulama her sıfırdan açıldığında yeniden sorabilir (WebKit 215884).

## Maliyet (eu-central-1)
| Kalem | Tutar |
|---|---|
| Sabit (80 GB gp3 disk + S3 + Lambda/DynamoDB/CloudFront free tier) | ≈ $8/ay |
| GPU g6.xlarge on-demand (sadece açıkken) | ≈ $1/saat |
| İlk şarkı, "GPU'yu durdur" açık (açılış ~3 dk + üretim ~3 dk + vokal ayrımı ~3,5 dk) | ≈ $0.17 |
| Aynı, "GPU'yu durdur" kapalı (+10 dk boşta bekleme) | ≈ $0.33 |
| Aynı oturumda sonraki şarkı (üretim + vokal ayrımı + YuE2'yi yeniden yükleme) | ≈ $0.15 |

Kapasite yoksa sırasıyla `g5.xlarge` → `g6.2xlarge` → `g5.2xlarge` → `g6e.xlarge` denenir (iş gönderilince hemen,
sonra janitor ile dakikada bir; kutu tek AZ'de, `eu-central-1b`). Açılışta önce en son çalışan tip denenir; Frankfurt'ta `g6.2xlarge` / `g6e.xlarge` kapasitesi sık sık olmuyor. Bütçe alarmı: $30/ay (`yue-monthly`).

## Repo
| Yol | İçerik |
|---|---|
| `bootstrap/bootstrap.yaml` | Bir kez admin ile: TF state bucket, `yue-github-deploy` (OIDC) ve `yue-ops` rolleri, yetki sınırı |
| `infra/` | Terraform: VPC, GPU EC2, S3, DynamoDB, Lambda, CloudFront, budget |
| `api/handler.py` | API + janitor Lambda |
| `publish/` | YouTube'a yükleyen Lambda; terraform'u elle çalıştırmadan önce `bash publish/build.sh` |
| `worker/` | GPU kutusu: `boot.sh` (her açılış), `setup.sh` (sürücü/venv/model, idempotent), `agent.py`, systemd unit'leri, `turbo.env` |
| `web/` | Arayüz (statik) |
| `.github/workflows/deploy.yml` | `main`'e push → terraform apply + web yayını + boştaki worker'ı güncelle |

Model ağırlıkları hiçbir zaman Mac'e inmez; GPU kutusu repo'yu GitHub'dan, modelleri Hugging Face'ten sabit revizyonlarla çeker (`worker/setup.sh` `MODELS` ve `worker/turbo.env` `YUE2_*_REVISION` birlikte güncellenir).

## İşletim
Studio adresi: https://studio.serkanify.com (CloudFront + ücretsiz ACM sertifikası, `us-east-1`). DNS Netlify'da: `studio` CNAME → CloudFront alan adı, artı ACM doğrulama CNAME'i. Tarayıcıdaki giriş alan adına göre saklanır; adres değişince bir kez yeniden giriş gerekir.

```bash
# yerel ops profili (claude-ops kullanıcısı yue-ops rolünü üstlenir)
aws configure set profile.yue.role_arn arn:aws:iam::730335425452:role/yue-ops
aws configure set profile.yue.source_profile claude-ops
aws configure set profile.yue.region eu-central-1

aws ssm get-parameter --name /yue/passcode --with-decryption --query Parameter.Value --output text --profile yue
aws ssm start-session --target <instance-id> --profile yue      # tail -f /var/log/yue-agent.log /var/log/yue2-serve.log
```

## Lisans
Bu repo: Apache-2.0. YuE2 ağırlıkları **CC BY-NC 4.0** (+ yaratıcılar için ek izin); şirket olarak ticari kullanım için M-A-P ile iletişime geçilmeli.
[ACE Music](https://acemusic.ai) V1 Flash ağırlıkları **ACE Music v1 Flash Community License**: ticari kullanım yıllık 500 bin $ ciroya kadar serbest; başkalarına müzik üretim servisi olarak açmak ayrı lisans ister; arayüzde "ACE Music" bağlantısı gösterilmeli.
