const https = require("https");

const boatAccounts = [
  "ahamkumar", "nikhil89", "guest", "ritukumari", "surajkumar1",
  "kumarsurya", "kirtikumar", "newk07", "kimmi90", "jimmikumar",
  "bittukumar", "koka09", "komal78", "sugam34", "kumari78",
  "ranik077", "tridha"
].map(u => ({ user: u, pass: "Asdf123", base: "https://boat444.com" }));

const shanAccounts = [
  "akashi", "anshk", "kumark", "varsha", "sapank", "rajuk321",
  "kirti01", "umar07", "taniya07", "pujal", "tinakumari", "pritikumari",
  "soni07", "kumari123", "pankajk09", "prince897", "gedeg", "khushi077"
].map(u => ({ user: u, pass: "Abcd123", base: "https://shan444.com" }));

const niceAccounts = [
  "mohitk99", "sameerk77", "wasimhz", "priyamk99", "nityasingh",
  "taniyamirza", "sanjayk990", "maheshrana77", "rahulkumar0", "rajababu99",
  "riyanparag", "nityaig", "yasnaya09", "taniyax7", "mrsujan",
  "ronysingh11", "harishbabu", "wasimansari99", "umeshk55"
].map(u => ({ user: u, pass: "Abcd123", base: "https://nice444.com" }));

function testLogin(acc) {
  return new Promise(resolve => {
    const url = new URL(`${acc.base}/app/users/userLogin`);
    const body = JSON.stringify({ userName: acc.user, password: acc.pass });
    const req = https.request(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        "Origin": acc.base,
        "Referer": `${acc.base}/`,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*"
      },
      timeout: 8000
    }, res => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try {
          const json = JSON.parse(data);
          if (json?.data?.accessToken) {
            resolve({ user: acc.user, site: acc.base.replace("https://", ""), ok: true });
          } else {
            resolve({ user: acc.user, site: acc.base.replace("https://", ""), ok: false, error: json?.meta?.message || json?.message || "Login failed" });
          }
        } catch (e) {
          resolve({ user: acc.user, site: acc.base.replace("https://", ""), ok: false, error: "Non-JSON response" });
        }
      });
    });

    req.on("error", err => resolve({ user: acc.user, site: acc.base.replace("https://", ""), ok: false, error: err.message }));
    req.on("timeout", () => { req.destroy(); resolve({ user: acc.user, site: acc.base.replace("https://", ""), ok: false, error: "Timeout" }); });
    req.write(body);
    req.end();
  });
}

async function run() {
  const allGroups = [
    { name: "Boat444", list: boatAccounts },
    { name: "Shan444", list: shanAccounts },
    { name: "Nice444", list: niceAccounts }
  ];

  console.log("=================================================");
  console.log("🔐 TESTING 54 ACCOUNTS LOGIN ACROSS 3 PLATFORMS");
  console.log("=================================================");

  const report = {};

  for (const group of allGroups) {
    console.log(`\n⏳ Testing ${group.name} (${group.list.length} accounts)...`);
    report[group.name] = { success: [], failed: [] };

    for (const acc of group.list) {
      const res = await testLogin(acc);
      if (res.ok) {
        process.stdout.write(`✅ ${acc.user} `);
        report[group.name].success.push(acc.user);
      } else {
        process.stdout.write(`❌ ${acc.user} (${res.error}) `);
        report[group.name].failed.push({ user: acc.user, error: res.error });
      }
      // Brief 150ms throttle between hits
      await new Promise(r => setTimeout(r, 150));
    }
    console.log("");
  }

  console.log("\n=================================================");
  console.log("📊 FINAL SUMMARY REPORT");
  console.log("=================================================");
  for (const group of allGroups) {
    const s = report[group.name].success.length;
    const f = report[group.name].failed.length;
    console.log(`${group.name}: ${s}/${group.list.length} Success | ${f} Failed`);
    if (f > 0) {
      console.log(`  Failed list:`, report[group.name].failed);
    }
  }
  console.log("=================================================");
}

run();
