const fs = require('fs');
const path = require('path');
const express = require('express');
const config = require('./config');
const { Store } = require('./store');
const { fetchTeams, fetchMessage } = require('./sheet');
const { computeState } = require('./race');
const { fetchWorkbook, extractTeamImages, saveThumbnails } = require('./images');
const { ensurePrizes, claimPrize, parseView, spotsInView, spotForToken } = require('./prizes');
const { isVisit, countVisit, visitSummary } = require('./visits');
const { PrizeLimiter, clientKey } = require('./limiter');

// Log anything unexpected rather than letting a background task stop the app.
process.on('unhandledRejection', (err) => console.error('Unexpected error (the app keeps running):', err));

const route = require('../route/route.json');
const store = new Store(config.dataDir, config.timeZone);
if (ensurePrizes(store.data, config.prizes)) store.save();
for (const spot of config.prizes) {
  const prize = store.data.prizes[spot.id];
  const claims = prize.claims || (prize.claimedAt ? [{ code: prize.code, at: prize.claimedAt }] : []);
  console.log(
    `Hidden prize at ${spot.name}: code ${prize.code} (${spot.codeVar}), ${spot.km} km, appears at zoom ${spot.zoom}, ` +
      `found ${claims.length} of ${spot.winners} time${spot.winners === 1 ? '' : 's'}` +
      claims.map((c) => ` [${c.code} at ${c.at}]`).join(''),
  );
}
for (const spot of config.allPrizes.filter((s) => !s.enabled)) console.log(`Hidden prize at ${spot.name}: turned off`);

let refreshing = null;
let lastManualRefresh = 0;

async function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const { teams } = await fetchTeams();
      store.applyRows(teams);
      const { validation } = computeState(store.data, route, config);
      for (const m of validation.mismatches) {
        console.warn(`Check failed: ${m.team} ${m.which} total is ${m.ours} km here but ${m.sheet} in the sheet`);
      }
      console.log(`Refreshed ${teams.length} teams; ${validation.checked - validation.mismatches.length}/${validation.checked} totals match the sheet`);
    } catch (err) {
      store.data.lastError = { message: err.message, at: new Date().toISOString() };
      console.error('Refresh failed:', err.message);
    }
    // The banner message is optional: if it can't be read, keep the last one.
    try {
      const text = await fetchMessage();
      if (text === null) console.warn('Message tab not found or has no "Message" header in A1');
      else store.data.message = text;
    } catch (err) {
      console.warn('Message refresh failed:', err.message);
    } finally {
      try {
        store.save();
      } catch (err) {
        console.error('Saving data failed:', err.message);
      }
      refreshing = null;
    }
  })();
  return refreshing;
}

// Team pictures change rarely and the workbook download is large, so they're
// refreshed less often than the figures.
const imagesDir = path.join(config.dataDir, 'images');
let lastImages = 0;
async function refreshImages() {
  lastImages = Date.now();
  try {
    const pictures = extractTeamImages(await fetchWorkbook());
    if (pictures === null) return console.warn(`No "${config.imagesSheet}" tab found for team pictures`);
    store.data.images = await saveThumbnails(pictures, imagesDir);
    store.save();
    console.log(`Team pictures: ${pictures.map((p) => p.name).join(', ') || 'none'}`);
  } catch (err) {
    console.warn('Team pictures refresh failed:', err.message);
  }
}

// Serve index.html with a per-deploy version on its CSS/JS links, so browsers
// fetch fresh copies after every deploy instead of reusing old cached ones.
const version = Date.now().toString(36);
const indexHtml = fs
  .readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8')
  .replace(/__VERSION__/g, version);
// Opening the page counts as a visit. Counts are saved with the next data save,
// or within a minute, rather than writing the file on every visit.
let visitsUnsaved = false;
const sendIndex = (req, res) => {
  if (isVisit(req)) {
    countVisit(store.data, new Date(), config.timeZone);
    visitsUnsaved = true;
  }
  res.set('Cache-Control', 'no-cache').type('html').send(indexHtml);
};
setInterval(() => {
  if (!visitsUnsaved) return;
  visitsUnsaved = false;
  try {
    store.save();
  } catch (err) {
    console.error('Saving visit count failed:', err.message);
  }
}, 60 * 1000).unref();

