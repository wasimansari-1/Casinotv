const https = require("https");
const http = require("http");
const tls = require("tls");

const PROXY_HOST = "p.webshare.io";
const PROXY_PORT = 80;
const PROXY_USER = "bbmraujs-in-10001";
const PROXY_PASS = "jy31yuap3ic3";
const PROXY_AUTH = "Basic " + Buffer.from(`${PROXY_USER}:${PROXY_PASS}`).toString("base64");

function fetchViaIndianProxy(targetUrl, options = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const connectReq = http.request({
      host: PROXY_HOST,
      port: PROXY_PORT,
      method: "CONNECT",
      path: `${u.hostname}:443`,
      headers: {
        Host: `${u.hostname}:443`,
        "Proxy-Authorization": PROXY_AUTH
      },
      timeout: 10000
    });

    connectReq.on("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return reject(new Error(`Proxy CONNECT error ${res.statusCode}`));
      }

      const tlsSocket = tls.connect({
        socket: socket,
        servername: u.hostname,
        rejectUnauthorized: false
      }, () => {
        const headers = {
          Host: u.hostname,
          ...(options.headers || {})
        };
        let body = options.body;
        if (body && typeof body === "object") {
          body = JSON.stringify(body);
          headers["Content-Type"] = "application/json";
        }
        if (body) {
          headers["Content-Length"] = Buffer.byteLength(body);
        }

        const req = https.request({
          host: u.hostname,
          port: 443,
          path: u.pathname + u.search,
          method: options.method || "GET",
          headers: headers,
          createConnection: () => tlsSocket,
          timeout: 12000
        }, (resp) => {
          let data = "";
          resp.on("data", c => data += c);
          resp.on("end", () => {
            resolve({ status: resp.statusCode, headers: resp.headers, body: data });
          });
        });

        req.on("error", reject);
        if (body) req.write(body);
        req.end();
      });

      tlsSocket.on("error", reject);
    });

    connectReq.on("error", reject);
    connectReq.end();
  });
}

async function run() {
  console.log("=================================================");
  console.log("🔬 TESTING TRUE INDIAN STICKY PROXY (Airtel/Jio) WITH PLATIN");
  console.log("Proxy User:", PROXY_USER);
  console.log("=================================================");

  // Step 1: Login
  console.log("1. Authenticating akashi on Shan444...");
  const loginRes = await fetchViaIndianProxy("https://shan444.com/app/users/userLogin", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://shan444.com",
      Referer: "https://shan444.com/",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    },
    body: { userName: "akashi", password: "Abcd123" }
  });

  const loginJson = JSON.parse(loginRes.body);
  const token = loginJson?.data?.accessToken;
  console.log("Login Status:", loginRes.status, "| Token:", token ? token.slice(0, 30) + "..." : "NONE");
  if (!token) return;

  // Step 2: WatchLink
  console.log("\n2. Requesting WatchLink for Table 99.0010 (20-20 Teen Patti)...");
  const watchRes = await fetchViaIndianProxy("https://casino.shan444.com/casinoapp/exchange/users/streaming/casinoGameWatchLink", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      Origin: "https://shan444.com",
      Referer: "https://shan444.com/",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    },
    body: { streamId: "99.0010", timestamp: Date.now() }
  });

  const watchJson = JSON.parse(watchRes.body);
  const watchUrl = watchJson?.data?.url;
  console.log("WatchLink Status:", watchRes.status, "| URL:", watchUrl);
  if (!watchUrl) return;

  // Step 3: Platin Page
  console.log("\n3. Fetching Platin Player HTML with EXACT same Indian Sticky Session...");
  const platinRes = await fetchViaIndianProxy(watchUrl, {
    method: "GET",
    headers: {
      Origin: "https://shan444.com",
      Referer: "https://shan444.com/",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Sec-Fetch-Dest": "iframe",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "cross-site",
    }
  });

  console.log("Platin Status:", platinRes.status, "| HTML Length:", platinRes.body.length);
  const hasCfg = platinRes.body.includes("cfg");
  const hasLoader = platinRes.body.includes("loader.gif");
  console.log("Results: cfg =", hasCfg, "| loader.gif =", hasLoader);

  if (hasCfg) {
    console.log("🎉🎉🎉 BINGO! Full CFG extracted directly from Platin!");
  } else {
    console.log("Preview:", platinRes.body.slice(0, 300));
  }
}

run().catch(console.error);
