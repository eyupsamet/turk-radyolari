//! Yerel arabellekli yayın aktarıcı (stream proxy).
//!
//! Oynatıcı radyo sunucusuna doğrudan değil, 127.0.0.1 üzerindeki bu aktarıcıya bağlanır:
//!  • Sunucunun ilk "burst" verisi (çoğu sunucu 7–30 sn'lik sesi anında gönderir) ve kısa bir ön
//!    arabellek biriktirilir; oynatıcı birkaç saniye geriden çalar, kısa takılmalarda ses kesilmez.
//!  • Sunucu bağlantısı koparsa ya da akış durursa arka planda yeniden bağlanılır.
//!  • Hızlı geçiş: bağlantılar bir "ılık havuzda" tutulur. Oynatıcının küçük deneme isteği ile asıl
//!    isteği aynı sunucu bağlantısını paylaşır; fareyle üzerine gelinen radyo önceden bağlanır.
//!  • Yalnızca 127.0.0.1'i dinler ve her istekte rastgele bir anahtar (token) ister.

use std::{
    collections::{hash_map::RandomState, HashMap},
    hash::{BuildHasher, Hasher},
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use bytes::Bytes;
use futures_util::StreamExt;
use reqwest::{header::CONTENT_TYPE, Client, Url};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot, Mutex as AsyncMutex},
    time::{sleep, timeout, timeout_at, Instant},
};

#[derive(Clone, serde::Serialize)]
pub struct ProxyInfo {
    pub port: u16,
    pub token: String,
}

/// Sunucudan bu kadar süre veri gelmezse bağlantı takılmış sayılır ve yenilenir
const UPSTREAM_STALL: Duration = Duration::from_secs(10);
/// Arka arkaya en fazla bu kadar yeniden bağlanma denemesi
const MAX_RECONNECTS: u32 = 10;
/// İlk veri geldikten sonra ön arabellek için en fazla bu kadar beklenir (hızlı geçiş)
const FAST_START: Duration = Duration::from_millis(1000);
/// Ilık havuzdaki bağlantıların ömrü ve sayısı
const WARM_TTL: Duration = Duration::from_secs(20);
const WARM_MAX: usize = 3;

static CLIENT: LazyLock<Client> = LazyLock::new(|| {
    Client::builder()
        .user_agent("TurkRadyolari/1.0")
        .connect_timeout(Duration::from_secs(10))
        .build()
        .expect("HTTP istemcisi oluşturulamadı")
});

fn debug() -> bool {
    std::env::var("RADIO_DEBUG").is_ok()
}

fn random_token() -> String {
    let mut h = RandomState::new().build_hasher();
    h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos());
    h.write_u32(std::process::id());
    let a = h.finish();
    let mut h2 = RandomState::new().build_hasher();
    h2.write_u64(a);
    format!("{:016x}{:016x}", a, h2.finish())
}

// ---------------------------------------------------------------------------
// Sunucu bağlantısı (upstream) ve ılık havuz
// ---------------------------------------------------------------------------

/// Açık bir sunucu akışı: içerik türü, henüz oynatıcıya verilmemiş veri ve gelen veri kanalı
struct Upstream {
    ct: String,
    pending: Vec<u8>,
    rx: mpsc::Receiver<Bytes>,
}

impl Upstream {
    /// `pending` en az `n` bayt olana kadar (ya da süre dolana kadar) veri çek
    async fn fill(&mut self, n: usize, wait: Duration) {
        let deadline = Instant::now() + wait;
        while self.pending.len() < n {
            match timeout_at(deadline, self.rx.recv()).await {
                Ok(Some(chunk)) => self.pending.extend_from_slice(&chunk),
                _ => break,
            }
        }
    }
}

type Slot = Arc<AsyncMutex<Option<Upstream>>>;
static WARM: LazyLock<Mutex<HashMap<String, (Instant, Slot)>>> = LazyLock::new(Default::default);

/// Sunucuya bağlanır; ilk yanıt gelince `Upstream` döner, akışı arka planda kanala aktarmaya devam eder.
async fn connect(url: String) -> Option<Upstream> {
    let (tx, rx) = mpsc::channel::<Bytes>(4096);
    let (first_tx, first_rx) = oneshot::channel();
    tauri::async_runtime::spawn(pump(url, tx, first_tx));
    let ct = first_rx.await.ok()?.ok()?;
    Some(Upstream { ct, pending: Vec::new(), rx })
}

