# Türk Radyoları

Türkiye'deki internet radyolarını dinlemek için macOS ve Windows masaüstü uygulaması (Tauri 2).

Radyo listesi ve yayın adresleri açık [Radio Browser](https://www.radio-browser.info) veritabanından
her açılışta güncel olarak çekilir (yaklaşık 700+ çalışan istasyon). İnternet veya API erişilemezse
`src/fallback-stations.js` içindeki 60 popüler istasyonluk yedek liste kullanılır.

## İndir
En son sürüm: **[Releases sayfası](https://github.com/eyupsamet/turk-radyolari/releases/latest)**

- **macOS** (Apple Silicon ve Intel): `.dmg` dosyasını indirip uygulamayı Uygulamalar klasörüne sürükleyin.
- **Windows 10/11**: `*-setup.exe` dosyasını indirip çalıştırın (alternatif: `.msi`).

## Özellikler
- Arama, kategoriler (Pop, Türkü, Arabesk, Rock, Slow, Sanat, Haber, Dini, Jazz…)
- Favoriler, ses seviyesi ve son dinlenen radyo hatırlanır
- MP3/AAC ve HLS (.m3u8) yayın desteği
- Boşluk tuşu ile çal/durdur, klavyedeki medya tuşları
- Tepside (macOS menü çubuğu / Windows bildirim alanı) arka planda çalışma: pencere kapatılınca radyo
  çalmaya devam eder; tepsi menüsünden çalan radyo, Çal/Durdur, Pencereyi Göster ve Çıkış
- Pastel tema: [coolors paleti](https://coolors.co/palette/cdb4db-ffc8dd-ffafcc-bde0fe-a2d2ff)

## Performans
- Tüm API aynalarına paralel istek; ilk yanıt kullanılır, diğerleri iptal edilir
- İstasyon listesi yerelde önbelleklenir (6 saat taze), açılışta anında gösterilir, arka planda yenilenir
- Arama/kategori bilgisi bir kez hesaplanır; istasyon kartları yeniden oluşturulmaz, yeniden kullanılır
- Logolar yalnızca görünür olunca ve en fazla 6 paralel yüklenir; bozuk logo adresleri hatırlanır
- Fareyle üzerine gelinen radyonun yayın sunucusuna önceden bağlanılır (preconnect)

## Kesintisiz dinleme
- **Arabellekli yerel aktarıcı (Rust):** MP3/AAC yayınları 127.0.0.1 üzerindeki aktarıcıdan geçer. Aktarıcı
  önce ~6 sn ses biriktirir; oynatıcı hep bu kadar geriden çalar, böylece kısa ağ/sunucu takılmalarında
  ses kesilmez. Sunucu bağlantısı koparsa aktarıcı arka planda yeniden bağlanır (`src-tauri/src/stream_proxy.rs`).
- **HLS (.m3u8):** hls.js ile canlı uçtan 3 parça geride çalınır, 60 sn'ye kadar önden indirilir, hatalı parçalar tekrar denenir.
- **Hızlı geçiş:** oynatıcının deneme isteği ile asıl isteği aynı sunucu bağlantısını paylaşır; ön arabellek
  için ilk veriden sonra en fazla 1 sn beklenir. Fare bir radyonun üzerinde durunca yayına önceden bağlanılır
  (MP3/AAC) ya da HLS alt listesi önceden çözülür. Ölçülen geçiş: çoğu radyoda 0,3–1,2 sn.
- **Kalite:** aynı radyonun birden fazla kaydı varsa en yüksek bit hızlı yayın seçilir; diğerleri yedek tutulur
  ve en iyisi açılmazsa sıradakine geçilir. HLS'de en yüksek kalite seviyesinden başlanır.
- **Bekçi:** yayın 12 sn ilerlemezse, hata verirse ya da biterse artan aralıklarla otomatik yeniden bağlanılır;
  internet geri gelince hemen bağlanılır.

## Geliştirme
Gerekenler: Node.js, Rust (rustup). Windows'ta ayrıca WebView2 (Windows 10/11'de hazır gelir) ve
Visual Studio C++ Build Tools.

```bash
npm install
npm run dev      # geliştirme modunda aç
npm run build    # kurulum paketini üret
```

Çıktılar:
- macOS: `src-tauri/target/release/bundle/macos/Türk Radyoları.app` ve `bundle/dmg/*.dmg`
- Windows: `src-tauri/target/release/bundle/nsis/*-setup.exe` ve `bundle/msi/*.msi`

Windows paketi Windows üzerinde derlenmelidir. `v1.0.1` gibi bir etiket gönderildiğinde
`.github/workflows/build.yml` hem macOS (universal) hem Windows paketlerini derleyip GitHub Releases'e yükler.

## Not
Uygulama imzasız olduğu için macOS ilk açılışta uyarı verebilir: Finder'da uygulamaya sağ tıklayıp
"Aç" deyin. Windows'ta SmartScreen uyarısında "Ek bilgi → Yine de çalıştır" seçin.

## Hata ayıklama
`RADIO_DEBUG=1` ile açıldığında geçiş süreleri ve aktarıcı arabellek bilgisi stderr'e yazılır:

```bash
open --env RADIO_DEBUG=1 --stderr /tmp/radyo.log "src-tauri/target/release/bundle/macos/Türk Radyoları.app"
```

## Lisans
MIT — ayrıntılar için [LICENSE](LICENSE).