const app = express();
app.get(['/', '/index.html'], sendIndex);
// No max-age on the app's own files: browsers revalidate (cheap, via ETag) so a
// new deploy shows up on the next page load.
app.use(express.static(path.join(__dirname, '..', 'public')));
// Picture files are named by a hash of their content, so they can be cached for good.
app.use('/team-images', express.static(imagesDir, { maxAge: '365d', immutable: true }));
app.use('/vendor/leaflet', express.static(path.dirname(require.resolve('leaflet/dist/leaflet.js')), { maxAge: '7d' }));

app.get('/api/route', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400').json(route);
});

app.get('/api/state', (req, res) => {
  res.set('Cache-Control', 'no-store').json(computeState(store.data, route, config));
});

app.post('/api/refresh', async (req, res) => {
  if (config.adminKey && req.get('x-admin-key') !== config.adminKey) {
    return res.status(401).json({ error: 'Invalid admin key' });
  }
  if (!config.adminKey && Date.now() - lastManualRefresh < 60 * 1000) {
    return res.status(429).json({ error: 'Refreshed less than a minute ago' });
  }
  lastManualRefresh = Date.now();
  await Promise.all([refresh(), Date.now() - lastImages > 60 * 1000 ? refreshImages() : null]);
  res.json(computeState(store.data, route, config));
});

// Hidden map prizes. The page never gets a list of where they are: it asks
// about the bit of map it's showing and gets back only what's in view (see
// prizes.js). Looks are limited per connection, and a connection that keeps
// going over the limit is blocked from the hunt for a while (see limiter.js:
// in memory only, never saved or logged).
const limiter = new PrizeLimiter({
  perMinute: config.prizeLooksPerMinute,
  strikes: config.prizeBanStrikes,
  banHours: config.prizeBanHours,
});
setInterval(() => limiter.tidy(), 10 * 60 * 1000).unref();
const noteBan = () => console.warn(`Prize hunt: a connection kept searching too fast and is blocked for ${config.prizeBanHours} hours`);

app.get('/api/prizes/settings', (req, res) => {
  res.set('Cache-Control', 'no-store').json({ minZoom: config.prizes.length ? Math.min(...config.prizes.map((s) => s.zoom)) : null });
});
app.get('/api/prizes/view', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const look = limiter.look(clientKey(req), Date.now(), noteBan);
  if (look === 'banned') return res.status(403).json({ error: 'Blocked from the prize hunt for searching too fast' });
  if (look === 'slow') return res.status(429).json({ error: 'Slow down' });
  const view = parseView(req.query);
  if (!view) return res.status(400).json({ error: 'Zoom in further' });
  res.json(spotsInView(store.data, config.prizes, view));
});
app.post('/api/prizes/claim', express.json({ limit: '1kb' }), (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (limiter.isBanned(clientKey(req))) return res.status(403).json({ error: 'Blocked from the prize hunt for searching too fast' });
  const spot = spotForToken(store.data, config.prizes, String(req.body?.token || ''));
  if (!spot) return res.status(404).json({ error: 'No prize hidden there' });
  const result = claimPrize(store.data, config.prizes, spot.id, new Date(), String(req.body?.code || ''));
  if (result.found && !result.again) {
    store.save();
    console.log(`Hidden prize at ${spot.id}: finder ${result.finder} of ${result.winners}, code ${result.code}, at ${new Date().toISOString()}`);
  }
  res.json({ ...result, name: spot.name });
});

// Site visits: totals only.
app.get('/api/visits', (req, res) => res.set('Cache-Control', 'no-store').json(visitSummary(store.data, new Date(), config.timeZone)));

app.get('/healthz', (req, res) => res.send('ok'));

app.listen(config.port, () => {
  console.log(`TriClub Challenge on port ${config.port}, data in ${config.dataDir}`);
  const visits = visitSummary(store.data, new Date(), config.timeZone);
  console.log(`Site visits: ${visits.total} in total, ${visits.today} today`);
  // REFRESH_MINUTES=0 only shows what's saved (e.g. a simulation's store.json).
  if (config.refreshMinutes > 0) {
    refresh();
    setInterval(refresh, config.refreshMinutes * 60 * 1000);
    refreshImages();
    if (config.imagesRefreshMinutes > 0) setInterval(refreshImages, config.imagesRefreshMinutes * 60 * 1000);
  }
});
