// Türk Radyoları — istasyonlar Radio Browser (radio-browser.info) açık veritabanından çekilir.
//
// Performans yapısı:
//  • Paralel istek: tüm API aynalarına aynı anda istek atılır, ilk yanıt kazanır, diğerleri iptal edilir.
//  • Önbellek (stale-while-revalidate): liste localStorage'da saklanır; açılışta anında gösterilir,
//    arka planda yenilenir.
//  • Ön hesaplama: arama metni ve kategori üyeliği her istasyon için bir kez hesaplanır.
//  • DOM yeniden kullanımı: her istasyon kartı bir kez oluşturulur; filtrede sadece sıralanır.
//  • Logolar: yalnızca görünür olunca, en fazla 6 paralel yüklenir; bozuk adresler hatırlanır.
//  • Ön bağlantı: fare bir radyonun üzerine gelince yayın sunucusuna preconnect yapılır.
(() => {
  const API_SERVERS = [
    "https://de1.api.radio-browser.info",
    "https://de2.api.radio-browser.info",
    "https://fi1.api.radio-browser.info",
    "https://nl1.api.radio-browser.info",
    "https://at1.api.radio-browser.info",
  ];
  const STATION_QUERY = "countrycode=TR&hidebroken=true&order=clickcount&reverse=true&limit=1000";
  const CACHE_KEY = "stations_v3"; // v3: kalite seçimi + yedek yayınlar
  const CACHE_FRESH_MS = 6 * 60 * 60 * 1000; // 6 saat taze kabul et
  const FETCH_TIMEOUT_MS = 8000;
  const LOGO_CONCURRENCY = 6;

  const CATEGORIES = [
    { id: "all", label: "Tümü" },
    { id: "fav", label: "★ Favoriler" },
    // tag: Radio Browser etiketlerine, name: istasyon adına uygulanır. İkisi de fold() edilmiş
    // (küçük harf, Türkçe karakterler ASCII'ye çevrilmiş) metinde çalışır. Kelime sınırları
    // önemli: "turku" Turkuvaz'ı, "classic" classic rock'ı yakalamamalı.
    { id: "pop", label: "Pop",
      tag: /\bpop\b/,
      name: /pop|\b(metro fm|super ?(fm|2)|best fm|power ?turk|power fm|number ?one|fenomen|show radyo|trt fm|virgin|alem fm|kiss turk|genc ?kral)(?!.*(slow|akustik|dans|dance|love|rock))/ },
    { id: "turku", label: "Türkü / Halk",
      tag: /turku(?![va])|\bhalk\b|folk|\bthm\b|oyun havasi|yoresel|deyis|baglama/,
      name: /turku(?![va])|deyis|cem radyo|pir yolu|memleketim|karadeniz|seymen|yoresel/ },
    { id: "arabesk", label: "Arabesk",
      tag: /arabesk|arabsk|arabesque|fantazi|fantezi|damar/,
      name: /arabesk|damar|tatlises|ferdi|muslum/ },
    { id: "rock", label: "Rock",
      tag: /rock|metal|\balternative\b|punk|grunge/,
      name: /rock|eksen|metal/ },
    { id: "slow", label: "Slow",
      tag: /\bslow\b|romantic|\blove\b|easy listening|ballad|akustik|acoustic|acustic/,
      name: /slow|\blove\b|romantik|akustik|\bjoy ?turk(?! rock)|^joy fm$/ },
    { id: "sanat", label: "Türk Sanat / Klasik",
      tag: /\bsanat\b|\btsm\b|fasil|nagme|klasik|(^|,)classic(al)?(,|$)|\bopera\b/,
      name: /sanat|klasik|classic(?!.*(rock|hit))|nagme|fasil|meyhane/ },
    { id: "haber", label: "Haber / Spor",
      tag: /\bnews\b|haber|\bsports?\b|\bspor\b|ekonomi|finance|trafik|traffic/,
      name: /haber|news|\bspor|aspor|trafik|trt radyo 1\b|bloomberg/ },
    { id: "dini", label: "Dini",
      tag: /islam|religio|\bdini\b|ilahi|quran|kur.?an|\bmeal\b|hatim|tasavvuf|devotional/,
      name: /ilahi|kur.?an|quran|\bmeal|diyanet|semerkand|lalegul|hatim|mekke/ },
    { id: "jazz", label: "Jazz / Elektronik",
      tag: /jazz|electronic|elektronik|\bdance\b|house|lounge|chill|techno|trance|\bedm\b|\bclub|ambient|downtempo|lo-?fi|drum and bass|disco/,
      name: /jazz|dance|\bdans\b|house|lounge|chill|electronic|elektronik|club/ },
  ];

  const $ = (id) => document.getElementById(id);
  const audio = $("audio");
  const listEl = $("list");
  let stations = [];
  let byId = new Map();
  let category = "all";
  let query = "";
  let current = null;
  let hls = null;
  let apiBase = null;
  const favs = new Set(loadJSON("favs", []));
  const badLogos = new Set(loadJSON("badLogos", []));

  function loadJSON(key, def) {
    try { return JSON.parse(localStorage.getItem(key)) ?? def; } catch { return def; }
  }
  function saveJSON(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
  }
  const norm = (s) => (s || "").toLocaleLowerCase("tr");

  // ---- Ağ: paralel istek + zaman aşımı ----
  async function fetchStationsParallel() {
    const controllers = API_SERVERS.map(() => new AbortController());
    const timer = setTimeout(() => controllers.forEach((c) => c.abort()), FETCH_TIMEOUT_MS);
    try {
      return await Promise.any(API_SERVERS.map(async (base, i) => {
        const res = await fetch(`${base}/json/stations/search?${STATION_QUERY}`, { signal: controllers[i].signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!Array.isArray(data) || !data.length) throw new Error("boş yanıt");
        // Kazanan belli oldu: diğer istekleri iptal et
        controllers.forEach((c, j) => j !== i && c.abort());
        return { data, base };
      }));
    } finally {
      clearTimeout(timer);
    }
  }

  // Yalnızca gereken alanları sakla (önbellek boyutu küçük kalsın)
  const KEEP = ["stationuuid", "name", "url_resolved", "favicon", "tags", "bitrate", "codec", "state", "hls"];
  const STREAM_KEYS = ["url_resolved", "bitrate", "codec", "hls"];

  // Kalite puanı: bit hızı (bilinmeyen = 0); eşitlikte AAC (aynı bit hızında daha iyi ses) öne geçer
  const quality = (s) => (s.bitrate > 0 ? s.bitrate : 0) + (/aac/i.test(s.codec || "") ? 0.5 : 0);

  // Aynı radyonun birden fazla kaydı varsa en kaliteli yayını seç, diğerlerini yedek olarak sakla.
  // Kimlik (favoriler / son dinlenen) en popüler kayıttan gelir; liste sırası popülerliğe göre kalır.
  function slim(list) {
    const groups = new Map();
    for (const s of list) {
      if (!s.url_resolved || !s.name) continue;
      const key = norm(s.name.trim()).replace(/\s+/g, " ");
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(s);
    }
    const out = [];
    for (const entries of groups.values()) {
      const popular = entries[0];
      const ranked = [...entries].sort((a, b) => quality(b) - quality(a));
      const best = ranked[0];
      const o = {};
      for (const k of KEEP) o[k] = best[k];
      o.stationuuid = popular.stationuuid;
      o.name = popular.name.trim();
      o.favicon = popular.favicon || best.favicon;
      o.tags = popular.tags || best.tags;
      o.state = popular.state || best.state;
      const seenUrls = new Set([best.url_resolved]);
      const alts = [];
      for (const a of ranked.slice(1)) {
        if (seenUrls.has(a.url_resolved)) continue;
        seenUrls.add(a.url_resolved);
        const alt = {};
        for (const k of STREAM_KEYS) alt[k] = a[k];
        alts.push(alt);
      }
      if (alts.length) o.alts = alts;
      out.push(o);
    }
    return out;
  }

  // Kategori eşleştirmesi için: Türkçe küçük harf + ASCII'ye katlama ("İLAHİ", "ILAHI", "ilahi" aynı olur)
  const FOLD = { ı: "i", ş: "s", ğ: "g", ç: "c", ö: "o", ü: "u", â: "a", î: "i", û: "u" };
  const fold = (s) => norm(s).replace(/[ışğçöüâîû]/g, (ch) => FOLD[ch]).replace(/\s+/g, " ").trim();

  // Radio Browser'daki toplu eklenmiş kayıtlarda anlamsız "classical" etiketi yaygın
  // (ör. yalnızca "classical" ya da "islamic، classical"); bu durumda etiket yok sayılır.
  // "local news" de müzik radyolarını Haber'e taşımasın.
  function cleanTags(raw) {
    let tags = fold((raw || "").replace(/،/g, ",")).split(",").map((t) => t.trim()).filter(Boolean);
    tags = tags.filter((t) => t !== "local news");
    if (tags.length && tags.every((t) => t === "classical" || t === "islamic")) {
      tags = tags.filter((t) => t !== "classical");
    }
    return tags.join(",");
  }

  function categoriesOf(s) {
    const n = fold(s.name), t = cleanTags(s.tags);
    const out = new Set();
    for (const c of CATEGORIES) {
      if (c.tag && (c.tag.test(t) || c.name.test(n))) out.add(c.id);
    }
    return out;
  }

  // Arama / kategori bilgisini bir kez hesapla
  function prepare(list) {
    for (const s of list) {
      const n = norm(s.name), t = norm(s.tags), st = norm(s.state);
      s._search = `${n} ${t} ${st}`;
      s._cats = categoriesOf(s);
    }
    return list;
  }

  function setStations(list, source) {
    stations = prepare(list);
    byId = new Map(stations.map((s) => [s.stationuuid, s]));
    // Eski kartları at: yeni listede olmayanların DOM düğümleri bellekte kalmasın
    for (const id of nodeCache.keys()) if (!byId.has(id)) nodeCache.delete(id);
    // Çalan istasyon nesnesini yenisiyle eşle
    if (current && byId.has(current.stationuuid)) current = byId.get(current.stationuuid);
    const labels = { live: "canlı istasyon", cache: "istasyon", fallback: "istasyon (çevrimdışı yedek liste)" };
    $("count").textContent = `${stations.length} ${labels[source]}`;
    render();
  }

  async function init() {
    renderTabs();
    const cached = loadJSON(CACHE_KEY, null);
    const hasCache = cached && Array.isArray(cached.data) && cached.data.length;

    // 1) Önbellek varsa anında göster
    if (hasCache) {
      setStations(cached.data, "cache");
      apiBase = cached.base || null;
    }
    restoreLast();

    // 2) Önbellek eskiyse (ya da yoksa) arka planda yenile
    if (!hasCache || Date.now() - cached.ts > CACHE_FRESH_MS) {
      try {
        const { data, base } = await fetchStationsParallel();
        apiBase = base;
        const list = slim(data);
        saveJSON(CACHE_KEY, { ts: Date.now(), base, data: list });
        setStations(list, "live");
        if (!current) restoreLast();
      } catch {
        if (!hasCache) { setStations(slim(window.FALLBACK_STATIONS || []), "fallback"); restoreLast(); }
      }
    } else {
      $("count").textContent = `${stations.length} canlı istasyon`;
    }
  }

  function restoreLast() {
    if (current) return;
    const s = byId.get(loadJSON("last", null));
    if (s) selectStation(s, false);
  }

  // ---- Logo yükleyici: görünürlük + eşzamanlılık sınırı ----
  const logoQueue = [];
  let logoActive = 0;
  function pumpLogos() {
    while (logoActive < LOGO_CONCURRENCY && logoQueue.length) {
      const { box, url } = logoQueue.shift();
      if (!box.isConnected) { box.dataset.logo = "pending"; continue; } // görünmüyorsa sonra tekrar
      logoActive++;
      const img = new Image();
      img.decoding = "async";
      img.alt = "";
      const done = () => { logoActive--; pumpLogos(); };
      img.onload = () => { box.textContent = ""; box.appendChild(img); box.dataset.logo = "done"; done(); };
      img.onerror = () => {
        box.dataset.logo = "done";
        badLogos.add(url);
        saveBadLogosSoon();
        done();
      };
      img.src = url;
    }
  }
  let badTimer;
  function saveBadLogosSoon() {
    clearTimeout(badTimer);
    badTimer = setTimeout(() => saveJSON("badLogos", [...badLogos].slice(-2000)), 1000);
  }
  const logoObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const box = e.target;
      logoObserver.unobserve(box);
      if (box.dataset.logo !== "pending") continue;
      box.dataset.logo = "queued";
      logoQueue.push({ box, url: box.dataset.src });
    }
    pumpLogos();
  }, { rootMargin: "300px 0px" });

  // ---- Ön bağlantı (preconnect) ----
  const preconnected = new Set();
  function preconnect(url) {
    try {
      const origin = new URL(url).origin;
      if (preconnected.has(origin) || preconnected.size > 50) return;
      preconnected.add(origin);
      const l = document.createElement("link");
      l.rel = "preconnect";
      l.href = origin;
      l.crossOrigin = "anonymous";
      document.head.appendChild(l);
    } catch {}
  }

  // ---- Arayüz ----
  function renderTabs() {
    const tabs = $("tabs");
    tabs.innerHTML = "";
    for (const c of CATEGORIES) {
      const b = document.createElement("button");
      b.textContent = c.label;
      b.className = c.id === category ? "active" : "";
      b.onclick = () => { category = c.id; renderTabs(); render(); listEl.scrollIntoView?.({ block: "nearest" }); };
      tabs.appendChild(b);
    }
  }

  function filtered() {
    const q = norm(query);
    const out = [];
    for (const s of stations) {
      if (category === "fav") { if (!favs.has(s.stationuuid)) continue; }
      else if (category !== "all" && !s._cats.has(category)) continue;
      if (q && !s._search.includes(q)) continue;
      out.push(s);
    }
    return out;
  }

  function initials(name) {
    return name.replace(/[^\p{L}\p{N} ]/gu, "").split(" ").filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
  }

  function metaText(s) {
    const parts = [];
    if (s.state) parts.push(s.state);
    const tags = (s.tags || "").split(",").filter(Boolean).slice(0, 3).join(", ");
    if (tags) parts.push(tags);
    if (s.bitrate) parts.push(`${s.bitrate} kbps${s.codec && s.codec !== "UNKNOWN" ? " " + s.codec : ""}`);
    return parts.join(" · ") || "Radyo";
  }

  // Her istasyon kartı bir kez oluşturulur ve yeniden kullanılır
  const nodeCache = new Map();
  function nodeFor(s) {
    let li = nodeCache.get(s.stationuuid);
    if (li) return li;
    li = document.createElement("li");
    li.className = "station";
    li.dataset.id = s.stationuuid;

    const box = document.createElement("div");
    box.className = "st-logo";
    box.textContent = initials(s.name);
    if (s.favicon && !badLogos.has(s.favicon)) {
      box.dataset.src = s.favicon;
      box.dataset.logo = "pending";
    }
    li.appendChild(box);

    const text = document.createElement("div");
    text.className = "st-text";
    const n = document.createElement("div"); n.className = "st-name"; n.textContent = s.name;
    const m = document.createElement("div"); m.className = "st-meta"; m.textContent = metaText(s);
    text.append(n, m);
    li.appendChild(text);

    const fav = document.createElement("button");
    fav.className = "st-fav";
    fav.title = "Favori";
    li.appendChild(fav);
    paintFav(li, s);
    nodeCache.set(s.stationuuid, li);
    return li;
  }

  function paintFav(li, s) {
    const on = favs.has(s.stationuuid);
    const btn = li.querySelector(".st-fav");
    btn.classList.toggle("on", on);
    btn.textContent = on ? "★" : "☆";
  }

  function render() {
    const items = filtered();
    const playingId = current && current.stationuuid;
    const nodes = items.map((s) => {
      const li = nodeFor(s);
      li.classList.toggle("playing", s.stationuuid === playingId);
      return li;
    });
    listEl.replaceChildren(...nodes);
    // Görünür hale gelen kartların logolarını izle
    for (const li of nodes) {
      const box = li.firstChild;
      if (box.dataset.logo === "pending") logoObserver.observe(box);
    }
    $("empty").hidden = items.length > 0;
    $("empty").textContent = category === "fav" && !query
      ? "Henüz favori yok. Bir radyonun yanındaki ☆ işaretine tıklayın."
      : "Sonuç bulunamadı.";
  }

  // Olay devri (event delegation): yüzlerce kart için tek dinleyici
  listEl.addEventListener("click", (e) => {
    const li = e.target.closest(".station");
    if (!li) return;
    const s = byId.get(li.dataset.id);
    if (!s) return;
    if (e.target.closest(".st-fav")) { toggleFav(s); return; }
    if (current && current.stationuuid === s.stationuuid) togglePlay();
    else selectStation(s, true);
  });
  // Hızlı geçiş: fare bir radyonun üzerinde kısa süre durursa yayına önceden bağlan
  let hoverId = null;
  let hoverTimer = null;
  listEl.addEventListener("pointerover", (e) => {
    const li = e.target.closest(".station");
    const s = li && byId.get(li.dataset.id);
    if (!s || s.stationuuid === hoverId) return;
    hoverId = s.stationuuid;
    preconnect(s.url_resolved);
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => prewarm(s), 120);
  });
  listEl.addEventListener("pointerleave", () => { hoverId = null; clearTimeout(hoverTimer); });

  const warmedAt = new Map();      // stationuuid -> zaman (aynı radyoyu sık sık ısıtma)
  const hlsResolved = new Map();   // stationuuid -> { url, at }: önceden çözülmüş HLS alt listesi
  function prewarm(s) {
    if (current && current.stationuuid === s.stationuuid && wantPlaying) return;
    const last = warmedAt.get(s.stationuuid);
    if (last && Date.now() - last < 15000) return;
    warmedAt.set(s.stationuuid, Date.now());
    if (isHls(s)) resolveHls(s);
    else if (proxy && !s._direct && window.__TAURI__) {
      window.__TAURI__.core.invoke("prewarm_stream", { url: s.url_resolved }).catch(() => {});
    }
  }
  // HLS ana listesini önceden indirip alt listeyi bul: tıklayınca bir istek (≈1 sn) atlanır
  async function resolveHls(s) {
    try {
      const res = await fetch(s.url_resolved);
      const text = await res.text();
      if (!/#EXT-X-STREAM-INF/.test(text)) return; // zaten alt liste
      // En yüksek BANDWIDTH değerine sahip alt listeyi seç
      const lines = text.split(/\r?\n/);
      let line = null, bestBw = -1;
      for (let i = 0; i < lines.length; i++) {
        const m = /^#EXT-X-STREAM-INF:.*?BANDWIDTH=(\d+)/.exec(lines[i]);
        if (!m) continue;
        const uri = lines.slice(i + 1).find((l) => l && !l.startsWith("#"));
        if (uri && Number(m[1]) > bestBw) { bestBw = Number(m[1]); line = uri; }
      }
      if (line) hlsResolved.set(s.stationuuid, { url: new URL(line, res.url).href, at: Date.now() });
    } catch {}
  }

  function toggleFav(s) {
    if (favs.has(s.stationuuid)) favs.delete(s.stationuuid);
    else favs.add(s.stationuuid);
    saveJSON("favs", [...favs]);
    const li = nodeCache.get(s.stationuuid);
    if (li) paintFav(li, s);
    updateFavBtn();
    if (category === "fav") render(); // yalnızca favori görünümünde liste değişir
  }

  function updateFavBtn() {
    const on = !!current && favs.has(current.stationuuid);
    $("p-fav").textContent = on ? "★" : "☆";
    $("p-fav").classList.toggle("on", on);
  }

  // ---- Tepsi (tray) entegrasyonu ----
  const tauri = window.__TAURI__;
  let lastTray = "";
  function syncTray() {
    if (!tauri) return;
    const payload = { name: current ? current.name : null, playing: !!current && wantPlaying };
    const key = JSON.stringify(payload);
    if (key === lastTray) return; // değişiklik yoksa IPC çağrısı yapma
    lastTray = key;
    tauri.core.invoke("set_now_playing", payload).catch(() => { lastTray = ""; });
  }
  if (tauri) tauri.event.listen("tray-toggle", () => togglePlay());

  // Windows: çerçevesiz pencere için kendi düğmelerimiz (kapat = tepsiye gizle)
  if (tauri && tauri.window) {
    const win = tauri.window.getCurrentWindow();
    $("win-min").onclick = () => win.minimize();
    $("win-max").onclick = () => win.toggleMaximize();
    $("win-close").onclick = () => win.close();
  }

  // ---- Oynatıcı ----
  function setStatus(text, live = false) {
    $("p-status").textContent = text;
    $("p-status").classList.toggle("live", live);
    syncTray();
  }

  function stopStream() {
    if (hls) { hls.destroy(); hls = null; }
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }

  function isHls(s) {
    return s.hls === 1 || /\.m3u8(\?|$)/i.test(s.url_resolved);
  }

  function selectStation(s, autoplay) {
    const prev = current && nodeCache.get(current.stationuuid);
    if (prev) prev.classList.remove("playing");
    current = s;
    saveJSON("last", s.stationuuid);
    $("p-name").textContent = s.name;
    const logo = $("p-logo");
    logo.onerror = () => logo.removeAttribute("src");
    if (s.favicon && !badLogos.has(s.favicon)) logo.src = s.favicon; else logo.removeAttribute("src");
    $("p-play").disabled = false;
    updateFavBtn();
    document.title = `${s.name} — Türk Radyoları`;
    if ("mediaSession" in navigator && window.MediaMetadata) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: s.name, artist: "Türk Radyoları",
        artwork: s.favicon ? [{ src: s.favicon }] : [],
      });
    }
    const li = nodeCache.get(s.stationuuid);
    if (li) li.classList.add("playing");
    if (autoplay) play();
    else stopPlayback("Hazır");
  }

  // ---- Kesinti koruması ----
  // Canlı yayınlar bazen hata vermeden sessizce takılır (sunucu kesintisi, ağ kopması,
  // HLS'de "discontinuity"). Kullanıcı çalmak istediği sürece (wantPlaying) yayın izlenir;
  // ilerlemiyorsa otomatik yeniden bağlanılır.
  const STALL_MS = 12000;      // bu kadar süre ilerleme yoksa takılmış say
  const PREBUFFER_SEC = 6;     // yerel aktarıcının biriktireceği ön arabellek (saniye)
  // Yerel arabellekli aktarıcı (Rust): adres + anahtar; yoksa doğrudan bağlanılır
  let proxy = null;
  if (window.__TAURI__) {
    window.__TAURI__.core.invoke("stream_proxy_info").then((p) => { proxy = p || null; }).catch(() => {});
  }
  let usingProxy = false;
  const MAX_RETRIES = 6;
  let wantPlaying = false;
  let retries = 0;
  let reconnectTimer = null;
  let lastPos = -1;
  let lastProgressAt = 0;
  let playingSince = 0;

  function clearReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  function scheduleReconnect(reason) {
    if (!wantPlaying || reconnectTimer) return;
    stopStream();
    if (retries >= MAX_RETRIES) {
      wantPlaying = false;
      retries = 0;
      $("p-play").textContent = "▶";
      setStatus("Yayına ulaşılamadı — başka bir radyo deneyin");
      return;
    }
    const delay = Math.min(1000 * 2 ** retries, 15000);
    retries++;
    $("p-play").textContent = "⏸";
    setStatus(`${reason} — yeniden bağlanılıyor (${retries}/${MAX_RETRIES})…`);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; startStream(); }, delay);
  }

  // Bekçi: yayın gerçekten ilerliyor mu?
  setInterval(() => {
    if (!wantPlaying || reconnectTimer) return;
    const now = Date.now();
    const pos = audio.currentTime;
    if (pos !== lastPos) {
      lastPos = pos;
      lastProgressAt = now;
      // 30 sn kesintisiz çaldıysa deneme sayacını sıfırla
      if (retries && playingSince && now - playingSince > 30000) retries = 0;
      return;
    }
    if (now - lastProgressAt > STALL_MS) scheduleReconnect("Yayın takıldı");
  }, 3000);

  // İnternet geri gelince beklemeden yeniden bağlan
  window.addEventListener("online", () => {
    if (!wantPlaying) return;
    clearReconnect();
    retries = 0;
    startStream();
  });

  // Geçiş süresi ölçümü (yalnızca RADIO_DEBUG ile çalıştırınca kayda düşer)
  let switchStartedAt = 0;
  const dbg = (msg) => { if (window.__TAURI__) window.__TAURI__.core.invoke("debug_log", { msg }).catch(() => {}); };

  function play() {
    if (!current) return;
    switchStartedAt = performance.now();
    wantPlaying = true;
    retries = 0;
    clearReconnect();
    startStream();
    // Radio Browser'a dinlenme bildir (popülerlik sıralaması için); oynatmayı bekletmez
    if (apiBase) fetch(`${apiBase}/json/url/${current.stationuuid}`, { keepalive: true }).catch(() => {});
  }

  function proxiedUrl(s) {
    const q = new URLSearchParams({
      t: proxy.token,
      kbps: String(s.bitrate > 0 ? s.bitrate : 128),
      pre: String(PREBUFFER_SEC),
      url: s.url_resolved,
    });
    return `http://127.0.0.1:${proxy.port}/stream?${q}`;
  }

  function startStream() {
    if (!current) return;
    stopStream();
    lastPos = -1;
    playingSince = 0;
    $("p-play").textContent = "⏸";
    const s = current;
    const url = s.url_resolved;

    if (isHls(s) && window.Hls && Hls.isSupported()) {
      // HLS: hls.js ile birkaç parça önden indirilir, parça hataları tekrar denenir
      usingProxy = false;
      lastProgressAt = Date.now();
      if (!retries) setStatus("Bağlanıyor…");
      hls = new Hls({
        abrEwmaDefaultEstimate: 2_000_000, // bant genişliğini iyi varsay: en kaliteli seviyeden başla
        maxBufferLength: 60,          // 60 sn'ye kadar önden indir
        maxMaxBufferLength: 120,
        backBufferLength: 30,
        liveSyncDurationCount: 3,     // canlı uçtan 3 parça geride çal (≈ tampon)
        lowLatencyMode: false,
      });
      let mediaRecovered = false;
      // Önceden çözülmüş alt liste varsa onu kullan (tek kullanımlık; oturum kimliği içerebilir)
      const pre = hlsResolved.get(s.stationuuid);
      hlsResolved.delete(s.stationuuid);
      hls.loadSource(pre && !retries && Date.now() - pre.at < 30000 ? pre.url : url);
      hls.attachMedia(audio);
      hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
        // Birden fazla kalite varsa en yükseğinden başla (bağlantı zayıflarsa hls.js düşürür)
        if (data.levels && data.levels.length > 1) hls.startLevel = data.levels.length - 1;
        audio.play().catch(onError);
      });
      hls.on(Hls.Events.ERROR, (_, d) => {
        if (!d.fatal) return;
        if (d.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecovered) { mediaRecovered = true; hls.recoverMediaError(); return; }
        onError();
      });
      return;
    }

    if (isHls(s)) {
      // hls.js desteklenmiyorsa yerel HLS oynatıcı
      usingProxy = false;
      lastProgressAt = Date.now();
      audio.src = url;
    } else if (proxy && !s._direct) {
      // MP3/AAC: yerel aktarıcı ön arabellek biriktirir ve kopmalarda arka planda yeniden bağlanır
      usingProxy = true;
      // Ön arabellek dolarken bekçi alarm vermesin
      lastProgressAt = Date.now() + (PREBUFFER_SEC * 2 + 4) * 1000;
      if (!retries) setStatus("Arabelleğe alınıyor…");
      audio.src = proxiedUrl(s);
    } else {
      usingProxy = false;
      lastProgressAt = Date.now();
      if (!retries) setStatus("Bağlanıyor…");
      audio.src = url;
    }
    audio.play().catch(onError);
  }

  function stopPlayback(text) {
    wantPlaying = false;
    retries = 0;
    clearReconnect();
    stopStream();
    $("p-play").textContent = "▶";
    setStatus(text);
  }

  function onError(err) {
    if (err && err.name === "AbortError") return;
    if (err && err.name === "NotAllowedError") {
      stopPlayback("Çalmak için ▶ tuşuna basın");
      return;
    }
    // Aktarıcı üzerinden hiç çalamadıysa bu istasyon için doğrudan bağlantıyı dene
    if (usingProxy && !playingSince && current && !current._direct) {
      current._direct = true;
      startStream();
      return;
    }
    // Bu yayın hiç açılamadıysa radyonun yedek (sıradaki en kaliteli) yayınına geç
    if (!playingSince && current && current.alts && current.alts.length) {
      Object.assign(current, current.alts.shift(), { _direct: false });
      setStatus("Yedek yayın deneniyor…");
      startStream();
      return;
    }
    scheduleReconnect("Bağlantı koptu");
  }

  function togglePlay() {
    if (!current) return;
    if (wantPlaying) stopPlayback("Durduruldu");
    else play();
  }

  audio.addEventListener("playing", () => {
    if (switchStartedAt && current) {
      dbg(`gecis ${Math.round(performance.now() - switchStartedAt)}ms ${usingProxy ? "aktarici" : (hls ? "hls.js" : "dogrudan")} ${current.name}`);
      switchStartedAt = 0;
    }
    playingSince = Date.now();
    $("p-play").textContent = "⏸";
    setStatus("Canlı yayında", true);
  });
  audio.addEventListener("waiting", () => { if (wantPlaying) setStatus("Arabelleğe alınıyor…"); });
  audio.addEventListener("ended", () => scheduleReconnect("Yayın sona erdi"));
  audio.addEventListener("error", () => { if (audio.getAttribute("src") || hls) onError(); });
  // Not: sistemin oynatmayı durdurması (uyku vb.) da bekçi tarafından yakalanır: currentTime ilerlemez.

  $("p-play").onclick = togglePlay;
  $("p-fav").onclick = () => current && toggleFav(current);
  const vol = $("p-vol");
  vol.value = loadJSON("vol", 0.8);
  audio.volume = Number(vol.value);
  let volTimer;
  vol.oninput = () => {
    audio.volume = Number(vol.value);
    clearTimeout(volTimer);
    volTimer = setTimeout(() => saveJSON("vol", Number(vol.value)), 300);
  };

  let searchTimer;
  $("search").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { query = e.target.value.trim(); render(); }, 120);
  });

  document.addEventListener("keydown", (e) => {
    if (e.code === "Space" && document.activeElement.tagName !== "INPUT") { e.preventDefault(); togglePlay(); }
  });
  if ("mediaSession" in navigator) {
    try {
      navigator.mediaSession.setActionHandler("play", togglePlay);
      navigator.mediaSession.setActionHandler("pause", togglePlay);
    } catch {}
  }

  init();
})();
