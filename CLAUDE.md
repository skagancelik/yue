# Serkanify Studio

YuE2 ile cover / şarkı üretim stüdyosu (`studio.serkanify.com`). Mimari, maliyet ve işletim: [README.md](README.md).
Kullanıcıyla Türkçe konuş; arayüz metinleri Türkçe, kod ve commit mesajları İngilizce.

## Yapı
| Yol | Ne |
|---|---|
| `web/` | Statik arayüz, derleme yok. `app.js` form/işler, `daw.js` + `timeline.js` zaman çizelgesi editörü, `score-model.js` ABC modeli, `lyrics-layout.js` hece yerleşimi, `arrange.js` YuE2'ye gidenin derlenmesi, `align.js` |
| `api/handler.py` | Tek Lambda: API + janitor (DynamoDB `yue-jobs`, S3, EC2 başlat/durdur) |
| `worker/` | GPU kutusu: `agent.py` işleri Turbo'ya (`/v1/jobs`, `/v1/covers`) yollar; `setup.sh` sürücü/venv/model (idempotent); `turbo.env` YuE2-Turbo ayarları |
| `web/pad.js` + `web/placing.js` | Editörün tuş takımı (mobil öncelikli): notalar/kelimeler arasında gezme, Erken/Geç, Kısalt/Uzat, Birleştir/Böl/Ekle/Sil, "Sırayla diz" (nota nota hece koyma), "Oto diz" (seçili heceden sonrasını yeniden yerleştir) ve klavye karşılıkları. `placing.js` hece tarafının saf mantığı (`{ map, melisma }`): itilen heceler kendi cümlesinde kalır, silinen/birleşen notanın hecesi yandaki notaya geçer. Nota tarafı `ScoreModel.nudgeNote/stretchNote/joinNotes/splitNote/addAfter` |
| `web/recorder.js` | Ses kaydet: tam ekran kayıt (mobil öncelikli), her saniye IndexedDB'ye yazılır; bitince ad, şarkı (yeni/mevcut) ve YouTube sorulur, normal kayıt (source, `recorded`) olur |
| `web/manifest.json` + `web/sw.js` | Ana ekrana eklenen uygulama. `sw.js` önce ağ, ağ yoksa kopya; `index.html`'e eklenen her dosya `SHELL` listesine de girer (test denetler) |
| `publish/` | `yue-publish` Lambda'sı: kaydın süresini/arama dizinini yazar, siyah zeminde adı yazan MP4 yapar (statik ffmpeg + libass; bu derlemede `drawtext` yok), YouTube'a **liste dışı** yükler. `build.sh` paketi hazırlar (terraform'dan önce). API işi S3'e `publish/<source id>` yazarak verir: yetki sınırı rolün Lambda çağırmasına izin vermiyor. OAuth sırrı ve yenileme anahtarı `private/youtube-oauth.json`'da |
| `web/midi.js` | MIDI oku/yaz, skoru MIDI'ye (editörde "MIDI indir"), MIDI'yi Vocal'a ("MIDI'den nota"), saniyedeki notaları vuruş ızgarasına (`toScore`: tempo/vuruş uydurma ya da SheetSage2 notasına hizalama) |
| `worker/voice_notes.py` + `voice-score.js` + `setup-voice.sh` | Ses modeli GAME (openvpi, ONNX, CPU): söylenen/mırıldanan notalar; SheetSage2'nin ızgarasına oturtulup en yeni çıkarma olur |
| `infra/` | Terraform (eu-central-1) |
| `tests/web.test.js` | Tarayıcısız web mantığı testleri |
| `worker/setup-youtube.sh` + `agent.py` `fetch_youtube` | YouTube'dan al: bağlantıdaki videonun sesi GPU kutusunda yt-dlp (+ Deno) ile indirilir, kayıt olur, melodi çıkarılır, ilk tasarım editörde açılır. AWS'den çerezsiz indirme bot denetimine takılıyor (doğrulandı): bağlantı yolu studio'ya yüklenen cookies.txt ile çalışır. "Videolarım" bağlı kanalı sunucudan listeler; seçilen video Google Data Portability ile gelir: ayrı, bir kerelik izin (ayrı OAuth isteği, 30/180 gün, refresh token `private/youtube-oauth.json`), arşivi sunucu ister ve janitor izler (`advance_portability`; Google günde bir arşiv verir, bir arşiv o ana kadarki tüm videoları kapsar), hazır olunca `fetch_portability` zip'ten HTTP aralıklarıyla yalnız seçilen videoyu okur. Yedek: video dosyası yükleme (tarayıcı sesini WAV'a çevirir) |
| `worker/setup-ace.sh` + `ace.py` + `ace-serve.service` | İkinci şarkı modeli ACE-Music V1 Flash: `acemusic` programı (sabit sürüm + sha256), kendi Python ortamı, sabit HF revizyonlu ağırlıklar (`/opt/yue/ace`). Formdaki "Model" seçimi; `Arrange.forModel` isteği modele göre çevirir |
| `web/voicing.js` | Kaydın kendisinden mırıltı/söz ayrımı: ünsüz (tıslama) olmayan ≥5 sn'lik sesli bölümler mırıltıdır; nota saniyeleri kayda perde eşleşmesiyle oturtulur (`fit`). Worker'da `prepare.js` kaydı (ffmpeg, 16 kHz) okuyup `Align.autoAlign`'a verir: mırıldanan yere söz konmaz |
| `worker/setup-magenta.sh` + `accompany.py` | Eşlik: Magenta RealTime 3 (Google DeepMind, CC BY 4.0) kaydı dinleyip bas/davul/diğer çalar. Resmi MLX dışa aktarımı MLX'in CUDA arka ucuyla (`mlx[cuda12]`), kendi ortamı `/opt/yue/mrt`; dosyalar GCS'den sabit generation + md5. Kayıt çıktıya girmez: rol başına ayrı WAV, kayda hizalı (40 ms gecikme kesilir, aynı uzunluk). Kayıttaki "Eşlik üret" |
| `worker/lyric_check.py` | Söz netliği: ayrılmış vokali Whisper'la dinler, sözlere harf harf yakınlığını puanlar (`setup-asr.sh` ayrı venv) |

## Doğrulama
```bash
node tests/web.test.js
python3 tests/lyric_check_test.py && python3 tests/youtube_test.py && python3 tests/ace_test.py && python3 tests/accompany_test.py && python3 tests/publish_test.py && bash -n worker/setup-asr.sh
python3 -m py_compile api/handler.py publish/publish.py worker/agent.py worker/ace.py worker/accompany.py worker/transcribe.py worker/voice_notes.py
bash -n worker/setup.sh worker/boot.sh worker/setup-voice.sh worker/setup-youtube.sh worker/setup-ace.sh worker/setup-magenta.sh publish/build.sh
for f in web/*.js worker/prepare.js worker/voice-score.js; do node --check "$f"; done
```
PR'larda `.github/workflows/check.yml` bunları koşar. Arayüz değişikliği tarayıcıda `python3 -m http.server 5178 -d web` ile görülür (API olmadan liste boş kalır).
Worker/GPU değişiklikleri yalnız gerçek açılışta doğrulanır: PR'da "GPU'da denenmedi" diye açıkça yaz.

## Dağıtım
`main`'e push → `.github/workflows/deploy.yml` (OIDC rolü `yue-github-deploy`): lint, `terraform apply`, web S3+CloudFront, boştaki worker'ı günceller. Yani merge = prod.
AWS kimlik bilgisi gerekmez; iş PR açmakla biter. Commit/push/merge kullanıcı isteyince.
Turbo commit'i (`TURBO_REF`) ve HF model revizyonları (`MODELS` + `turbo.env` `YUE2_*_REVISION`) sabittir; bilerek ve birlikte yükseltilir.

## YuE2 hakkında bilinmesi gerekenler
- YuE2 girdisi: tek global stil (`[Tags]`), söz metni ve isteğe bağlı ABC nota. Notada iki ses var: `Vocal` söylenir, `Ins` çalınır; akorlar yalnız `cot=full`'da. Hece→nota hizalama kanalı, fonem, ses klonlama ya da zamana bağlı talimat alanı **yok**. Söz bölümleri ABC'deki `% section` yorumlarıyla ad ve sırayla eşleşir; `[saxophone solo]` gibi etiketler yalnız ipucudur. Modele giden ABC'ye `w:` satırı koyma.
- Hece yerleşimi modeli dolaylı yönlendirir: `arrange.js` `compile` hecesiz Vocal notalarını Ins'e taşır (alamıyorsa susturur), nota bölümlerini sözlerin yerleştiği yere göre adlandırır, söz etiketlerini düzenler, izleri İngilizce stil cümlelerine + BPM'e çevirir.
- YuE2 heceyi notaya kendisi eşler; en iyi, nota ile hece sayısı tuttuğunda ve söz satırı melodi cümlesiyle (nefesle, ≥ sekizlik sus) örtüştüğünde izler. Bu yüzden `compile` sözü **her satır bir söylenen cümle** olacak şekilde yeniden satırlar ve notayı **1 hece = 1 nota**ya yaklaştırır: iki hecenin paylaştığı nota bölünür, aynı perdeden ya da on altılıktan kısa melisma notası öncekine bağlanır. Farklı perdeli melismalar kalır. `Align.fitLine` satır içinde hangi notanın hece alacağını seçer (tekrar eden perde, vuruş, uzun nota hece; kısa geçiş notası melisma; nefes kelime içine düşmez).
- **Mırıltı (dım dım) insan sesiyle çıkmasın:** sözü olmayan bir melodi Vocal'da kalırsa YuE2 onu bir sesle söyler. `compile` hecesiz Vocal notalarını Ins'e verir (Ins'in o an sustuğu her notayı, ölçünün geri kalanı dolu olsa da), veremediklerini susturur; söylenmeyen bölümler sözde kendi boş etiketiyle gider (`[Intro]`, `[Interlude]`, `[Outro]`) ve stil bunu söyler ("instrumental intro and interlude with the melody on a lead instrument"; stil zaten "instrumental" diyorsa eklenmez).
- **Söz satırları yazıldığı gibi gider:** yazılan satır kayıttaki bir nefeste yalnız iki yarısı da ≥ 4 hece kalıyorsa bölünür (kısa nefesler sözü "hiç" / "ki" diye parçalamasın); ACE'ye hiç bölünmeden gider.
- **Tempo stilden:** stilde "72 BPM" yazıyorsa notanın Q'su ona (ya da notanın yazılışına göre 2 katına/yarısına) ayarlanır; kayıttan çıkan nota serbest söylendiği için çoğu zaman başka tempo yazar (125 ↔ 72 BPM hissi = Q 144).
- Yeni eser tasarımı editörde ilk açıldığında transkripsiyon vuruştan kaymışsa notalar otomatik hizalanır (`tidy`) ve heceler hizalanmış notalara yerleşir (geri alınabilir).
- **Editör esastır:** zaman çizelgesindeki notalar, notalara oturan heceler ve Bölüm şeridi tek doğrudur. Form metni, derlenmiş iş sözleri ya da sözlere yazılmış `[Verse]` etiketleri bunu ezemez; editörün gösterdiği, gönderilenle aynı olmalı ("farklı görünebilir" uyarısı yok). Hangi sözlerin kullanılacağı uyarılarda açıkça söylenir.
- **Editör sade ve telefonda kullanılır kalsın:** üst çubukta yalnız çal, geri al, Söz, ⋯ ve Kaydet; ara sıra gereken araç ⋯ menüsüne girer. Dokunmada parmak kaydırır, dokunuş seçer, yalnız seçili olan sürüklenir (`onPress`). Söz panelinde yazılan anında hecelere yansır (`typeDawLyrics`), "Uygula" yok.
- **Eser tasarımı:** bir kaydın (ses) yanında, YuE2'ye giden adlı tasarım (ABC + söz + hece yerleşimi + izler), kayıt başına birden çok. Stil formda kalır. Metin "ses kaydından" ile "eser tasarımı «ad»" ayrımını korur; editör kayıtları tasarıma gider.
- **Melodi çıkarma iki model:** "Notayı çıkar" SheetSage2'yi (GPU: tempo, ölçü, akor, Ins) ve ses modeli GAME'i (CPU, şarkı sesi için: Vocal) yan yana koşar; GAME'in notaları SheetSage2 notasının ızgarasına hizalanır (`Midi.toScore` template modu) ve en yeni sürüm olarak kaydedilir, SheetSage2'ninki ondan önceki sürümdür. Biri çökerse öteki tek başına not verir. GAME ağırlıkları CC BY-NC-SA 4.0. Gerçek vokal kıyası (vocadito, COnP F1): GAME 0.75, Basic Pitch 0.48–0.62, pYIN 0.61, iki insan işaretçinin uyumu 0.86.
- **Kötü sonuçta önce notaya bak:** SheetSage2 transkripsiyonları sık sık on altılık kaymış başlangıçlar ve tek tük farklı ölçülü (2/4) ölçüler üretir; YuE2 notayı yazıldığı gibi okur. Stil ya da akoru suçlamadan önce payload'daki ABC'de vuruş dışı başlangıçları ve ölçü değişimlerini kontrol et. Editördeki "Notaları hizala" (`ScoreModel.tidy` = `evenMeter` + `quantize`) bunu düzeltir.
- Enstrümantal: sözler yalnız bölüm etiketleriyle gider, Vocal notaları Ins'e geçer, stil "Instrumental, no vocals …" der (YuE2'nin önerdiği yol).
- Seed yalnız aynı ağırlık + aynı çalışma ortamında aynı sonucu verir.

## ACE-Music V1 Flash hakkında
- İkinci model, formda seçilir (`model: "ace"`; iş kaydında `model`). Girdisi: caption (= stil), etiketli söz, ABC nota (`score`). Nota düzeni YuE2'ninkiyle aynı (SheetSage2: `V: Vocal`, `V: Ins`, akorlar, `% section`), bu yüzden `compile` çıktısı aynen gider; `Arrange.forModel` yalnız YuE2'ye özgü olanı ayıklar (stilin başındaki dil: ACE dili sözden anlar). `cot` ve `cfg_scale` yok; akorlar notadaysa izlenir. Tempo/ton/ölçü notanın başlığından, süre notanın uzunluğundan (`ace.score_seconds`).
- Stil + söz birlikte en çok 4096 karakter. Bölüm etiketine düzenleme notu yazılabilir: `[Chorus - Full Band]`.
- Sesten üretmez: eser tasarımı yoksa kaydın melodisi çıkarılıp (sözlü ise `prepare.js` ile) nota olarak gider.
- GPU'da YuE2 ile aynı anda durmaz (ikisi de 24 GB'ın çoğunu alır): agent modeli işe göre değiştirir (`start_engine`), farklı modelin işleri sırayla çalışır.
- Lisans: ACE Music v1 Flash Community License. Ticari kullanım serbest (yıllık ciro 500 bin $'a kadar); başkalarına self-servis müzik üretim servisi sunmak ayrı lisans ister. Müzik üretilen ekranda "ACE Music" → https://acemusic.ai bağlantısı zorunlu (formda model ipucunda).

## Lisans
YuE2 ağırlıkları CC BY-NC 4.0 (+ yaratıcılara ek izin); ticari kullanım için M-A-P'ye danışılmalı.
