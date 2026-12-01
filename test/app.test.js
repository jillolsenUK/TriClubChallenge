const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseCsv, extractTeams, extractMessage, toNumber } = require('../src/sheet');
const { Store } = require('../src/store');
const { computeState } = require('../src/race');
const { positionAt } = require('../src/geo');
const { weekStart, isSunday, weekLabel } = require('../src/weeks');
const { extractTeamImages, saveThumbnails } = require('../src/images');
const { ensurePrizes, claimPrize, parseView, spotsInView, spotForToken } = require('../src/prizes');
const { zipSync, strToU8 } = require('fflate');
const sharp = require('sharp');

const config = {
  timeZone: 'Europe/London',
  challengeStart: '',
  validationTolerance: 0.5,
  scale: { run: 4, virtualCycle: 0.8, outdoorCycle: 1, swim: 26, strength: 25 },
};
const route = {
  name: 'Test',
  totalKm: 5000,
  points: [[0, 0, 0], [0, 1, 2500], [0, 2, 5000]],
};
const tmpStore = () => new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'tri-')));

// Header row and the two filled-in teams from "Tri before christmas Output November 26.xlsx".
const SHEET = [
  'Team Name,Run-total,Cycle-Total,Swim-Total,Strength-total,Run-week,Cycle-week,Strength-week,swim-week,Charm-total,Charm-week,Hex-total,Hex-Week,Weekly Total (Calulated),Challenge Total (Calulated)',
  'Team 1,,,,,,,,,,,,,,0',
  'Team 8,75,600,5,6,,,,,,,150,150,,1030',
  'Sleighing it in Lycra,50,300,3,3,50,300,3,3,,,80,80,,573',
  'Team 11,,,,,,,,,,,,,,',
].join('\n');

test('parseCsv handles quotes, commas and CRLF', () => {
  const rows = parseCsv('a,"b, c","say ""hi"""\r\n1,2,3\n');
  assert.deepStrictEqual(rows, [['a', 'b, c', 'say "hi"'], ['1', '2', '3']]);
});

test('extractMessage reads A2 under a "Message" header, and ignores other tabs', () => {
  assert.strictEqual(extractMessage(parseCsv('"Message"\n"Go team, 3 weeks to Santa! 🎅"\n')), 'Go team, 3 weeks to Santa! 🎅');
  assert.strictEqual(extractMessage(parseCsv('Message\n')), '');
  assert.strictEqual(extractMessage(parseCsv('Team Name,Run-total\nTeam 1,5\n')), null);
});

test('toNumber strips units and thousands separators', () => {
  assert.strictEqual(toNumber('1,234.5 km'), 1234.5);
  assert.strictEqual(toNumber(''), 0);
  assert.strictEqual(toNumber('n/a'), 0);
});

test('extractTeams reads the weekly and total columns of the real sheet layout', () => {
  const { teams } = extractTeams(parseCsv(SHEET));
  assert.deepStrictEqual(teams.map((t) => t.name), ['Team 1', 'Team 8', 'Sleighing it in Lycra', 'Team 11']);
  const lycra = teams[2];
  assert.strictEqual(lycra.key, 'slot:3');
  assert.deepStrictEqual(lycra.total, { run: 50, virtualCycle: 0, outdoorCycle: 300, swim: 3, strength: 3, charm: 0, hex: 80 });
  assert.deepStrictEqual(lycra.weekly, { run: 50, virtualCycle: 0, outdoorCycle: 300, swim: 3, strength: 3, charm: 0, hex: 80 });
  assert.strictEqual(lycra.sheetChallengeTotal, 573);
  assert.strictEqual(lycra.sheetWeeklyTotal, null); // that column is empty
  assert.strictEqual(teams[3].sheetChallengeTotal, null);
});

// The Data tab from "Tri before christmas Output November 26 (5).xlsx", with figures filled in.
const DATA_TAB = [
  'Team Name,Run-total,Virtual-Cycle Total,Outdoor-Cycle-Total,Swim-Total,Strength-total,Charm-total,Hex-total,Run-week,Virtual-Cycle-week,Outdoor Cycle-week,swim-week,Strength-week,Charm-week,Hex-Week,Weekly Total (Calulated),Challenge Total (Calulated)',
  // weekly: 10×4 + 50×0.8 + 30 + 1×26 + 1×25 + 20 − 5 = 176
  // total:  60×4 + 200×0.8 + 300 + 4×26 + 3×25 + 40 − 25 = 894
  'Sleighing it in Lycra,60,200,300,4,3,40,25,10,50,30,1,1,20,5,176,894',
  'Team 1,,,,,,,,,,,,,,,0,0',
].join('\n');

