import { describe, it, expect } from "vitest";
import { scrapeRicacorpListings, scrapeHkpListings, hsUnitParts, hsBlockKey, hsNameVariants, pickRotationEstates, apiRateKeys, rateLimited,
  parsePublicSearch, PUB_AREAS, pubCacheKey, archiveVariants, cleanShareOpts, shareViewingPayload, centanetThumb, normCentanet, midlandThumb, normMidHkp, normRicacorp, isPubParking,
  queryInChunks, attachPriceHistorySegments } from "../index.js";
import { readFileSync } from "node:fs";

// ── Pure helpers extracted inline (no DB/fetch deps) ──────────────────────

function hkDateStr(offsetDays = 0) {
  return new Date(Date.now() + 8 * 3600000 + offsetDays * 86400000).toISOString().slice(0, 10);
}

const N = (v) => (v == null ? null : v);

function getEstateCode(item) {
  return item.bigestcode || item.cestcode || item.cblgcode || "";
}

function getEstateName(item) {
  return item.bigEstateName || item.estateName || item.buildingName || "";
}

function parseListing(item) {
  return {
    listing_id: N(item.id),
    ref_no: N(item.refNo),
    estate_name: getEstateName(item),
    phase: item.estateName !== getEstateName(item) ? item.estateName : "",
    building_name: N(item.buildingName),
    floor: N(item.yAxis),
    unit: N(item.xAxis),
    bedrooms: N(item.bedroomCount),
    direction: N(item.direction) || null,
    size_net: item.nSize || null,
    size_gross: item.size || null,
    price: N(item.salePrice),
    price_per_ft: N(item.nUnitPrice),
    building_age: N(item.buildingAge),
    detail_url: N(item.detailUrl),
    thumbnail: N(item.thumbnail),
  };
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("hkDateStr", () => {
  it("returns a YYYY-MM-DD string", () => {
    expect(hkDateStr()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("offsets by +1 day", () => {
    const today = hkDateStr();
    const tomorrow = hkDateStr(1);
    expect(new Date(tomorrow) > new Date(today)).toBe(true);
  });

  it("offsets by -1 day", () => {
    const today = hkDateStr();
    const yesterday = hkDateStr(-1);
    expect(new Date(yesterday) < new Date(today)).toBe(true);
  });
});

describe("N() helper", () => {
  it("returns null for undefined", () => expect(N(undefined)).toBe(null));
  it("returns null for null", () => expect(N(null)).toBe(null));
  it("passes through 0", () => expect(N(0)).toBe(0));
  it("passes through empty string", () => expect(N("")).toBe(""));
  it("passes through numbers", () => expect(N(42)).toBe(42));
  it("passes through strings", () => expect(N("abc")).toBe("abc"));
});

describe("getEstateCode", () => {
  it("prefers bigestcode", () => expect(getEstateCode({ bigestcode: "A", cestcode: "B" })).toBe("A"));
  it("falls back to cestcode", () => expect(getEstateCode({ cestcode: "B", cblgcode: "C" })).toBe("B"));
  it("falls back to cblgcode", () => expect(getEstateCode({ cblgcode: "C" })).toBe("C"));
  it("returns empty string if none", () => expect(getEstateCode({})).toBe(""));
});

describe("getEstateName", () => {
  it("prefers bigEstateName", () => expect(getEstateName({ bigEstateName: "A", estateName: "B" })).toBe("A"));
  it("falls back to estateName", () => expect(getEstateName({ estateName: "B", buildingName: "C" })).toBe("B"));
  it("falls back to buildingName", () => expect(getEstateName({ buildingName: "C" })).toBe("C"));
  it("returns empty string if none", () => expect(getEstateName({})).toBe(""));
});

describe("parseListing", () => {
  const sample = {
    id: 123,
    refNo: "REF001",
    bigEstateName: "碧海藍天",
    estateName: "碧海藍天",
    buildingName: "3座",
    yAxis: "高層",
    xAxis: "A",
    bedroomCount: 2,
    direction: "北",
    nSize: 500,
    size: 550,
    salePrice: 8000000,
    nUnitPrice: 16000,
    buildingAge: 20,
    detailUrl: "https://hk.centanet.com/detail/123",
    thumbnail: "https://img.centanet.com/123.jpg",
  };

  it("maps all fields correctly", () => {
    const result = parseListing(sample);
    expect(result.listing_id).toBe(123);
    expect(result.ref_no).toBe("REF001");
    expect(result.estate_name).toBe("碧海藍天");
    expect(result.building_name).toBe("3座");
    expect(result.floor).toBe("高層");
    expect(result.unit).toBe("A");
    expect(result.bedrooms).toBe(2);
    expect(result.direction).toBe("北");
    expect(result.size_net).toBe(500);
    expect(result.price).toBe(8000000);
    expect(result.price_per_ft).toBe(16000);
  });

  it("converts undefined values to null via N()", () => {
    const result = parseListing({ bigEstateName: "test" });
    expect(result.listing_id).toBe(null);
    expect(result.ref_no).toBe(null);
    expect(result.price).toBe(null);
  });

  it("sets direction to null when missing", () => {
    const result = parseListing({ bigEstateName: "test", direction: undefined });
    expect(result.direction).toBe(null);
  });

  it("sets phase when estateName differs from bigEstateName", () => {
    const result = parseListing({ bigEstateName: "淘大花園", estateName: "I期" });
    expect(result.phase).toBe("I期");
  });

  it("sets phase to empty when estateName matches bigEstateName", () => {
    const result = parseListing({ bigEstateName: "碧海藍天", estateName: "碧海藍天" });
    expect(result.phase).toBe("");
  });
});

// ── ricacorp pagination ────────────────────────────────────────────────────
// These tests import the REAL scrapeRicacorpListings from index.js (not a copy),
// so they cannot drift from deployed behaviour.

// Builds a minimal SSR-HTML fixture matching what the scraper parses.
function fakeRicacorpHtml(refs, slug) {
  const detailBlocks = refs
    .map(ref => `<a href="/zh-hk/property/detail/four-hma-est-1-block-${ref}-3-hk">x</a>`)
    .join("");
  const urlindex = slug
    ? `xURLINDEX&q;:{&q;locationId&q;:&q;abc&q;,&q;alias&q;:&q;${slug}&q;},&q;POSTS&q;:1`
    : "";
  return urlindex + detailBlocks;
}

describe("scrapeRicacorpListings — URL encoding (deterministic, mocked fetch)", () => {
  // Regression guard for the CF-Workers HTTP 400 bug: pagination URLs must be
  // percent-encoded. Node's fetch auto-encodes, so this asserts on the URL the
  // scraper *constructs*, catching a dropped encodeURIComponent without network.
  it("percent-encodes CJK slug in page 2+ URLs (no raw non-ASCII)", async () => {
    const requestedUrls = [];
    const slug = "淘大花園-bigest-九龍灣-hma-hk";
    const pages = [
      fakeRicacorpHtml(["cf10000001", "cf10000002"], slug), // page 1 (has slug)
      fakeRicacorpHtml(["cf20000001"], null),               // page 2
      fakeRicacorpHtml([], null),                            // page 3 → stops
    ];

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (u) => {
      const body = pages[requestedUrls.length] ?? "";
      requestedUrls.push(typeof u === "string" ? u : u.url);
      return { ok: true, text: async () => body };
    };
    try {
      const startUrl = "https://www.ricacorp.com/zh-hk/property/list/buy/" + encodeURIComponent("淘大花園");
      const listings = await scrapeRicacorpListings(startUrl);
      expect(listings.length).toBe(3); // 2 from page 1 + 1 from page 2
    } finally {
      globalThis.fetch = origFetch;
    }

    const paginationUrls = requestedUrls.slice(1); // page 2 onwards
    expect(paginationUrls.length).toBeGreaterThan(0);
    for (const u of paginationUrls) {
      expect(u).toContain(";page=");
      expect(/[^\x00-\x7F]/.test(u)).toBe(false); // CF Workers rejects raw CJK with HTTP 400
    }
  });

  it("stops when a page yields no new listings", async () => {
    const requestedUrls = [];
    const pages = [
      fakeRicacorpHtml(["cf30000001"], "est-hma-hk"),
      fakeRicacorpHtml([], null), // immediately empty → stop after page 2 fetch
    ];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (u) => {
      const body = pages[requestedUrls.length] ?? "";
      requestedUrls.push(typeof u === "string" ? u : u.url);
      return { ok: true, text: async () => body };
    };
    try {
      const listings = await scrapeRicacorpListings("https://www.ricacorp.com/zh-hk/property/list/buy/est");
      expect(listings.length).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
    expect(requestedUrls.length).toBe(2); // page 1 + one empty page, then stop
  });
});

describe("scrapeRicacorpListings — live integration", () => {
  // 淘大花園 has ~65 listings across 7 pages. Requiring ≥ 40 proves genuine
  // multi-page pagination (the page-1-only bug caps at 10) while tolerating
  // a single flaky page fetch.
  it("fetches multiple pages for 淘大花園 via short estate name (≥ 40)", async () => {
    const url = "https://www.ricacorp.com/zh-hk/property/list/buy/" + encodeURIComponent("淘大花園");
    const listings = await scrapeRicacorpListings(url);
    expect(listings.length).toBeGreaterThanOrEqual(40);
  }, 120000);
});

// ── 香港置業 (hkp) — imports the REAL scrapeHkpListings from index.js ──────────

// Routes the mocked fetch by URL: page (token) → autocomplete → properties.
function makeHkpFetch({ token = "jwt.tok.en", estId = "E00055", pages = [] } = {}) {
  const calls = [];
  const fetch = async (u) => {
    const url = typeof u === "string" ? u : u.url;
    calls.push(url);
    if (url.includes("/list/buy/")) {
      return { ok: true, text: async () => `<script>{"props":{"pageProps":{"userToken":"${token}"}}}</script>` };
    }
    if (url.includes("/autocomplete/estates")) {
      return { ok: true, json: async () => [{ type: "estate", result: [{ search: { id: estId, type: "estate" } }] }] };
    }
    if (url.includes("/search/v1/properties")) {
      const m = url.match(/page=(\d+)/);
      const page = m ? parseInt(m[1]) : 1;
      const result = pages[page - 1] || [];
      return { ok: true, json: async () => ({ count: pages.flat().length, result }) };
    }
    return { ok: false, json: async () => ({}), text: async () => "" };
  };
  return { fetch, calls };
}

const hkpProp = (serial, over) => ({
  serial_no: serial,
  building: { name: "D座" },
  floor_level: { id: "M", name: "中層" },
  flat: "3",
  bedroom: 2,
  net_area: 375,
  price_hkd: 4300000,
  price_over_net_area: 11467,
  url_desc: "https://www.hkp.com.hk/zh-hk/property/x-" + serial,
  ...over,
});

describe("scrapeHkpListings — deterministic (mocked fetch)", () => {
  it("mints token, resolves est_id, and maps property fields", async () => {
    const { fetch, calls } = makeHkpFetch({ pages: [[hkpProp("H001"), hkpProp("H002")]] });
    const orig = globalThis.fetch;
    globalThis.fetch = fetch;
    let listings;
    try { listings = await scrapeHkpListings("淘大花園"); }
    finally { globalThis.fetch = orig; }

    expect(listings.length).toBe(2);
    const l = listings[0];
    expect(l).toMatchObject({
      ref_no: "H001", building_name: "D座", floor: "中層",
      unit: "3室", bedrooms: 2, size_net: 375, price: 4300000,
      price_per_ft: 11467, source: "hkp",
    });
    // token flows into the Authorization-bearing API calls
    expect(calls.some(u => u.includes("/autocomplete/estates"))).toBe(true);
    expect(calls.some(u => u.includes("est_ids=E00055"))).toBe(true);
  });

  it("paginates until a page returns fewer than the limit", async () => {
    const full = Array.from({ length: 50 }, (_, i) => hkpProp("A" + i));
    const { fetch, calls } = makeHkpFetch({ pages: [full, [hkpProp("B1")]] });
    const orig = globalThis.fetch;
    globalThis.fetch = fetch;
    let listings;
    try { listings = await scrapeHkpListings("淘大花園"); }
    finally { globalThis.fetch = orig; }
    expect(listings.length).toBe(51);
    expect(calls.filter(u => u.includes("/search/v1/properties")).length).toBe(2);
  });

  it("returns [] when the estate does not resolve", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async (u) => {
      const url = typeof u === "string" ? u : u.url;
      if (url.includes("/list/buy/")) return { ok: true, text: async () => `{"userToken":"t"}` };
      if (url.includes("/autocomplete/estates")) return { ok: true, json: async () => [] };
      return { ok: false, json: async () => ({}), text: async () => "" };
    };
    try {
      const listings = await scrapeHkpListings("唔存在嘅屋苑");
      expect(listings).toEqual([]);
    } finally { globalThis.fetch = orig; }
  });
});

// NOTE: no live hkp integration test — hkp.com.hk geo-blocks non-HK IPs (HTTP 403
// from CloudFront), so a real fetch only succeeds from the Cloudflare Worker, not
// from a dev/CI machine. The deterministic mocked tests above cover the logic;
// production behaviour is verified via the /api/debug-hkp Worker endpoint.

describe("sha256", () => {
  it("hashes '123456' consistently", async () => {
    const hash = await sha256("123456");
    expect(hash).toBe("8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92");
  });

  it("returns a 64-char hex string", async () => {
    const hash = await sha256("test");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("different inputs produce different hashes", async () => {
    const h1 = await sha256("abc");
    const h2 = await sha256("def");
    expect(h1).not.toBe(h2);
  });
});

// 每日自動估值拆單位嘅方法一定要同前端（手動查估值）一樣，否則自動查到嘅
// 估值同成交表對唔上。規則同實測原因睇 index.js hsBlockKey 註解。
describe("hsBlockKey", () => {
  it("恒生實測過嘅格式", () => {
    expect(hsBlockKey("A座")).toBe("A");      // 傳「A座」恒生 404
    expect(hsBlockKey("05座")).toBe("5");     // 傳「05」恒生 404
    expect(hsBlockKey("23A座")).toBe("23A");  // 舊規則變 23 = 攞錯單位估值
    expect(hsBlockKey("16座")).toBe("16");
  });
  it("其他格式", () => {
    expect(hsBlockKey("第2座")).toBe("2");
    expect(hsBlockKey("u座")).toBe("U");
    expect(hsBlockKey("6座 (海翡翠)")).toBe("6");
    expect(hsBlockKey("景怡峰")).toBe("景怡峰");   // 單幢：用屋苑名
    expect(hsBlockKey("洋房6")).toBe("洋房6");     // 唔好抽 6 出嚟當 6 座
    expect(hsBlockKey("車位")).toBe("");
    expect(hsBlockKey(null)).toBe("");
  });
  it("同前端 app.html 嘅 hsBlockKey 一模一樣", () => {
    const html = readFileSync(new URL("../../frontend/app.html", import.meta.url), "utf8");
    const src = html.match(/function hsBlockKey\(building\) \{[\s\S]*?\n\}/)?.[0];
    expect(src).toBeTruthy();
    const frontend = new Function(`${src}; return hsBlockKey;`)();
    for (const b of ["A座", "05座", "23A座", "第2座", "u座", "6座 (海翡翠)", "景怡峰", "洋房6", "車位", "1座 (1A)", "", null]) {
      expect(frontend(b)).toBe(hsBlockKey(b));
    }
  });
});

describe("hsUnitParts", () => {
  it("座、樓、室", () => {
    expect(hsUnitParts("3座", "12樓", "A室")).toEqual({ block: "3", floor: "12", flat: "A" });
    expect(hsUnitParts("A座", "10樓", "2室")).toEqual({ block: "A", floor: "10", flat: "2" });
  });
  it("拆唔到就唔查", () => {
    expect(hsUnitParts("1座", "低層", "A室")).toBeNull();
    expect(hsUnitParts("A座", null, "7室")).toBeNull();
    expect(hsUnitParts("車位", "8樓", "A室")).toBeNull();
    expect(hsUnitParts("1座", "8樓", "室")).toBeNull();
  });
});

describe("pickRotationEstates（非最愛屋苑輪住 sync，每個最多隔 7 日）", () => {
  it("從未 sync 過／已經 ≥7 日冇做嘅一定揀（新屋苑第一次即日補齊）", () => {
    const last = new Map([[1, "2026-09-28"], [2, "2026-09-27"]]);
    expect(pickRotationEstates([1, 2, 3], last)).toContain(3);
  });
  it("到期嘅唔受每日配額限制", () => {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    expect(pickRotationEstates(ids, new Map()).sort((a, b) => a - b)).toEqual(ids);
  });
  it("冇到期嘅按 ceil(N/7) 每日配額揀最舊", () => {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8];   // ceil(8/7)=2
    const last = new Map(ids.map((id, i) => [id, `2026-09-2${i}`]));
    expect(pickRotationEstates(ids, last)).toEqual([1, 2]);
  });
  it("到期數已經夠配額就唔再多揀", () => {
    const last = new Map([[1, "2026-09-25"], [2, "2026-09-26"]]);
    expect(pickRotationEstates([1, 2, 3], last)).toEqual([3]);   // ceil(3/7)=1，3 到期
  });
  it("冇屋苑就冇嘢揀", () => expect(pickRotationEstates([], new Map())).toEqual([]));
  it("模擬 12 個屋苑連續 30 日：任何屋苑都唔會隔過 7 日", () => {
    const ids = Array.from({ length: 12 }, (_, i) => i + 1);
    const history = new Map(ids.map((id) => [id, []]));
    for (let day = 0; day < 30; day++) {
      const last = new Map();
      for (const id of ids) {
        const past = history.get(id).filter((d) => day - d <= 6);
        if (past.length) last.set(id, String(1000 + Math.max(...past)));
      }
      for (const id of pickRotationEstates(ids, last)) history.get(id).push(day);
    }
    for (const id of ids) {
      const h = history.get(id);
      for (let i = 1; i < h.length; i++) expect(h[i] - h[i - 1]).toBeLessThanOrEqual(7);
      expect(h.length).toBeGreaterThan(3);
    }
  });
});

describe("hsNameVariants（恒生屋苑名配對變體）", () => {
  it("原名永遠排第一，唔係 strict", () => {
    const v = hsNameVariants("越秀廣場");
    expect(v).toEqual([{ kw: "越秀廣場", phase: null, strict: false }]);
  });
  it("「N期」尾綴拆出期數（浪翠園 4期 → 浪翠園 + 4）", () => {
    const v = hsNameVariants("浪翠園 4期");
    expect(v[1]).toEqual({ kw: "浪翠園", phase: "4", strict: true });
    expect(hsNameVariants("某苑第2期")[1]).toEqual({ kw: "某苑", phase: "2", strict: true });
  });
  it("英文項目名別名（Wetland Seasons Park → Wetland），大細楷唔影響", () => {
    expect(hsNameVariants("WETLAND SEASONS PARK")[1]).toEqual({ kw: "Wetland", phase: null, strict: true });
    expect(hsNameVariants("Wetland Seasons Park")[1]?.kw).toBe("Wetland");
  });
  it("變體一律 strict（防模糊搜尋配錯屋苑），冇「期」字嘅唔會多出變體", () => {
    for (const v of hsNameVariants("浪翠園 4期").slice(1)) expect(v.strict).toBe(true);
    expect(hsNameVariants("海逸豪園")).toHaveLength(1);
  });
});

describe("apiRateKeys／限速（假 token 輪換繞唔過）", () => {
  it("每個請求一定有 IP key；Bearer token 先另有 token key", () => {
    expect(apiRateKeys("Bearer abcdefghijklmnopqrstuvwxyz", "1.1.1.1")).toEqual({ ip: "ip:1.1.1.1", tok: "tok:abcdefghijklmnop" });
    expect(apiRateKeys(null, "1.1.1.1")).toEqual({ ip: "ip:1.1.1.1", tok: null });
    expect(apiRateKeys("Basic xxx", "1.1.1.1").tok).toBeNull();   // 非 Bearer 唔當 token
  });
  it("同一個 IP 每次換新假 token：token bucket 次次都新，但 IP bucket 照樣封頂", () => {
    const ip = "9.9.9.9-test", ipLimit = 600, tokLimit = 240;
    let ipHits = 0, tokHits = 0;
    for (let i = 0; i < 700; i++) {
      const k = apiRateKeys(`Bearer fake-token-${i}-xxxxxxxxxxxx`, ip);
      if (rateLimited(k.ip, ipLimit)) { ipHits++; continue; }     // 同 handleRequest 一樣：IP 先擋
      if (k.tok && rateLimited(k.tok, tokLimit)) tokHits++;
    }
    expect(tokHits).toBe(0);      // 舊寫法：次次新 bucket，一個都擋唔到
    expect(ipHits).toBe(100);     // 第 601–700 個 request 被 IP 層擋
  });
  it("真 token 照舊受 per-token 上限（同 IP 嘅另一個 token 唔受影響）", () => {
    const a = apiRateKeys("Bearer real-token-AAAAAAAAAAAA", "8.8.8.8-test"), b = apiRateKeys("Bearer real-token-BBBBBBBBBBBB", "8.8.8.8-test");
    let limited = 0;
    for (let i = 0; i < 300; i++) if (rateLimited(a.tok, 240)) limited++;
    expect(limited).toBe(60);
    expect(rateLimited(b.tok, 240)).toBe(false);
  });
});

describe("公開搜尋排序＋居屋未補價（2026-10-14）", () => {
  const P = (qs) => parsePublicSearch(new URLSearchParams(qs));
  it("sort 白名單：new（預設）／price／psf，其他即 400", () => {
    expect(P("src=centanet").q.sort).toBe("new");
    expect(P("src=centanet&sort=price").q.sort).toBe("price");
    expect(P("src=hkp&sort=psf").q.sort).toBe("psf");
    expect(P("src=centanet&sort=evil").error).toBe("sort");
  });
  it("cache key 分排序（同條件唔同排序唔可以撞 cache）", () => {
    const a = P("src=centanet&sort=price").q, b = P("src=centanet&sort=psf").q, c = P("src=centanet").q;
    expect(new Set([pubCacheKey(a), pubCacheKey(b), pubCacheKey(c)]).size).toBe(3);
  });
  it("中原：salePrice 空但有 unpaidPrice → 居屋未補，價錢／呎價照出", () => {
    const r = normCentanet({ bigEstateName: "山景邨", nSize: 287, salePrice: null, priceInfo: { unpaidPrice: 680000 },
      detailUrl: "https://hk.centanet.com/findproperty/detail/x" }, "S");
    expect(r.price).toBe(680000);
    expect(r.hos).toBe(true);
    expect(r.psf).toBe(Math.round(680000 / 287));
  });
  it("中原：有正常標價就唔係居屋未補；租盤唔標", () => {
    expect(normCentanet({ salePrice: 8000000, nSize: 400, nUnitPrice: 20000, priceInfo: { unpaidPrice: 1 } }, "S").hos).toBeUndefined();
    expect(normCentanet({ rentPrice: 20000, nSize: 400 }, "R").hos).toBeUndefined();
  });
  it("美聯／置業：price_hkd=0 且有 price_hos_hkd → 居屋未補", () => {
    const m = normMidHkp({ estate: { name: "富亨邨" }, price_hkd: 0, price_hos_hkd: 680000, price_hos_over_net_area: 4146, net_area: 164,
      url_desc: "https://www.midland.com.hk/zh-hk/property/x" }, "S", "midland");
    expect(m.price).toBe(680000); expect(m.psf).toBe(4146); expect(m.hos).toBe(true);
    expect(normMidHkp({ estate: { name: "天晉" }, price_hkd: 8000000, price_over_net_area: 20000 }, "S", "hkp").hos).toBeUndefined();
  });
  it("車位標題會被排序模式剔走", () => {
    expect(isPubParking({ title: "朗怡居 車位" })).toBe(true);
    expect(isPubParking({ title: "朗怡居 1期 3座" })).toBe(false);
  });
  it("利嘉閣：marketPrice=0 且有 landPremiumPrice → 居屋未補", () => {
    const r = normRicacorp({ publicLocationNamesHk: ["利嘉閣", "住宅", "九龍", "觀塘", "良景邨"], marketPrice: 0, landPremiumPrice: 478000, unitPrice: 3124.18, saleableArea: 153 });
    expect(r.price).toBe(478000); expect(r.hos).toBe(true); expect(r.psf).toBe(3124);
    expect(normRicacorp({ marketPrice: 6280000, unitPrice: 20000, landPremiumPrice: 0 }).hos).toBeUndefined();
  });
});

describe("公開搜尋 /api/public/search（地產網資料當唔可信）", () => {
  const P = (qs) => parsePublicSearch(new URLSearchParams(qs));

  it("src 一定要喺白名單；唔啱嘅條件回 error（唔靜靜改）", () => {
    expect(P("").error).toBe("src");
    expect(P("src=evil").error).toBe("src");
    expect(P("src=centanet&beds=9").error).toBe("beds");
    expect(P("src=centanet&page=11").error).toBe("page");
    expect(P("src=centanet&pmin=-1").error).toBe("pmin");
    expect(P("src=centanet&smax=abc").error).toBe("smax");
    expect(P("src=centanet&kw=" + encodeURIComponent("<script>")).error).toBe("kw");
    expect(P("src=centanet&kw=" + "a".repeat(31)).error).toBe("kw");
  });

  it("正常條件：deal 預設買盤、page 預設 1、kw 收埋多餘空格", () => {
    const { q } = P("src=midland&kw=" + encodeURIComponent("  太古城   ") + "&beds=2&pmin=5000000&pmax=8000000&smin=400");
    expect(q).toEqual({ src: "midland", deal: "S", kw: "太古城", area: null, sort: "new", beds: 2, pmin: 5000000, pmax: 8000000, smin: 400, smax: null, page: 1 });
    expect(P("src=hkp&deal=R").q.deal).toBe("R");
    expect(P("src=hkp&deal=X").q.deal).toBe("S");
  });

  it("地區：只准表內嘅 id；每區中原／利嘉閣代碼齊全、冇重覆或者未知格式", () => {
    expect(P("src=centanet&area=1001").q.area).toBe("1001");
    expect(P("src=centanet").q.area).toBeNull();
    expect(P("src=centanet&area=9999").error).toBe("area");
    expect(P("src=centanet&area=__proto__").error).toBe("area");
    expect(P("src=centanet&area=constructor").error).toBe("area");
    const ids = Object.keys(PUB_AREAS);
    expect(ids).toHaveLength(19);
    const seenCenta = new Set();
    for (const [id, a] of Object.entries(PUB_AREAS)) {
      expect(id).toMatch(/^(10|20|30)\d{2}$/);
      const codes = a.centa.split(",");
      expect(codes.length).toBeGreaterThan(0);
      for (const c of codes) {
        expect(c).toMatch(/^HMA\d+$/);
        expect(seenCenta.has(c), `${c} 喺兩個區出現`).toBe(false);   // 中原 leaf 一個 leaf 只屬一區
        seenCenta.add(c);
      }
      for (const u of a.rica.split(",")) expect(u).toMatch(/^hkp\d{3}$/);
    }
    expect(seenCenta.size).toBe(178);                   // GetHmaPlaces 嘅 178 個 leaf 全部有歸屬
  });

  it("cache key：同一組條件同一個 key，參數次序無關；地區唔同就唔同 key", () => {
    expect(pubCacheKey(P("src=hkp&area=1001").q)).not.toBe(pubCacheKey(P("src=hkp&area=1002").q));
    const a = P("src=centanet&beds=2&kw=abc").q, b = P("kw=abc&src=centanet&beds=2").q;
    expect(pubCacheKey(a)).toBe(pubCacheKey(b));
    expect(pubCacheKey(a)).not.toBe(pubCacheKey(P("src=centanet&beds=3&kw=abc").q));
  });

  it("中原：連結／相只准中原自己 host，縮圖加 resize", () => {
    expect(centanetThumb("https://hkais.centanet.com/a.jpg")).toBe("https://hkais.centanet.com/a.jpg?w=400");
    expect(centanetThumb("https://hkvrdata.centanet.com/x/Cover.jpg?foo=1")).toBe("https://hkvrdata.centanet.com/x/Cover.jpg?x-oss-process=image/resize,w_400");
    expect(centanetThumb("https://evil.com/a.jpg")).toBeNull();
    expect(centanetThumb("javascript:alert(1)")).toBeNull();
    const it1 = normCentanet({ bigEstateName: "天晉", displayText: { addr: { line1: "天晉 天晉 3A座" } }, yAxis: "高層", bedroomCount: 2,
      nSize: 500, salePrice: 9800000, nUnitPrice: 19600, publishDate: "2026-10-09T20:00:00Z",
      detailUrl: "javascript:alert(1)", thumbnail: "http://hkais.centanet.com/a.jpg" }, "S");
    expect(it1.title).toBe("天晉 3A座");
    expect(it1.price).toBe(9800000);
    expect(it1.date).toBe("2026-10-10");               // 轉香港時間
    expect(it1.url).toBeNull();                         // javascript: 唔准
    expect(it1.img).toBeNull();                         // http（唔係 https）唔准
    const r = normCentanet({ rentPrice: 23000, unitPriceInfo: { nUnitRent: 41.6 }, detailUrl: "https://hk.centanet.com/findproperty/detail/x" }, "R");
    expect(r.price).toBe(23000);
    expect(r.psf).toBe(42);
    expect(r.url).toBe("https://hk.centanet.com/findproperty/detail/x");
  });

  it("美聯／置業：s3 縮圖、wm 換 wm-cdn、期數名唔重覆屋苑名、host 白名單", () => {
    expect(midlandThumb({ s3_outlook_wan_doc_path: { s3_url: "https://res.midland.com.hk/a", hash_name: "abc123" } }))
      .toBe("https://res.midland.com.hk/a/300/webp/abc123.webp");
    expect(midlandThumb({ s3_outlook_wan_doc_path: { s3_url: "https://res.midland.com.hk/a", hash_name: "../x" },
      outlook_wan_doc_path: "https://wm.midland.com.hk/img_wm_revamp.php?src=x" }))
      .toBe("https://wm-cdn.midland.com.hk/img_wm_revamp.php?src=x&h=300");
    expect(midlandThumb({ outlook_wan_doc_path: "https://evil.com/x" })).toBeNull();
    const m = normMidHkp({ estate: { name: "Yoho West (天水圍)" }, phase: { name: "Yoho West Parkside" }, building: { name: "1B座" },
      price_hkd: 4480000, url_desc: "https://www.hkp.com.hk/x" }, "S", "midland");
    expect(m.estate).toBe("Yoho West");
    expect(m.title).toBe("Yoho West Parkside 1B座");
    expect(m.url).toBeNull();                           // 美聯結果唔准指去置業 host
    const h = normMidHkp({ estate: { name: "天晉" }, phase: { name: "2期" }, rent_hkd: 25000, photos: ["https://wm.hkp.com.hk/img.php?a=1"],
      url_desc: "https://www.hkp.com.hk/zh-hk/x" }, "R", "hkp");
    expect(h.title).toBe("天晉 2期");
    expect(h.price).toBe(25000);
    expect(h.img).toBe("https://wm.hkp.com.hk/img.php?a=1&h=300");
    expect(h.url).toBe("https://www.hkp.com.hk/zh-hk/x");
  });

  it("利嘉閣：地區／屋苑由 publicLocationNamesHk 攞，detail slug 會 encode", () => {
    const r = normRicacorp({ publicLocationNamesHk: ["利嘉閣", "住宅", "九龍", "將軍澳", "天晉"], displayTextHk: "天晉  3A座",
      room: 2, saleableArea: 480, marketPrice: 9000000, unitPrice: 18750, aliasesV4: { hk: "abc/../x" },
      thumbnail: "https://resourcecdn.ricacorp.com/p.jpg?width=256", overallDateModified: 1791600000000 });
    expect(r.estate).toBe("天晉");
    expect(r.district).toBe("將軍澳");
    expect(r.title).toBe("天晉 3A座");
    expect(r.url).toBe("https://www.ricacorp.com/zh-hk/property/detail/abc%2F..%2Fx");
    expect(r.img).toBe("https://resourcecdn.ricacorp.com/p.jpg?width=256");
    expect(normRicacorp({ thumbnail: "https://evil.com/p.jpg" }).img).toBeNull();
  });
});

describe("相片存檔 archiveVariants（只准白名單 host，用 CDN 參數縮細）", () => {
  it("中原 hkais：800 闊 q75 大圖 + 400 闊 q70 縮圖", () => {
    const v = archiveVariants("https://hkais.centanet.com/Images/2024/a.jpeg");
    expect(v.full).toBe("https://hkais.centanet.com/Images/2024/a.jpeg?w=800&quality=75");
    expect(v.thumb).toBe("https://hkais.centanet.com/Images/2024/a.jpeg?w=400&quality=70");
  });
  it("美聯 wm → wm-cdn（h= 淨係 wm-cdn 有效）；置業加 h=", () => {
    expect(archiveVariants("https://wm.midland.com.hk/img_wm_revamp.php?src=x").full)
      .toBe("https://wm-cdn.midland.com.hk/img_wm_revamp.php?src=x&h=600");
    expect(archiveVariants("https://wm.hkp.com.hk/img_wm_revamp.php?src=x").thumb)
      .toBe("https://wm.hkp.com.hk/img_wm_revamp.php?src=x&h=300");
  });
  it("利嘉閣 resourcecdn：width=800 大圖／width=256 縮圖", () => {
    const v = archiveVariants("https://resourcecdn.ricacorp.com/images/v2/rcdrive/ownerships/abc/def.jpeg");
    expect(v.full).toBe("https://resourcecdn.ricacorp.com/images/v2/rcdrive/ownerships/abc/def.jpeg?width=800");
    expect(v.thumb).toBe("https://resourcecdn.ricacorp.com/images/v2/rcdrive/ownerships/abc/def.jpeg?width=256");
  });
  it("其他 host／http／javascript: 一律 null（唔可以變開放 proxy）", () => {
    expect(archiveVariants("https://evil.com/a.jpg")).toBeNull();
    expect(archiveVariants("http://hkais.centanet.com/a.jpg")).toBeNull();
    expect(archiveVariants("javascript:alert(1)")).toBeNull();
    expect(archiveVariants("https://hkais.centanet.com.evil.com/a.jpg")).toBeNull();
  });
});

describe("睇樓分享：只回白名單欄位，分析一律唔回", () => {
  const v = { id: 7, estate_name: "昇悅居", deal_type: "S", view_date: "2026-08-29", block: "7", floor: "11", unit: "F",
    size_net: 517, direction: "北", bedrooms: 2, toilet: "明廁", price: 8000000, mgmt_fee: 3.5, notes: "經紀 9123 4567",
    ratings: JSON.stringify({ 11: 4, 12: 3, 99: 5 }), hs_price: 7570000, linked_ref_no: "M123", account_id: 1, dismissed_refs: "[]" };
  it("opts 只認識四個 key，其他忽略", () => {
    expect(cleanShareOpts({ photos: 1, notes: 0, evil: true })).toEqual({ photos: true, price: false, ratings: false, notes: false });
  });
  it("預設（冇 opts）：淨係基本資料，冇價錢／評分／備註／相", () => {
    const p = shareViewingPayload(v, cleanShareOpts({}), {}, null, 0);
    expect(p).toEqual({ id: 7, estate: "昇悅居", deal_type: "S", view_date: "2026-08-29", block: "7", floor: "11", unit: "F",
      size_net: 517, direction: "北", bedrooms: 2, toilet: "明廁" });
  });
  it("全開：都唔會有分析欄位（hs_price／linked_ref_no／account_id）；評分只回有名嘅項目", () => {
    const p = shareViewingPayload(v, cleanShareOpts({ photos: 1, price: 1, ratings: 1, notes: 1 }), { 11: "景觀", 12: "新舊程度" }, "data:image/jpeg;base64,xx", 6);
    for (const k of ["hs_price", "linked_ref_no", "account_id", "dismissed_refs"]) expect(p).not.toHaveProperty(k);
    expect(p.price).toBe(8000000);
    expect(p.notes).toBe("經紀 9123 4567");
    expect(p.ratings).toEqual([{ name: "景觀", value: 4 }, { name: "新舊程度", value: 3 }]);
    expect(p.photo_count).toBe(6);
  });
  it("租盤唔回管理費", () => {
    expect(shareViewingPayload({ ...v, deal_type: "R", price: 20000 }, cleanShareOpts({ price: 1 }), {}, null, 0).mgmt_fee).toBeNull();
  });
});

describe("D1 IN 分批查詢（避免 >100 參數爆 SQLITE_ERROR）", () => {
  it("queryInChunks：205 個 item 分成 3 批（90/90/25）並合併結果", async () => {
    const items = Array.from({ length: 205 }, (_, i) => i + 1);
    const sizes = [];
    const out = await queryInChunks(items, async (chunk) => {
      sizes.push(chunk.length);
      return chunk.map((n) => n * 2);
    });
    expect(sizes).toEqual([90, 90, 25]);
    expect(out).toHaveLength(205);
    expect(out[204]).toBe(410);
  });

  it("attachPriceHistorySegments：超過 100 個 ref_no 唔會一次過 bind 超過 90 個參數", async () => {
    const batchSizes = [];
    const mockDb = {
      prepare: () => ({
        bind: (...args) => ({
          all: async () => {
            batchSizes.push(args.length);
            return {
              results: args.map((ref) => ({
                ref_no: ref,
                snapshot_date: "2026-11-25",
                price: 5000000,
                price_per_ft: 12000,
                seen_until: "2026-11-25",
              })),
            };
          },
        }),
      }),
    };
    const rows = Array.from({ length: 195 }, (_, i) => ({ ref_no: `R${i}` }));
    await attachPriceHistorySegments(mockDb, rows, "listing_price_history");
    expect(batchSizes).toEqual([90, 90, 15]);
    expect(rows[0].history).toHaveLength(1);
    expect(rows[194].history[0].price).toBe(5000000);
  });
});

describe("hsUnitParts：多期屋苑翼別／括號座號／期數線索", () => {
  it("7座 (左翼) + B室 → block=7, flat=LB", () => {
    expect(hsUnitParts("7座 (左翼)", "20樓", "B室")).toEqual({ block: "7", floor: "20", flat: "LB" });
  });
  it("6座 L + A室 → block=6, flat=LA；已經係 LA室 唔會變 LLA", () => {
    expect(hsUnitParts("6座 L", "15樓", "A室")).toEqual({ block: "6", floor: "15", flat: "LA" });
    expect(hsUnitParts("11座", "25樓", "LA室")).toEqual({ block: "11", floor: "25", flat: "LA" });
  });
  it("1座 R (鑽岸) + D室 → block=1, flat=RD, hint=鑽岸", () => {
    expect(hsUnitParts("1座 R (鑽岸)", "12樓", "D室")).toEqual({ block: "1", floor: "12", flat: "RD", hint: "鑽岸" });
  });
  it("佛羅倫斯 (1座-右翼) + D室 → block=1, flat=RD, hint=首都", () => {
    expect(hsUnitParts("佛羅倫斯 (1座-右翼)", "11樓", "D室")).toEqual({ block: "1", floor: "11", flat: "RD", hint: "首都" });
  });
  it("3座 (3B) + F室 → 優先用括號內 3B", () => {
    expect(hsUnitParts("3座 (3B)", "23樓", "F室")).toEqual({ block: "3B", floor: "23", flat: "F" });
  });
});
