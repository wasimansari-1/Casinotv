const http = require("http");

function fetchIp(session) {
  return new Promise((resolve, reject) => {
    const proxyUser = `bbmraujs-in-${session}`;
    const proxyPass = `jy31yuap3ic3`;
    const auth = Buffer.from(`${proxyUser}:${proxyPass}`).toString("base64");

    const req = http.request({
      host: "p.webshare.io",
      port: 80,
      method: "GET",
      path: "http://ipinfo.io/json",
      headers: {
        "Proxy-Authorization": `Basic ${auth}`,
        "User-Agent": "curl/8.0"
      },
      timeout: 8000
    }, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try {
          const json = JSON.parse(data);
          resolve({ session, ip: json.ip, org: json.org, city: json.city, country: json.country });
        } catch (e) {
          resolve({ session, error: data.slice(0, 100) });
        }
      });
    });

    req.on("error", err => resolve({ session, error: err.message }));
    req.on("timeout", () => { req.destroy(); resolve({ session, error: "timeout" }); });
    req.end();
  });
}

async function run() {
  console.log("Testing Webshare 8-Hour Sticky Indian IPs for 3 tables...");
  const res1 = await fetchIp(10001);
  console.log("Table 1 (Session 10001):", res1);
  const res2 = await fetchIp(10002);
  console.log("Table 2 (Session 10002):", res2);
  const res1Repeat = await fetchIp(10001);
  console.log("Table 1 Repeat (Same 10001):", res1Repeat);
}

run();
