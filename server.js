// Bahçebaşı E-spor - sunucu
// Hiçbir paket gerektirmez. Çalıştırmak için: node server.js
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const DEFAULT_CHANNELS = ["Genel", "Oyun", "Müzik", "AFK"];
const channels = [...DEFAULT_CHANNELS]; // kullanıcıların açtığı kanallar da buraya eklenir
const history = new Map(); // kanal -> son mesajlar
const HISTORY_LIMIT = 50;
const PASSWORD = process.env.SIFRE || ""; // Render'da SIFRE ortam değişkeni ile sunucuya şifre koyabilirsin
const IMAGE_RE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const MAX_IMAGE = 450000;

const clients = new Map(); // id -> { id, name, channel, muted, deaf, sharing, res }
let nextId = 1;

function send(client, type, data) {
  client.res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);
}

function broadcast(type, data) {
  for (const c of clients.values()) send(c, type, data);
}

function stateSnapshot() {
  return {
    channels,
    users: [...clients.values()].map(({ id, name, channel, muted, deaf, sharing }) => ({
      id, name, channel, muted, deaf, sharing,
    })),
  };
}

function broadcastState() {
  broadcast("state", stateSnapshot());
}

function leaveChannel(client) {
  if (!client.channel) return;
  const old = client.channel;
  client.channel = null;
  client.sharing = false;
  let left = 0;
  for (const c of clients.values()) {
    if (c.channel === old) { send(c, "peer-leave", { id: client.id }); left++; }
  }
  // Kullanıcının açtığı kanal boşalınca silinir
  if (left === 0 && !DEFAULT_CHANNELS.includes(old)) {
    channels.splice(channels.indexOf(old), 1);
    history.delete(old);
  }
}

function handleMessage(client, msg) {
  switch (msg.type) {
    case "join": {
      if (!channels.includes(msg.channel)) msg.channel = "Genel"; // kanal silinmişse Genel'e
      if (msg.channel === client.channel) return;
      leaveChannel(client);
      const members = [...clients.values()]
        .filter((c) => c.channel === msg.channel)
        .map((c) => c.id);
      client.channel = msg.channel;
      // Yeni gelen kişi, kanaldaki herkese bağlantı teklifi gönderir
      send(client, "joined", { channel: msg.channel, members, history: history.get(msg.channel) || [] });
      broadcastState();
      break;
    }
    case "create": {
      const name = String(msg.name || "").replace(/\s+/g, " ").trim().slice(0, 24);
      if (!name || channels.length >= 20) return;
      if (!channels.some((c) => c.toLowerCase() === name.toLowerCase())) channels.push(name);
      handleMessage(client, { type: "join", channel: channels.find((c) => c.toLowerCase() === name.toLowerCase()) });
      break;
    }
    case "dm": {
      const target = clients.get(String(msg.to));
      const text = String(msg.text || "").slice(0, 1000).trim();
      if (!target || !text) return;
      const m = { from: client.name, fromId: client.id, to: target.id, toName: target.name, text, time: Date.now() };
      send(target, "dm", m);
      if (target !== client) send(client, "dm", m);
      break;
    }
    case "poke": {
      const target = clients.get(String(msg.to));
      if (!target || Date.now() - (client.lastPoke || 0) < 3000) return;
      client.lastPoke = Date.now();
      send(target, "poke", { from: client.name });
      break;
    }
    case "typing":
      for (const c of clients.values()) {
        if (c.channel === client.channel && c !== client) send(c, "typing", { id: client.id, name: client.name });
      }
      break;
    case "leave":
      leaveChannel(client);
      broadcastState();
      break;
    case "signal": {
      const target = clients.get(msg.to);
      if (target) send(target, "signal", { from: client.id, data: msg.data });
      break;
    }
    case "chat": {
      const text = String(msg.text || "").slice(0, 1000).trim();
      const image = typeof msg.image === "string" && msg.image.length < MAX_IMAGE && IMAGE_RE.test(msg.image) ? msg.image : null;
      if ((!text && !image) || !client.channel) return;
      const m = { from: client.name, fromId: client.id, text, time: Date.now() };
      if (image) m.image = image;
      const h = history.get(client.channel) || [];
      h.push(m);
      if (h.length > HISTORY_LIMIT) h.shift();
      history.set(client.channel, h);
      for (const c of clients.values()) {
        if (c.channel === client.channel) send(c, "chat", m);
      }
      break;
    }
    case "status":
      client.muted = !!msg.muted;
      client.deaf = !!msg.deaf;
      client.sharing = !!msg.sharing;
      broadcastState();
      break;
  }
}

// cert.pem ve key.pem varsa HTTPS kullan (arkadaşların mikrofonu için gerekli)
const https = require("https");
const certFile = path.join(__dirname, "cert.pem");
const keyFile = path.join(__dirname, "key.pem");
const useHttps = fs.existsSync(certFile) && fs.existsSync(keyFile);
const proto = useHttps ? "https" : "http";