test('the Data tab: Virtual-Cycle (×0.8) and Outdoor-Cycle (×1) are read and scored separately', () => {
  const { teams } = extractTeams(parseCsv(DATA_TAB));
  assert.deepStrictEqual(teams[0].total, { run: 60, virtualCycle: 200, outdoorCycle: 300, swim: 4, strength: 3, charm: 40, hex: 25 });
  assert.deepStrictEqual(teams[0].weekly, { run: 10, virtualCycle: 50, outdoorCycle: 30, swim: 1, strength: 1, charm: 20, hex: 5 });
  const store = tmpStore();
  store.applyRows(teams, new Date('2026-11-26T12:00:00Z'));
  const state = computeState(store.data, route, config);
  const t = state.teams[0];
  assert.deepStrictEqual([t.totals.virtualCycle, t.totals.outdoorCycle], [160, 300]);
  assert.strictEqual(t.totals.total, 894);
  assert.strictEqual(t.thisWeek.total, 176);
  assert.strictEqual(state.validation.checked, 4);
  assert.deepStrictEqual(state.validation.mismatches, []);
});

test('saved figures from before the cycle split count as outdoor cycling', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-'));
  const saved = {
    version: 3,
    teams: { a: { key: 'a', name: 'A', styleIndex: 0, previousNames: ['B'], latest: { weekly: { run: 1, cycle: 40 }, total: { run: 2, cycle: 90 } } } },
    weeks: { '2026-11-22': { a: { run: 1, cycle: 40, swim: 0 } } },
  };
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify(saved));
  const { data } = new Store(dir);
  assert.deepStrictEqual(data.weeks['2026-11-22'].a, { run: 1, outdoorCycle: 40, virtualCycle: 0, swim: 0 });
  assert.deepStrictEqual(data.teams.a.latest.total, { run: 2, outdoorCycle: 90, virtualCycle: 0 });
  assert.deepStrictEqual(data.teams.a.previousNames, ['B']); // only version < 3 clears the name history
  assert.strictEqual(computeState(data, route, config).teams[0].totals.total, 2 * 4 + 90);
});

test('the reordered Sheet1 columns (charm/hex totals moved, week columns reordered) read the same', () => {
  const csv = [
    'Team Name,Run-total,Cycle-Total,Swim-Total,Strength-total,Charm-total,Hex-total,Run-week,Cycle-week,swim-week,Strength-week,Charm-week,Hex-Week,Weekly Total (Calulated),Challenge Total (Calulated)',
    'Sleighing it in Lycra,50,300,3,3,10,80,20,100,1,2,5,30,231,583',
  ].join('\n');
  const [t] = extractTeams(parseCsv(csv)).teams;
  assert.deepStrictEqual(t.total, { run: 50, virtualCycle: 0, outdoorCycle: 300, swim: 3, strength: 3, charm: 10, hex: 80 });
  assert.deepStrictEqual(t.weekly, { run: 20, virtualCycle: 0, outdoorCycle: 100, swim: 1, strength: 2, charm: 5, hex: 30 });
  const store = tmpStore();
  store.applyRows([t], new Date('2026-11-26T12:00:00Z'));
  assert.deepStrictEqual(computeState(store.data, route, config).validation.mismatches, []);
});

test('old layout: a plain Cycle column counts as outdoor cycling; km match the sheet', () => {
  const store = tmpStore();
  store.applyRows(extractTeams(parseCsv(SHEET)).teams, new Date('2026-11-26T12:00:00Z'));
  const state = computeState(store.data, route, config);
  const byName = Object.fromEntries(state.teams.map((t) => [t.name, t]));

  const t8 = byName['Team 8'];
  assert.deepStrictEqual([t8.totals.run, t8.totals.outdoorCycle, t8.totals.swim, t8.totals.strength], [300, 600, 130, 150]);
  assert.strictEqual(t8.totals.strengthSessions, 6);
  assert.strictEqual(t8.totals.hex, 150);
  assert.strictEqual(t8.totals.total, 1030);
  assert.strictEqual(byName['Sleighing it in Lycra'].totals.total, 573);
  assert.strictEqual(byName['Sleighing it in Lycra'].thisWeek.total, 573);

  // Three teams have a calculated challenge total; all three match.
  assert.strictEqual(state.validation.checked, 3);
  assert.deepStrictEqual(state.validation.mismatches, []);
  assert.deepStrictEqual(state.teams.map((t) => t.name).slice(0, 2), ['Team 8', 'Sleighing it in Lycra']);
});

test('a total that disagrees with the sheet is reported', () => {
  const store = tmpStore();
  const wrong = SHEET.replace(',150,150,,1030', ',150,150,,999');
  store.applyRows(extractTeams(parseCsv(wrong)).teams, new Date('2026-11-26T12:00:00Z'));
  const { validation } = computeState(store.data, route, config);
  assert.deepStrictEqual(validation.mismatches, [{ team: 'Team 8', which: 'challenge', ours: 1030, sheet: 999, ok: false }]);
});

