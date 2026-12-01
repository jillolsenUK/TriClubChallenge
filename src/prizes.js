// Hidden prizes on the map: small snowflakes in a few far-flung spots. The
// first person (or first few, see `winners`) to click each one gets a code,
// worth extra km, which they give to the organiser. Codes never appear in the
// page; the server only hands them to the finders.

const crypto = require('crypto');

// A code that's easy to read out: no 0/O or 1/I.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const randomCode = (prefix) => prefix + '-' + Array.from(crypto.randomBytes(6), (b) => ALPHABET[b % ALPHABET.length]).join('');

// Make sure every hiding spot has a prize. A new code for a spot (from its
// environment variable) starts a new hunt there. Returns true if anything changed.
function ensurePrizes(data, spots) {
  let changed = false;
  // Before there were several spots, the one prize was saved as data.northPole.
  if (data.northPole) {
    data.prizes = { ...data.prizes, 'north-pole': data.northPole };
    delete data.northPole;
    changed = true;
  }
  data.prizes = data.prizes || {};
  for (const spot of spots) {
    const prize = data.prizes[spot.id];
    if (!prize || (spot.code && prize.code !== spot.code)) {
      data.prizes[spot.id] = { code: spot.code || randomCode(spot.prefix), claimedAt: null, claims: [] };
      changed = true;
    }
  }
  return changed;
}

// The first `spot.winners` callers for a spot each win a code: the spot's code
// itself when there's one winner, otherwise the code with the finder's number
// (e.g. "NorthPole50-LetsGo-2"), so the organiser can tell winners apart.
// Later callers are told they've all gone. `remembered` is the code the
// caller's browser was given before: if it's one of this spot's current codes,
// that's a finder coming back, so they see it again.
function claimPrize(data, spots, id, now = new Date(), remembered = '') {
  const spot = spots.find((s) => s.id === id);
  if (!spot) return null;
  ensurePrizes(data, spots);
  const prize = data.prizes[id];
  const winners = spot.winners || 1;
  // Prizes saved before there could be several winners only recorded claimedAt.
  if (!prize.claims) prize.claims = prize.claimedAt ? [{ code: prize.code, at: prize.claimedAt }] : [];
  const reply = (claim, again) => ({
    found: true,
    code: claim.code,
    km: spot.km,
    finder: prize.claims.indexOf(claim) + 1,
    winners,
    ...(again ? { again: true } : {}),
  });

  const mine = remembered && prize.claims.find((c) => c.code === remembered);
  if (mine) return reply(mine, true);
  if (prize.claims.length >= winners) {
    return { found: false, claimedAt: prize.claims[prize.claims.length - 1].at, km: spot.km, winners };
  }
  const n = prize.claims.length + 1;
  const claim = { code: winners === 1 ? prize.code : `${prize.code}-${n}`, at: now.toISOString() };
  prize.claims.push(claim);
  prize.claimedAt = prize.claimedAt || claim.at;
  return reply(claim);
}

// ---- Keeping the hiding places secret ----
// The page never gets a list of where the snowflakes are. It tells the server
// which bit of the map it is showing, and the server sends back only the
// snowflakes inside that view, and only when it is zoomed in far enough. Each
// comes with a token, which is the only way to claim it, so a prize can't be
// claimed by guessing its name.

function secret(data) {
  if (!data.prizeSecret) data.prizeSecret = crypto.randomBytes(32).toString('hex');
  return data.prizeSecret;
}

// Changes when the spot's code changes, so a reset also retires old tokens.
const tokenFor = (data, spot) =>
  crypto.createHmac('sha256', secret(data)).update(`${spot.id}:${data.prizes[spot.id].code}`).digest('hex').slice(0, 32);

// A view is the map's edges and zoom: { n, s, e, w, z }. It may be no bigger
// than a large screen at that zoom (8 map tiles across, 256 px each), so asking
// about the whole world at once is refused.
const MAX_TILES_ACROSS = 8;
function parseView(q) {
  const v = { n: +q.n, s: +q.s, e: +q.e, w: +q.w, z: +q.z };
  if (![v.n, v.s, v.e, v.w, v.z].every(Number.isFinite) || !Number.isInteger(v.z) || v.z < 0 || v.z > 22) return null;
  if (v.n < v.s || v.n > 90 || v.s < -90) return null;
  const span = 360 / 2 ** v.z * MAX_TILES_ACROSS;
  // East minus west, adding 360 if the view crosses the date line.
  const lonSpan = v.e - v.w < 0 ? v.e - v.w + 360 : v.e - v.w;
  if (lonSpan > span || v.n - v.s > span) return null;
  return v;
}

const lonIn = (lon, w, e) => {
  const norm = (x) => ((((x + 180) % 360) + 360) % 360) - 180;
  const [L, W, E] = [norm(lon), norm(w), norm(e)];
  return W <= E ? L >= W && L <= E : L >= W || L <= E; // the view may cross the date line
};

// The snowflakes in this view that are zoomed in far enough to show.
function spotsInView(data, spots, view) {
  ensurePrizes(data, spots);
  return spots
    .filter((s) => view.z >= s.zoom && s.lat >= view.s && s.lat <= view.n && lonIn(s.lon, view.w, view.e))
    .map((s) => ({ token: tokenFor(data, s), name: s.name, lat: s.lat, lon: s.lon }));
}

const spotForToken = (data, spots, token) => {
  ensurePrizes(data, spots);
  return spots.find((s) => token && tokenFor(data, s) === token) || null;
};

module.exports = { ensurePrizes, claimPrize, parseView, spotsInView, spotForToken };
