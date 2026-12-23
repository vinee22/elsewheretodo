const cache = new Map();
const TTL = 5 * 60 * 1000;
const CATEGORIES = {
  cafe: [["amenity", "cafe"]],
  photo: [["tourism", "viewpoint"], ["tourism", "attraction"]],
  scenery: [["leisure", "park"], ["natural", "water"], ["natural", "beach"], ["waterway", "waterfall"]],
  exotic: [["tourism", "zoo"], ["tourism", "theme_park"], ["tourism", "museum"]],
  activities: [["leisure", "sports_centre"], ["leisure", "water_park"], ["sport", "climbing"]],
  adult: [["amenity", "stripclub"], ["shop", "erotic"]],
  spa: [["leisure", "spa"], ["shop", "massage"]],
  relax: [["leisure", "garden"], ["tourism", "picnic_site"]],
  resorts: [["tourism", "resort"], ["tourism", "hotel"]]
};

const json = (statusCode, body) => ({
  statusCode,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "public, max-age=60",
    "access-control-allow-origin": "*"
  },
  body: JSON.stringify(body)
});

async function getJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`Upstream service returned ${response.status}`);
  return response.json();
}

async function searchLocation(q) {
  try {
    const photon = await getJson("https://photon.komoot.io/api/?limit=1&q=" + encodeURIComponent(q));
    const feature = photon.features && photon.features[0];
    if (feature) {
      const [lon, lat] = feature.geometry.coordinates;
      return { lat, lon, label: [feature.properties.name, feature.properties.city || feature.properties.locality, feature.properties.country].filter(Boolean).slice(0, 3).join(", ") };
    }
  } catch (_) {}
  const results = await getJson("https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=" + encodeURIComponent(q), {
    headers: { "User-Agent": "ElsewhereTravelPlanner/1.0 (Netlify function)" }
  });
  if (!results.length) return null;
  return { lat: Number(results[0].lat), lon: Number(results[0].lon), label: (results[0].name || results[0].display_name).split(",").slice(0, 3).join(",") };
}

async function nearby(lat, lon, category) {
  const tags = CATEGORIES[category];
  if (!tags) throw new Error("Unsupported category");
  const clauses = tags.map(([key, value]) =>
    `node(around:12000,${lat},${lon})["${key}"="${value}"];way(around:12000,${lat},${lon})["${key}"="${value}"];relation(around:12000,${lat},${lon})["${key}"="${value}"];`
  ).join("");
  const query = `[out:json][timeout:25];(${clauses});out center tags;`;
  const endpoints = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
  let data;
  let lastError;
  for (const endpoint of endpoints) {
    try {
      data = await getJson(endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: "data=" + encodeURIComponent(query)
      });
      break;
    } catch (error) { lastError = error; }
  }
  if (!data) throw lastError || new Error("Place search unavailable");
  return (data.elements || []).map(item => ({
    id: item.id, type: item.type,
    lat: item.lat ?? item.center?.lat,
    lon: item.lon ?? item.center?.lon,
    tags: item.tags || {}
  })).filter(item => Number.isFinite(item.lat) && Number.isFinite(item.lon));
}

async function commonsPhoto(name) {
  if (!name) return null;
  try {
    const params = new URLSearchParams({
      action: "query", generator: "search", gsrsearch: name + " place",
      gsrnamespace: "6", gsrlimit: "1", prop: "imageinfo",
      iiprop: "url", iiurlwidth: "480", format: "json", origin: "*"
    });
    const data = await getJson("https://commons.wikimedia.org/w/api.php?" + params);
    const page = Object.values(data.query?.pages || {})[0];
    return page?.imageinfo?.[0]?.thumburl || page?.imageinfo?.[0]?.url || null;
  } catch (_) { return null; }
}

exports.handler = async (event) => {
  const params = event.queryStringParameters || {};
  try {
    if (params.action === "search") {
      const q = (params.q || "").trim().slice(0, 180);
      if (!q) return json(400, { error: "Enter a place to search." });
      const key = "search:" + q.toLowerCase();
      const cached = cache.get(key);
      if (cached && cached.until > Date.now()) return json(200, cached.value);
      const result = await searchLocation(q);
      const value = { location: result };
      cache.set(key, { until: Date.now() + TTL, value });
      return json(200, value);
    }
    if (params.action === "nearby") {
      const lat = Number(params.lat), lon = Number(params.lon), category = params.category;
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return json(400, { error: "Invalid coordinates." });
      const key = `nearby:${lat.toFixed(3)}:${lon.toFixed(3)}:${category}`;
      const cached = cache.get(key);
      if (cached && cached.until > Date.now()) return json(200, cached.value);
      const elements = await nearby(lat, lon, category);
      const enriched = await Promise.all(elements.slice(0, 35).map(async (item, index) => {
        const commons = item.tags.wikimedia_commons;
        const commonsUrl = commons ? "https://commons.wikimedia.org/wiki/Special:FilePath/" + encodeURIComponent(commons.replace(/^File:/i, "")) : null;
        const photo = item.tags.image || (index < 12 ? await commonsPhoto(item.tags.name || item.tags.brand || "") : null) || commonsUrl;
        return { ...item, photo };
      }));
      const value = { places: enriched };
      cache.set(key, { until: Date.now() + TTL, value });
      return json(200, value);
    }
    return json(400, { error: "Unknown action." });
  } catch (error) {
    return json(502, { error: "Place discovery is temporarily unavailable.", detail: error.message });
  }
};