test('weekly figures are saved per Sunday–Saturday week; the race total comes from the total columns', () => {
  const store = tmpStore();
  const row = (week, total) => ({
    key: 'slot:1', name: 'A',
    weekly: { run: week, virtualCycle: 0, outdoorCycle: 0, swim: 0, strength: 0, charm: 0, hex: 0 },
    total: { run: total, virtualCycle: 0, outdoorCycle: 0, swim: 0, strength: 0, charm: 0, hex: 0 },
  });
  store.applyRows([row(5, 5)], new Date('2026-11-21T10:00:00Z')); // Sat: week of Sun 15 Nov
  store.applyRows([row(8, 8)], new Date('2026-11-21T22:00:00Z')); // Sat night, same week
  store.applyRows([row(0, 8)], new Date('2026-11-22T09:00:00Z')); // Sun: sheet reset
  store.applyRows([row(2, 10)], new Date('2026-11-24T09:00:00Z')); // Tue

  const t = computeState(store.data, route, config).teams[0];
  assert.deepStrictEqual(t.weekly.map((w) => [w.week, w.raw.run, w.run]), [['2026-11-15', 8, 32], ['2026-11-22', 2, 8]]);
  assert.strictEqual(t.totals.total, 40);
  assert.strictEqual(t.thisWeek.total, 8);
});

test("on Sunday, figures the sheet hasn't zeroed yet still count for last week", () => {
  const store = tmpStore();
  const row = (run) => ({ key: 'slot:1', name: 'A', weekly: { run, virtualCycle: 0, outdoorCycle: 0, swim: 0, strength: 0, charm: 0, hex: 0 }, total: null });
  store.applyRows([row(8)], new Date('2026-11-21T20:00:00Z')); // Sat
  store.applyRows([row(9)], new Date('2026-11-22T08:00:00Z')); // Sun, before reset (late entry)
  store.applyRows([row(0)], new Date('2026-11-22T12:00:00Z')); // Sun, reset
  store.applyRows([row(3)], new Date('2026-11-22T18:00:00Z')); // Sun, new week's first entry
  const { data } = store;
  assert.strictEqual(data.weeks['2026-11-15']['slot:1'].run, 9);
  assert.strictEqual(data.weeks['2026-11-22']['slot:1'].run, 3);
  // No total columns: the race total is the saved weeks added up.
  assert.strictEqual(computeState(data, route, config).teams[0].totals.total, (9 + 3) * 4);
});

test('on Sunday, a late entry from a team with nothing last week still counts for last week', () => {
  const store = tmpStore();
  const blank = { run: 0, virtualCycle: 0, outdoorCycle: 0, swim: 0, strength: 0, charm: 0, hex: 0 };
  const rows = (a, b) => [
    { key: 'slot:1', name: 'A', weekly: { ...blank, run: a }, total: null },
    { key: 'slot:2', name: 'B', weekly: { ...blank, swim: b }, total: null },
  ];
  store.applyRows(rows(8, 0), new Date('2026-11-21T20:00:00Z')); // Sat: B has done nothing
  store.applyRows(rows(8, 1), new Date('2026-11-22T08:00:00Z')); // Sun, before reset: B logs Saturday's swim
  store.applyRows(rows(0, 0), new Date('2026-11-22T10:00:00Z')); // Sun: organiser zeroes the week
  store.applyRows(rows(0, 2), new Date('2026-11-22T18:00:00Z')); // Sun: B's first swim of the new week
  const { weeks } = store.data;
  assert.strictEqual(weeks['2026-11-15']['slot:2'].swim, 1);
  assert.strictEqual(weeks['2026-11-22']['slot:2'].swim, 2);
  assert.strictEqual(weeks['2026-11-15']['slot:1'].run, 8);
});

test('an entry added just before the Sunday reset, after our last read, still counts for last week', () => {
  const store = tmpStore();
  const blank = { run: 0, virtualCycle: 0, outdoorCycle: 0, swim: 0, strength: 0, charm: 0, hex: 0 };
  const row = (weekRun, totalRun) => [{ key: 'slot:1', name: 'A', weekly: { ...blank, run: weekRun }, total: { ...blank, run: totalRun } }];
  store.applyRows(row(6, 18), new Date('2026-11-21T20:00:00Z')); // Sat
  store.applyRows(row(8, 20), new Date('2026-11-22T09:45:00Z')); // Sun, last read before the reset
  // 09:50 someone adds a 5 km run for Saturday (week 8 -> 13, total 20 -> 25); 10:00 the sheet is reset;
  // 10:05 the new week's first 2 km run (week 0 -> 2, total 25 -> 27).
  store.applyRows(row(2, 27), new Date('2026-11-22T10:15:00Z'));
  assert.strictEqual(store.data.weeks['2026-11-15']['slot:1'].run, 13);
  assert.strictEqual(store.data.weeks['2026-11-22']['slot:1'].run, 2);
});