/// Sunucudan veriyi kanala aktarır; kopma / takılmada yeniden bağlanır.
async fn pump(url: String, tx: mpsc::Sender<Bytes>, first: oneshot::Sender<Result<String, String>>) {
    let mut first = Some(first);
    let mut attempts = 0u32;
    loop {
        let res = CLIENT
            .get(&url)
            .header("Icy-MetaData", "0")
            .send()
            .await
            .and_then(|r| r.error_for_status());
        match res {
            Ok(resp) => {
                let ct = resp.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
                if let Some(f) = first.take() {
                    let _ = f.send(Ok(normalize_ct(&ct)));
                }
                let mut stream = resp.bytes_stream();
                let mut got_data = false;
                loop {
                    match timeout(UPSTREAM_STALL, stream.next()).await {
                        Ok(Some(Ok(chunk))) => {
                            got_data = true;
                            if tx.send(chunk).await.is_err() {
                                return; // kimse dinlemiyor
                            }
                        }
                        _ => break, // hata, akış bitti ya da takıldı → yeniden bağlan
                    }
                }
                if got_data {
                    attempts = 0;
                }
            }
            Err(e) => {
                if let Some(f) = first.take() {
                    let _ = f.send(Err(e.to_string()));
                    return;
                }
            }
        }
        if tx.is_closed() || attempts >= MAX_RECONNECTS {
            return;
        }
        attempts += 1;
        sleep(Duration::from_millis((250u64 << attempts.min(5)).min(5000))).await;
    }
}

/// Havuzdan bu adresin yuvasını getir; yoksa (ya da eskiyse) yeni bağlantı başlat.
fn warm_slot(url: &str) -> Slot {
    let mut map = WARM.lock().unwrap();
    let now = Instant::now();
    map.retain(|_, (t, _)| now.duration_since(*t) < WARM_TTL);
    if let Some((_, slot)) = map.get(url) {
        return slot.clone();
    }
    while map.len() >= WARM_MAX {
        let oldest = map.iter().min_by_key(|(_, (t, _))| *t).map(|(k, _)| k.clone());
        match oldest {
            Some(k) => map.remove(&k),
            None => break,
        };
    }
    let slot: Slot = Arc::new(AsyncMutex::new(None));
    // Bağlanırken yuvayı kilitli tut: aynı anda gelen istekler bağlantının bitmesini bekler
    let guard = slot.clone().try_lock_owned().expect("yeni yuva kilitli olamaz");
    map.insert(url.to_string(), (now, slot.clone()));
    let url = url.to_string();
    tauri::async_runtime::spawn(async move {
        let mut guard = guard;
        *guard = connect(url).await;
    });
    slot
}

/// Havuzdaki bağlantıyı al (havuzdan çıkarır); yoksa yeni bağlan.
async fn take_upstream(url: &str) -> Option<Upstream> {
    let slot = WARM.lock().unwrap().remove(url).map(|(_, s)| s);
    if let Some(slot) = slot {
        if let Some(up) = slot.lock().await.take() {
            return Some(up);
        }
    }
    connect(url.to_string()).await
}

/// Fareyle üzerine gelinen radyo için bağlantıyı önceden aç
pub fn prewarm(url: String) {
    if let Ok(u) = Url::parse(&url) {
        if u.scheme() == "http" || u.scheme() == "https" {
            let _ = warm_slot(&url);
        }
    }
}

// ---------------------------------------------------------------------------
// Yerel HTTP sunucusu
// ---------------------------------------------------------------------------

pub async fn start() -> std::io::Result<ProxyInfo> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let token = random_token();
    if debug() {
        eprintln!("PROXY http://127.0.0.1:{port}/stream?t={token}");
    }
    let tok = token.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            if let Ok((sock, _)) = listener.accept().await {
                let tok = tok.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = handle(sock, tok).await;
                });
            }
        }
    });
    Ok(ProxyInfo { port, token })
}

struct Request {
    url: String,
    kbps: u64,
    pre: u64,
    /// Oynatıcının küçük "deneme" isteği (ör. `Range: bytes=0-1`): yalnızca bu kadar bayt istenir
    probe_len: Option<usize>,
}

/// `Range: bytes=0-N` başlığındaki küçük, sınırlı aralığı bul
fn probe_range(head: &str) -> Option<usize> {
    let line = head.lines().find(|l| l.to_ascii_lowercase().starts_with("range:"))?;
    let spec = line.split_once('=')?.1.trim();
    let (start, end) = spec.split_once('-')?;
    let (start, end): (usize, usize) = (start.trim().parse().ok()?, end.trim().parse().ok()?);
    (start == 0 && end < 64 * 1024).then_some(end + 1)
}