// TURN: Render'da TURN_URL ortam değişkenine Metered'ın verdiği adres yazılır
const STUN = [{ urls: "stun:stun.l.google.com:19302" }];
let iceCache = null, iceTime = 0;
async function getIceServers() {
  const turnUrl = process.env.TURN_URL;
  if (!turnUrl) return STUN;
  if (iceCache && Date.now() - iceTime < 30 * 60 * 1000) return iceCache;
  try {
    const r = await fetch(turnUrl, { signal: AbortSignal.timeout(5000) });
    const list = await r.json();
    if (!Array.isArray(list)) throw new Error("beklenmeyen yanıt");
    iceCache = [...STUN, ...list];
    iceTime = Date.now();
    return iceCache;
  } catch (e) {
    console.log("TURN bilgisi alınamadı:", e.message);
    return STUN;
  }
}

const handler = (req, res) => {
  const url = new URL(req.url, "http://x");

  // Gerçek zamanlı olay akışı (Server-Sent Events)
  if (url.pathname === "/events") {
    const name = (url.searchParams.get("name") || "Misafir").slice(0, 24).trim() || "Misafir";
    const pwOk = !PASSWORD || url.searchParams.get("pw") === PASSWORD;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (!pwOk) {
      res.end(`data: ${JSON.stringify({ type: "auth-fail" })}\n\n`);
      return;
    }
    const client = { id: String(nextId++), token: crypto.randomUUID(), name, channel: null, muted: false, deaf: false, sharing: false, res };
    clients.set(client.id, client);
    send(client, "welcome", { id: client.id, token: client.token });
    broadcastState();
    console.log(`+ ${name} bağlandı (${clients.size} kişi çevrimiçi)`);

    const ping = setInterval(() => res.write(": ping\n\n"), 20000);
    req.on("close", () => {
      clearInterval(ping);
      leaveChannel(client);
      clients.delete(client.id);
      broadcastState();
      console.log(`- ${name} ayrıldı (${clients.size} kişi çevrimiçi)`);
    });
    return;
  }

  // İstemciden gelen mesajlar
  if (url.pathname === "/send" && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 600000) req.destroy();
    });
    req.on("end", () => {
      try {
        const msg = JSON.parse(body);
        const client = clients.get(String(msg.id));
        if (client && msg.token === client.token) handleMessage(client, msg);
        res.writeHead(204).end();
      } catch {
        res.writeHead(400).end();
      }
    });
    return;
  }

  if (url.pathname === "/info") {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ needsPassword: !!PASSWORD }));
    return;
  }
  if (url.pathname === "/manifest.json") {
    res.writeHead(200, { "Content-Type": "application/manifest+json" }).end(JSON.stringify({
      name: "Bahçebaşı E-spor", short_name: "Bahçebaşı E-spor", start_url: "/", display: "standalone",
      background_color: "#0d0f14", theme_color: "#0d0f14",
      icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" }],
    }));
    return;
  }
  if (url.pathname === "/icon.svg") {
    res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "max-age=86400" }).end(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7c5cff"/><stop offset="1" stop-color="#4f8bff"/></linearGradient></defs><rect width="512" height="512" rx="112" fill="url(#g)"/><path d="M146 300v-44a110 110 0 0 1 220 0v44" fill="none" stroke="#fff" stroke-width="34" stroke-linecap="round"/><rect x="120" y="282" width="68" height="110" rx="30" fill="#fff"/><rect x="324" y="282" width="68" height="110" rx="30" fill="#fff"/></svg>`);
    return;
  }

  // ICE sunucuları (TURN anahtarı sunucuda kalır, GitHub'a girmez)
  if (url.pathname === "/ice") {
    getIceServers().then((list) => {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(list));
    });
    return;
  }

  // Arayüz
  if (url.pathname === "/" || url.pathname === "/index.html") {
    const flat = path.join(__dirname, "index.html");
    const file = fs.existsSync(flat) ? flat : path.join(__dirname, "public", "index.html");
    fs.readFile(file, (err, data) => {
      if (err) return res.writeHead(500).end("index.html bulunamadı");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(data);
    });
    return;
  }

  res.writeHead(404).end("Bulunamadı");
};

const server = useHttps
  ? https.createServer({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) }, handler)
  : http.createServer(handler);

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`\nBahçebaşı E-spor sunucusu çalışıyor!\n`);
  console.log(`  Sen:                 ${proto}://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === "IPv4" && !a.internal) {
        console.log(`  Evdeki cihazlar:     ${proto}://${a.address}:${PORT}   (modemde port yönlendirmesi bu IP'ye yapılmalı)`);
      }
    }
  }
  try {
    const ip = (await (await fetch("https://api.ipify.org", { signal: AbortSignal.timeout(4000) })).text()).trim();
    console.log(`  ARKADAŞLARIN:        ${proto}://${ip}:${PORT}   (bu adresi arkadaşlarına gönder)`);
  } catch {
    console.log(`  Dış IP öğrenilemedi. Google'da "what is my ip" yazarak öğrenebilirsin.`);
  }
  console.log(`\nKapatmak için Ctrl+C\n`);
});