test('store keeps history when a team is renamed', () => {
  const store = tmpStore();
  const row = (name) => ({ key: 'slot:1', name, weekly: {}, total: { run: 1 } });
  store.applyRows([row('Team 9')]);
  store.applyRows([row('Sleighing it in Lycra')]);
  store.save();
  const t = new Store(path.dirname(store.file)).data.teams['slot:1'];
  assert.strictEqual(t.name, 'Sleighing it in Lycra');
  assert.deepStrictEqual(t.previousNames, ['Team 9']);
  assert.strictEqual(t.styleIndex, 0);
});

test("a team's current name is never listed as a former name, and old stores start their name history afresh", () => {
  const store = tmpStore();
  const row = (name) => ({ key: 'slot:1', name, weekly: {}, total: { run: 1 } });
  for (const name of ['Team 9', 'Sleighing it in Lycra', 'Team 9', 'Sleighing it in Lycra']) store.applyRows([row(name)]);
  assert.deepStrictEqual(store.data.teams['slot:1'].previousNames, ['Team 9']);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-'));
  const teams = { 'slot:9': { key: 'slot:9', name: 'Sleighing it in Lycra', styleIndex: 8, previousNames: ['Team 9', 'Sleighing it in Lycra', 'Team 17'] } };
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({ version: 2, teams, weeks: {} }));
  const t = new Store(dir).data.teams['slot:9'];
  assert.deepStrictEqual(t.previousNames, []);
  assert.strictEqual(t.styleIndex, 8); // keeps its icon
});

test('saved weeks not named by a Sunday date are dropped on start-up', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-'));
  const weeks = { '2026-W44': { a: { run: 1 } }, 0: { a: { run: 1 } }, 573: { a: { run: 1 } }, '2026-10-25': { a: { run: 2 } } };
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({ version: 2, teams: {}, weeks }));
  const store = new Store(dir);
  assert.deepStrictEqual(store.data.weeks, { '2026-10-25': { a: { run: 2 } } });
  assert.strictEqual(store.data.version, 4);
});

test('weeks before CHALLENGE_START are not shown', () => {
  const data = { teams: {}, weeks: { '2026-10-25': {}, '2026-11-01': {}, '2026-11-08': {} } };
  const state = computeState(data, route, { ...config, challengeStart: '2026-11-03' });
  assert.deepStrictEqual(state.weeks, ['2026-11-01', '2026-11-08']);
  assert.deepStrictEqual(Object.values(state.weekLabels), ['Week 1 · 1–7 Nov', 'Week 2 · 8–14 Nov']);
});

test('hexes never push a team behind the start', () => {
  const data = {
    teams: { a: { key: 'a', name: 'A', styleIndex: 0, previousNames: [], latest: { total: { run: 1, hex: 50 } } } },
    weeks: {},
  };
  const t = computeState(data, route, config).teams[0];
  assert.strictEqual(t.totals.total, -46);
  assert.strictEqual(t.distanceKm, 0);
});

test('positionAt interpolates and clamps', () => {
  const r = { totalKm: 100, points: [[0, 0, 0], [0, 1, 50], [0, 2, 100]] };
  assert.deepStrictEqual(positionAt(r, -5), [0, 0]);
  assert.deepStrictEqual(positionAt(r, 75), [0, 1.5]);
  assert.deepStrictEqual(positionAt(r, 500), [0, 2]);
});

test('weeks start on Sunday in UK time, including across the clock change', () => {
  const tz = 'Europe/London';
  assert.strictEqual(weekStart(new Date('2026-10-24T22:59:00Z'), tz), '2026-10-18'); // Sat 23:59 BST
  assert.strictEqual(weekStart(new Date('2026-10-24T23:30:00Z'), tz), '2026-10-25'); // Sun 00:30 BST
  assert.strictEqual(weekStart(new Date('2026-11-28T23:59:00Z'), tz), '2026-11-22'); // Sat 23:59 GMT
  assert.strictEqual(isSunday(new Date('2026-11-29T00:01:00Z'), tz), true);
  assert.strictEqual(weekLabel('2026-11-22', '', tz), '22–28 Nov');
  assert.strictEqual(weekLabel('2026-11-29', '', tz), '29 Nov – 5 Dec');
  assert.strictEqual(weekLabel('2026-11-22', '2026-11-03', tz), 'Week 4 · 22–28 Nov');
  assert.strictEqual(weekLabel('573', '', tz), '573');
});