async fn read_request(sock: &mut TcpStream, token: &str) -> Option<Request> {
    let mut buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 1024];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = timeout(Duration::from_secs(5), sock.read(&mut tmp)).await.ok()?.ok()?;
        if n == 0 || buf.len() > 16 * 1024 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let head = String::from_utf8_lossy(&buf);
    let line = head.lines().next()?;
    let mut parts = line.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    let path = parts.next()?;
    let parsed = Url::parse(&format!("http://localhost{path}")).ok()?;
    if parsed.path() != "/stream" {
        return None;
    }
    let (mut url, mut kbps, mut pre, mut ok) = (None, 128u64, 6u64, false);
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "url" => url = Some(v.into_owned()),
            "kbps" => kbps = v.parse().unwrap_or(128),
            "pre" => pre = v.parse().unwrap_or(6),
            "t" => ok = v == token,
            _ => {}
        }
    }
    let url = url?;
    let scheme = Url::parse(&url).ok()?.scheme().to_string();
    if !ok || !(scheme == "http" || scheme == "https") {
        return None;
    }
    Some(Request { url, kbps: kbps.clamp(16, 512), pre: pre.min(30), probe_len: probe_range(&head) })
}

/// Oynatıcının tanıdığı içerik türüne çevir
fn normalize_ct(ct: &str) -> String {
    let ct = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    match ct.as_str() {
        "audio/aacp" | "audio/x-aac" | "audio/aac" => "audio/aac".into(),
        "audio/mp3" | "audio/x-mp3" | "audio/mpeg3" | "audio/mpeg" | "" | "application/octet-stream" => "audio/mpeg".into(),
        other => other.into(),
    }
}

const BAD_GATEWAY: &[u8] = b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

async fn handle(mut sock: TcpStream, token: String) -> std::io::Result<()> {
    let Some(req) = read_request(&mut sock, &token).await else {
        sock.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
        return Ok(());
    };
    let started = Instant::now();

    if let Some(len) = req.probe_len {
        return answer_probe(sock, &req.url, len).await;
    }

    let Some(mut up) = take_upstream(&req.url).await else {
        sock.write_all(BAD_GATEWAY).await?;
        return Ok(());
    };
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nCache-Control: no-cache, no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
        up.ct
    );
    sock.write_all(header.as_bytes()).await?;

    // Ön arabellek: hedef `pre` saniye; ama ilk veriden sonra en fazla FAST_START beklenir.
    // Sunucuların çoğu bağlanınca birikmiş sesi anında gönderdiği için hedef genelde hemen dolar.
    let target = (req.kbps * 1000 / 8 * req.pre) as usize;
    if up.pending.is_empty() {
        up.fill(1, Duration::from_secs(10)).await;
    }
    up.fill(target, FAST_START).await;
    if debug() {
        eprintln!(
            "PROXY başla {}ms, arabellek {:.1}sn: {}",
            started.elapsed().as_millis(),
            up.pending.len() as f64 * 8.0 / 1000.0 / req.kbps as f64,
            req.url
        );
    }
    let first = std::mem::take(&mut up.pending);
    sock.write_all(&first).await?;
    drop(first);

    while let Some(chunk) = up.rx.recv().await {
        sock.write_all(&chunk).await?;
    }
    let _ = sock.shutdown().await;
    Ok(())
}

/// Deneme isteğine yalnızca istenen baytları ver ve bağlantıyı kapat. Sunucu bağlantısı
/// havuzda açık kalır; hemen ardından gelen asıl istek aynı bağlantıyı kullanır.
async fn answer_probe(mut sock: TcpStream, url: &str, len: usize) -> std::io::Result<()> {
    let slot = warm_slot(url);
    let mut guard = slot.lock().await;
    let Some(up) = guard.as_mut() else {
        drop(guard);
        WARM.lock().unwrap().remove(url);
        sock.write_all(BAD_GATEWAY).await?;
        return Ok(());
    };
    up.fill(len, UPSTREAM_STALL).await;
    let body = up.pending[..len.min(up.pending.len())].to_vec();
    let ct = up.ct.clone();
    drop(guard);
    let header = format!(
        "HTTP/1.1 206 Partial Content\r\nContent-Type: {ct}\r\nContent-Range: bytes 0-{}/*\r\nContent-Length: {}\r\nCache-Control: no-cache, no-store\r\nConnection: close\r\n\r\n",
        body.len().saturating_sub(1),
        body.len()
    );
    sock.write_all(header.as_bytes()).await?;
    sock.write_all(&body).await?;
    let _ = sock.shutdown().await;
    Ok(())
}
