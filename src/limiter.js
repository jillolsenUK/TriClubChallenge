// Slows down and blocks scripted searching of the prize hunt.
//
// Each connection may look at the map for prizes `perMinute` times a minute.
// A connection that keeps going over that (`strikes` times within an hour) is
// almost certainly a script, and is blocked from the prize hunt (not the rest of
// the site) for `banHours`. Everything here is held in memory only: never saved,
// never logged, and gone when it expires or the app restarts.

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// Who's asking. Azure puts the real address in X-Client-IP and adds it as the
// last entry of X-Forwarded-For (anything earlier in that header can be faked by
// the caller). The port is dropped, or every request would look new.
function clientKey(req) {
  const fromAzure = req.get('x-client-ip');
  const forwarded = String(req.get('x-forwarded-for') || '').split(',').map((s) => s.trim()).filter(Boolean);
  let ip = String(fromAzure || forwarded[forwarded.length - 1] || req.socket?.remoteAddress || '').trim();
  if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) ip = ip.replace(/:\d+$/, ''); // IPv4 with port
  const v6 = ip.match(/^\[(.+)\](?::\d+)?$/); // [IPv6]:port
  if (v6) ip = v6[1];
  return ip.replace(/^::ffff:/, '');
}

class PrizeLimiter {
  constructor({ perMinute = 10, strikes = 3, banHours = 24 } = {}) {
    Object.assign(this, { perMinute, strikes, banMs: banHours * HOUR });
    this.looks = new Map(); // key -> { n, until }
    this.overs = new Map(); // key -> [times it went over the limit, within the last hour]
    this.bans = new Map(); // key -> banned until
  }

  isBanned(key, now = Date.now()) {
    const until = this.bans.get(key);
    if (until && until > now) return true;
    if (until) this.bans.delete(key);
    return false;
  }

  // 'ok', 'slow' (over the limit this minute) or 'banned'. `onBan` is told when a
  // connection is newly blocked (without saying which).
  look(key, now = Date.now(), onBan = () => {}) {
    if (this.isBanned(key, now)) return 'banned';
    let l = this.looks.get(key);
    if (!l || l.until <= now) this.looks.set(key, (l = { n: 0, until: now + MINUTE }));
    l.n += 1;
    if (l.n <= this.perMinute) return 'ok';
    if (l.n === this.perMinute + 1) {
      const overs = (this.overs.get(key) || []).filter((t) => t > now - HOUR);
      overs.push(now);
      this.overs.set(key, overs);
      if (overs.length >= this.strikes) {
        this.bans.set(key, now + this.banMs);
        this.overs.delete(key);
        onBan();
        return 'banned';
      }
    }
    return 'slow';
  }

  // Drop anything expired, so memory doesn't grow.
  tidy(now = Date.now()) {
    for (const [k, l] of this.looks) if (l.until <= now) this.looks.delete(k);
    for (const [k, t] of this.overs) {
      const recent = t.filter((x) => x > now - HOUR);
      recent.length ? this.overs.set(k, recent) : this.overs.delete(k);
    }
    for (const [k, until] of this.bans) if (until <= now) this.bans.delete(k);
  }
}

module.exports = { PrizeLimiter, clientKey };