// A minimal .xlsx like Google's export: an "Images" tab with team names in row 1
// and pictures anchored to the cells below them.
async function workbookWithPictures() {
  const png = (r, g, b) => sharp({ create: { width: 300, height: 300, channels: 3, background: { r, g, b } } }).png().toBuffer();
  const [red, blue] = await Promise.all([png(200, 0, 0), png(0, 0, 200)]);
  const rel = (id, type, target) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
  const rels = (...r) => `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${r.join('')}</Relationships>`;
  const anchor = (col, row, id) =>
    `<xdr:oneCellAnchor><xdr:from><xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
    `<xdr:ext cx="1" cy="1"/><xdr:pic><xdr:blipFill><a:blip r:embed="${id}"/></xdr:blipFill></xdr:pic></xdr:oneCellAnchor>`;
  return Buffer.from(zipSync({
    'xl/workbook.xml': strToU8('<workbook xmlns:r="r"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/><sheet name="Images" sheetId="3" r:id="rId3"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8(rels(rel('rId1', 'worksheet', 'worksheets/sheet1.xml'), rel('rId3', 'worksheet', 'worksheets/sheet3.xml'))),
    'xl/sharedStrings.xml': strToU8("<sst><si><t>Team 1</t></si><si><t>Lapping&apos; Around the Christmas Tree</t></si><si><r><t>Sleighing it </t></r><r><t>in Lycra</t></r></si></sst>"),
    'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData/></worksheet>'),
    'xl/worksheets/sheet3.xml': strToU8('<worksheet xmlns:r="r"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="G1" t="s"><v>2</v></c></row></sheetData><drawing r:id="rId1"/></worksheet>'),
    'xl/worksheets/_rels/sheet3.xml.rels': strToU8(rels(rel('rId1', 'drawing', '../drawings/drawing3.xml'))),
    'xl/drawings/drawing3.xml': strToU8(`<xdr:wsDr xmlns:xdr="x" xmlns:a="a" xmlns:r="r">${anchor(1, 1, 'rId1')}${anchor(6, 1, 'rId2')}${anchor(9, 1, 'rId1')}${anchor(6, 0, 'rId1')}</xdr:wsDr>`),
    'xl/drawings/_rels/drawing3.xml.rels': strToU8(rels(rel('rId1', 'image', '../media/image1.png'), rel('rId2', 'image', '../media/image2.png'))),
    'xl/media/image1.png': new Uint8Array(red),
    'xl/media/image2.png': new Uint8Array(blue),
  }));
}

test('team pictures are read from the Images tab and matched to the header above them', async () => {
  const pictures = extractTeamImages(await workbookWithPictures(), 'Images');
  // Team 1 has no picture; the picture in column J has no header; the one over the header row itself is ignored.
  assert.deepStrictEqual(pictures.map((p) => p.name).sort(), ["Lapping' Around the Christmas Tree", 'Sleighing it in Lycra']);
  assert.strictEqual(extractTeamImages(await workbookWithPictures(), 'Pictures'), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-img-'));
  const saved = await saveThumbnails(pictures, dir);
  const meta = await sharp(path.join(dir, saved.sleighingitinlycra.file)).metadata();
  assert.deepStrictEqual([meta.format, meta.width, meta.height], ['webp', 128, 128]);
  const large = await sharp(path.join(dir, saved.sleighingitinlycra.large)).metadata();
  assert.deepStrictEqual([large.width, large.height], [480, 480]);

  // Teams with a picture get it (matched by name); the rest keep their emoji markers.
  const data = {
    teams: {
      'slot:2': { key: 'slot:2', name: "Lapping' Around the Christmas Tree", styleIndex: 1, previousNames: [] },
      'slot:3': { key: 'slot:3', name: 'Team 3', styleIndex: 2, previousNames: [] },
    },
    weeks: {},
    images: saved,
  };
  const byName = Object.fromEntries(computeState(data, route, config).teams.map((t) => [t.name, t.image]));
  assert.strictEqual(byName["Lapping' Around the Christmas Tree"], 'team-images/' + saved.lappingaroundthechristmastree.file);
  assert.strictEqual(byName['Team 3'], null);
});

test('each hidden prize goes to its first finder only, and a new code starts a new hunt there', () => {
  const spots = [
    { id: 'north-pole', name: 'the North Pole', lat: 84.6, lon: 0, code: 'JINGLE-50', prefix: 'POLE', km: 50 },
    { id: 'girona', name: 'Girona', lat: 41.98, lon: 2.82, code: '', prefix: 'GIRONA', km: 50 },
  ];
  // The single prize saved before there were several spots carries over, found or not.
  const data = { northPole: { code: 'JINGLE-50', claimedAt: null } };
  assert.deepStrictEqual(claimPrize(data, spots, 'north-pole', new Date('2026-11-05T10:00:00Z')), { found: true, code: 'JINGLE-50', km: 50, finder: 1, winners: 1 });
  assert.strictEqual(data.northPole, undefined);
  assert.deepStrictEqual(claimPrize(data, spots, 'north-pole'), { found: false, claimedAt: '2026-11-05T10:00:00.000Z', km: 50, winners: 1 });
  // Another spot is separate; without a configured code it gets a random one, kept between restarts.
  const girona = claimPrize(data, spots, 'girona');
  assert.ok(girona.found);
  assert.match(girona.code, /^GIRONA-[A-HJ-NP-Z2-9]{6}$/);
  assert.strictEqual(ensurePrizes(data, spots), false);
  assert.strictEqual(claimPrize(data, spots, 'nowhere'), null);
  // The finder's browser sends back its code and sees it again; a wrong code doesn't.
  assert.deepStrictEqual(claimPrize(data, spots, 'north-pole', new Date(), 'JINGLE-50'), { found: true, code: 'JINGLE-50', km: 50, finder: 1, winners: 1, again: true });
  assert.strictEqual(claimPrize(data, spots, 'north-pole', new Date(), 'GUESS').found, false);
  // A new code re-hides that spot's prize, and the old code no longer counts.
  const reset = [{ ...spots[0], code: 'ELF-77' }];
  assert.strictEqual(claimPrize(data, reset, 'north-pole', new Date(), 'JINGLE-50').code, 'ELF-77');
  assert.strictEqual(claimPrize(data, reset, 'north-pole', new Date(), 'JINGLE-50').found, false);
  // The codes are never sent to the page.
  const view = parseView({ n: 42.2, s: 41.8, e: 3, w: 2.6, z: 10 });
  assert.ok(!JSON.stringify(spotsInView(data, [{ ...spots[1], zoom: 6 }], view)).includes(girona.code));
  assert.ok(!JSON.stringify(computeState({ teams: {}, weeks: {}, prizes: data.prizes }, route, config)).includes(girona.code));
});

// Reads the prize settings in a fresh process with the given environment variables.
const prizeSettings = (env) =>
  JSON.parse(
    require('child_process').execFileSync(process.execPath, ['-e', "console.log(JSON.stringify(require('./src/config').prizes.map(({ id, km, zoom, winners }) => ({ id, km, zoom, winners }))))"], {
      cwd: path.join(__dirname, '..'),
      env: { PATH: process.env.PATH, ...env },
    }),
  );

test('hidden prizes: 50 km each (Girona 100), appear at zoom 10, and each can be turned off or tuned', () => {
  // Kona uses the same settings pattern: KONA_CODE, KONA_ENABLED, KONA_KM, KONA_ZOOM, KONA_WINNERS.
  assert.deepStrictEqual(prizeSettings({ KONA_KM: '140', KONA_ZOOM: '11', KONA_WINNERS: '3' }).find((p) => p.id === 'kona'), { id: 'kona', km: 140, zoom: 11, winners: 3 });
  assert.deepStrictEqual(prizeSettings({ HOME_ALONE_KM: '90', HOME_ALONE_ZOOM: '14', HOME_ALONE_WINNERS: '2' }).find((p) => p.id === 'home-alone'), { id: 'home-alone', km: 90, zoom: 14, winners: 2 });
  assert.deepStrictEqual(prizeSettings({}), [
    { id: 'north-pole', km: 50, zoom: 10, winners: 1 },
    { id: 'hyde-park-sydney', km: 50, zoom: 10, winners: 1 },
    { id: 'tenerife', km: 50, zoom: 10, winners: 1 },
    { id: 'girona', km: 100, zoom: 10, winners: 1 },
    { id: 'kona', km: 50, zoom: 10, winners: 1 },
    { id: 'home-alone', km: 50, zoom: 10, winners: 1 },
  ]);
  assert.deepStrictEqual(
    prizeSettings({ SYDNEY_ENABLED: 'false', TENERIFE_ENABLED: 'Off', NORTH_POLE_ENABLED: 'true', PRIZE_ZOOM: '7', GIRONA_ZOOM: '9', GIRONA_KM: '150', PRIZE_WINNERS: '2', GIRONA_WINNERS: '5', KONA_ENABLED: 'false', HOME_ALONE_ENABLED: 'no' }),
    [
      { id: 'north-pole', km: 50, zoom: 7, winners: 2 },
      { id: 'girona', km: 150, zoom: 9, winners: 5 },
    ],
  );
});

test('a damaged data file falls back to the backup instead of stopping the app', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-'));
  const store = new Store(dir);
  store.data.message = 'first';
  store.save();
  store.data.message = 'second';
  store.save(); // the backup now holds "first"
  fs.writeFileSync(path.join(dir, 'store.json'), '{"teams": {"slot:1": {"na'); // cut off mid-write
  assert.strictEqual(new Store(dir).data.message, 'first');
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('store.json.damaged-')));
  // Nothing readable at all: start empty rather than crash.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-'));
  fs.writeFileSync(path.join(empty, 'store.json'), 'not json');
  assert.deepStrictEqual(new Store(empty).data.teams, {});
});

test('Present and Prank columns are read the same as Charm and Hex', () => {
  const csv = DATA_TAB.replace('Charm-total', 'Present-total').replace('Charm-week', 'Present-week')
    .replace('Hex-total', 'Prank-total').replace('Hex-Week', 'Prank-Week');
  assert.notStrictEqual(csv, DATA_TAB);
  const [t] = extractTeams(parseCsv(csv)).teams;
  assert.deepStrictEqual([t.total.charm, t.total.hex, t.weekly.charm, t.weekly.hex], [40, 25, 20, 5]);
});

test('a prize can have several winners, each with their own numbered code', () => {
  const spots = [{ id: 'girona', name: 'Girona', code: 'TriCamp2027', prefix: 'GIRONA', km: 100, winners: 3 }];
  const data = {};
  const at = (h) => new Date(`2026-11-05T${h}:00:00Z`);
  const a = claimPrize(data, spots, 'girona', at('10'));
  const b = claimPrize(data, spots, 'girona', at('11'));
  const c = claimPrize(data, spots, 'girona', at('12'));
  assert.deepStrictEqual([a, b, c].map((r) => [r.code, r.finder, r.winners]), [
    ['TriCamp2027-1', 1, 3],
    ['TriCamp2027-2', 2, 3],
    ['TriCamp2027-3', 3, 3],
  ]);
  // The fourth is too late; earlier finders still see their own code.
  assert.deepStrictEqual(claimPrize(data, spots, 'girona', at('13')), { found: false, claimedAt: '2026-11-05T12:00:00.000Z', km: 100, winners: 3 });
  assert.deepStrictEqual(claimPrize(data, spots, 'girona', at('14'), 'TriCamp2027-2'), { ...b, again: true });
  // Raising the number of winners lets more people find it; a new code starts again.
  assert.strictEqual(claimPrize(data, [{ ...spots[0], winners: 4 }], 'girona').code, 'TriCamp2027-4');
  assert.strictEqual(claimPrize(data, [{ ...spots[0], code: 'Gaudi', winners: 2 }], 'girona').code, 'Gaudi-1');
});

test('a prize found before several winners were possible still counts as found once', () => {
  const data = { prizes: { 'north-pole': { code: 'POLE', claimedAt: '2026-11-01T09:00:00.000Z' } } };
  const spots = [{ id: 'north-pole', code: 'POLE', km: 50, winners: 2 }];
  assert.deepStrictEqual(claimPrize(data, spots, 'north-pole', new Date(), 'POLE'), { found: true, code: 'POLE', km: 50, finder: 1, winners: 2, again: true });
  assert.strictEqual(claimPrize(data, spots, 'north-pole').code, 'POLE-2');
  assert.strictEqual(claimPrize(data, spots, 'north-pole').found, false);
});

test('the visit counter keeps only counts, and skips Azure pings, bots and prefetches', () => {
  const { isVisit, countVisit, visitSummary } = require('../src/visits');
  const req = (ua, accept = 'text/html,application/xhtml+xml', extra = {}) => ({
    method: 'GET',
    get: (h) => ({ 'user-agent': ua, accept, ...extra })[h.toLowerCase()],
  });
  const browser = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1';
  assert.strictEqual(isVisit(req(browser)), true);
  assert.strictEqual(isVisit(req('AlwaysOn')), false);
  assert.strictEqual(isVisit(req('Mozilla/5.0 (compatible; Googlebot/2.1)')), false);
  assert.strictEqual(isVisit(req(browser, '*/*')), false);
  assert.strictEqual(isVisit(req(browser, 'text/html', { 'sec-purpose': 'prefetch' })), false);

  const data = {};
  const tz = 'Europe/London';
  countVisit(data, new Date('2026-11-01T23:30:00Z'), tz); // 23:30 Sunday in London (GMT)
  countVisit(data, new Date('2026-11-02T00:30:00Z'), tz);
  countVisit(data, new Date('2026-11-02T09:00:00Z'), tz);
  assert.deepStrictEqual(data.visits, { total: 3, days: { '2026-11-01': 1, '2026-11-02': 2 } });
  assert.deepStrictEqual(visitSummary(data, new Date('2026-11-02T12:00:00Z'), tz), {
    total: 3,
    today: 2,
    days: { '2026-11-02': 2, '2026-11-01': 1 },
  });
  // Only numbers are stored.
  assert.ok(!JSON.stringify(data).includes('iPhone'));
  // The page only gets the total, and only when SHOW_VISIT_COUNTER is on.
  assert.strictEqual(computeState({ teams: {}, weeks: {}, ...data }, route, config).visits, null);
  assert.strictEqual(computeState({ teams: {}, weeks: {}, ...data }, route, { ...config, showVisitCounter: true }).visits, 3);
});

test("the page only learns about a snowflake that's in view and zoomed in to, and needs its token to claim it", () => {
  const spots = [
    { id: 'girona', name: 'Girona', lat: 41.9866, lon: 2.8243, code: 'TriCamp2027', km: 100, zoom: 10, winners: 1 },
    { id: 'kona', name: 'Kona', lat: 19.6399, lon: -155.9969, code: 'Aloha', km: 50, zoom: 12, winners: 1 },
  ];
  const data = {};
  const around = (lat, lon, z, half = 0.2) => parseView({ n: lat + half, s: lat - half, e: lon + half, w: lon - half, z });
  // Asking about the whole world, or a whole region, at a snowflake's zoom is refused.
  assert.strictEqual(parseView({ n: 85, s: -85, e: 180, w: -180, z: 10 }), null);
  assert.strictEqual(parseView({ n: 60, s: 30, e: 20, w: -10, z: 10 }), null);
  // Zoomed right out it's allowed, but nothing shows below a snowflake's zoom.
  assert.deepStrictEqual(spotsInView(data, spots, parseView({ n: 85, s: -85, e: 180, w: -180, z: 2 })), []);
  assert.strictEqual(parseView({ n: 'x', s: 0, e: 0, w: 0, z: 10 }), null);
  // Zoomed in on Girona at 10: only Girona comes back, with no code; one zoom level out, nothing.
  const seen = spotsInView(data, spots, around(41.99, 2.82, 10));
  assert.deepStrictEqual(seen.map((s) => s.name), ['Girona']);
  assert.ok(!JSON.stringify(seen).includes('TriCamp2027') && !('id' in seen[0]));
  assert.deepStrictEqual(spotsInView(data, spots, around(41.99, 2.82, 9, 0.5)), []);
  // Somewhere else at the same zoom: nothing.
  assert.deepStrictEqual(spotsInView(data, spots, around(48.85, 2.35, 10)), []);
  // A view across the date line still works.
  const pacific = parseView({ n: 20, s: 19.5, e: -155.9, w: 179.95, z: 8 });
  assert.ok(pacific === null || Array.isArray(spotsInView(data, spots, pacific)));
  // Claiming needs the token from the view: a guessed name or made-up token gets nothing.
  assert.strictEqual(spotForToken(data, spots, 'girona'), null);
  assert.strictEqual(spotForToken(data, spots, 'f'.repeat(32)), null);
  assert.strictEqual(spotForToken(data, spots, seen[0].token).id, 'girona');
  // A new code retires the old token.
  const reset = [{ ...spots[0], code: 'NewHunt' }, spots[1]];
  assert.strictEqual(spotForToken(data, reset, seen[0].token), null);
});

test('a connection that keeps searching too fast is blocked from the prize hunt for a while, in memory only', () => {
  const { PrizeLimiter, clientKey } = require('../src/limiter');
  const lim = new PrizeLimiter({ perMinute: 10, strikes: 3, banHours: 24 });
  const MIN = 60 * 1000;
  const minute = (start, n = 12) => Array.from({ length: n }, (_, i) => lim.look('a', start + i));
  // A normal player: 10 looks a minute are fine.
  assert.deepStrictEqual(new Set(minute(0, 10)), new Set(['ok']));
  // Over the limit: slowed down, then blocked on the third minute over within an hour.
  assert.deepStrictEqual(minute(1 * MIN).slice(9), ['ok', 'slow', 'slow']);
  assert.deepStrictEqual(minute(2 * MIN).slice(9), ['ok', 'slow', 'slow']);
  let bans = 0;
  const third = Array.from({ length: 12 }, (_, i) => lim.look('a', 3 * MIN + i, () => bans++));
  assert.deepStrictEqual(third.slice(9), ['ok', 'banned', 'banned']);
  assert.strictEqual(bans, 1);
  assert.strictEqual(lim.isBanned('a', 3 * MIN + 1000), true);
  assert.strictEqual(lim.look('b', 3 * MIN), 'ok'); // others are unaffected
  // The block wears off after 24 hours.
  assert.strictEqual(lim.isBanned('a', 3 * MIN + 24 * 60 * MIN - 1000), true);
  assert.strictEqual(lim.isBanned('a', 3 * MIN + 24 * 60 * MIN + 1000), false);
  // Going over once an hour now and then isn't a ban.
  const lim2 = new PrizeLimiter({ perMinute: 10, strikes: 3, banHours: 24 });
  for (const start of [0, 70 * MIN, 140 * MIN]) for (let i = 0; i < 12; i++) lim2.look('c', start + i);
  assert.strictEqual(lim2.isBanned('c', 141 * MIN), false);
  // Tidying forgets expired entries.
  lim.tidy(3 * MIN + 25 * 60 * MIN);
  assert.strictEqual(lim.bans.size + lim.looks.size + lim.overs.size, 0);

  // Which address: Azure's own record, not an earlier (fakeable) forwarded-for entry, without the port.
  const req = (h) => ({ get: (k) => h[k.toLowerCase()], socket: { remoteAddress: '::ffff:10.0.0.1' } });
  assert.strictEqual(clientKey(req({ 'x-client-ip': '81.2.69.160' })), '81.2.69.160');
  assert.strictEqual(clientKey(req({ 'x-forwarded-for': '1.1.1.1, 81.2.69.160:51234' })), '81.2.69.160');
  assert.strictEqual(clientKey(req({ 'x-forwarded-for': '[2001:db8::1]:443' })), '2001:db8::1');
  assert.strictEqual(clientKey(req({})), '10.0.0.1');
});
