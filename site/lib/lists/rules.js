// The wish list rules: what each person may see, and every change they may make.
//
// THE PROMISE: a list's owner never learns what was bought for them, who bought it,
// what anyone chipped in, or what secret ideas others added. That is enforced HERE,
// on the server, by leaving those things out of what the owner's browser receives.
// Hiding them in the page would not be enough, since anyone can read a page's data.
//
// How a person relates to a list (`rel`):
//   own     it is their list                        -> sees and edits items, never purchases
//   manage  they keep a kid's list, purchases hidden -> same as own
//   parent  they keep a kid's list, purchases shown  -> edits items AND shops it
//   shop    anyone else                             -> shops it, adds secret ideas
//
// WHO CAN SIGN IN: only people the admin adds with an email (People page). Any grown-up who
// signs in may also add a list for their own child (saveKid). A child has no email, so
// that never lets anyone new sign in; the parent keeps the list for them.
import { randomUUID, randomInt } from 'node:crypto';
import { siteInfo } from './site.js';
import { localCheck, forPage } from './linkcheck.js';

export const LIMITS = { people: 80, itemsPerList: 250, ideasPerList: 100, items: 5000, title: 200, note: 400, about: 600, name: 40, kidsPerParent: 12, draws: 30, requests: 25, branches: 10 };
const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;
const DAY = 864e5;
const KEEP_DONE_DAYS = 120;        // finished items and given gifts are kept this long, then pruned
const SHOW_GIVEN_DAYS = 90;        // "My shopping" shows given gifts for this long
const HOUR = 3600e3;
const NOTE_MAIL_PER_DAY = 60;      // emails about going in together, for the whole wish list, a day
const KEEP_HISTORY = 500;          // gifts kept in each giver's history

export class OpError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

export const newId = () => randomUUID().replace(/-/g, '').slice(0, 16);

// ---------------------------------------------------------------- input cleaning

const oneLine = (v, max) => (typeof v === 'string'
  ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
const multiLine = (v, max) => (typeof v === 'string'
  ? v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n').trim().slice(0, max) : '');
export const normEmail = v => (typeof v === 'string' ? v.trim().toLowerCase().slice(0, 254) : '');
const isId = v => typeof v === 'string' && ID_RE.test(v);

// A link is optional (write-ins have none). Without a scheme, https is assumed.
export function cleanUrl(v) {
  let s = typeof v === 'string' ? v.trim() : '';
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (!u.hostname.includes('.') || u.username || u.password) return null;
    const out = u.toString();
    return out.length <= 2000 ? out : null;
  } catch { return null; }
}

// A photo is either one uploaded here ("photo:<id>") or an https address. Plain http
// addresses are upgraded, since the page is https and would block them.
export function cleanImage(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return '';
  if (/^photo:[a-f0-9]{16,40}$/.test(s)) return s;
  const u = cleanUrl(s.replace(/^http:/i, 'https:'));
  return u && u.startsWith('https://') ? u : '';
}

// "$1,299.99", "1299.99", "USD 45" -> cents. Anything unreadable is "no price".
export function parsePrice(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v * 100) : null;
  if (typeof v !== 'string') return null;
  const m = v.replace(/[,\s]/g, '').match(/\d+(?:\.\d{1,2})?/);
  if (!m) return null;
  const cents = Math.round(parseFloat(m[0]) * 100);
  return cents > 0 && cents < 10_000_000 ? cents : null;
}

export function storeOf(url) {
  if (!url) return '';
  try { return new URL(url).hostname.replace(/^www\./, '').slice(0, 60); } catch { return ''; }
}

const qtyOf = v => Math.min(20, Math.max(1, Number.parseInt(v, 10) || 1));

// ---------------------------------------------------------------- gift timing

// Anything still marked "bought" counts as given once Christmas is over: midnight
// Central time on December 26 (06:00 UTC; Chicago is on standard time in December).
const CENTRAL = 6 * 3600e3;
export function autoGivenAt(boughtAt) {
  const y = new Date(boughtAt - CENTRAL).getUTCFullYear();
  let cut = Date.UTC(y, 11, 26) + CENTRAL;
  if (cut <= boughtAt) cut = Date.UTC(y + 1, 11, 26) + CENTRAL;
  return cut;
}
export const isGiven = (b, now) => Boolean(b.givenAt) || now >= autoGivenAt(b.at);
const givenTime = (b, now) => b.givenAt || (now >= autoGivenAt(b.at) ? autoGivenAt(b.at) : null);

// ---------------------------------------------------------------- relations

export function relation(state, me, ownerId) {
  if (ownerId === me.id) return 'own';
  const owner = state.people.find(p => p.id === ownerId);
  if (owner && Array.isArray(owner.managers) && owner.managers.includes(me.id)) {
    return owner.parentsSee ? 'parent' : 'manage';
  }
  return 'shop';
}
export const hidesPurchases = rel => rel === 'own' || rel === 'manage';
const keepsList = rel => rel !== 'shop';

// Who may change or remove a gift: whoever added a secret idea (or the admin, once that person
// is gone, so it is not stuck), and the owner or a kid's parents for everything else.
export function mayChangeItem(state, me, it) {
  if (!it.secret) return keepsList(relation(state, me, it.ownerId));
  return it.addedBy === me.id || Boolean(me.admin && !state.people.some(p => p.id === it.addedBy));
}

// ---------------------------------------------------------------- who can see a list
// A person may limit who sees their list (`audience`: the grown-ups who may, or null for
// everyone). Parents set it for a kid's list. Some people always see a list: its owner, the
// parents who keep it, the admin, and anyone who drew that person in a name draw.

// The people this person (or a kid they keep) drew in a name draw that has been drawn.
export function drawnFor(state, me) {
  const out = new Set();
  const mine = new Set([me.id, ...state.people.filter(p => !p.email && (p.managers || []).includes(me.id)).map(p => p.id)]);
  for (const d of state.draws || []) {
    if (!d.pairs) continue;
    for (const [giver, receiver] of Object.entries(d.pairs)) if (mine.has(giver)) out.add(receiver);
  }
  return out;
}

// One gift can be limited further (`audience` on the item). Who always sees a limited gift:
// the person who added it, the list's owner and a kid's parents (for their own gifts, never a
// secret idea), and anyone who already bought it or chipped in. The admin is no exception
// (Steve, 2026-11-12: a surprise for the admin must stay a surprise), except for a gift whose
// author was removed, so it is never stuck where nobody can change or remove it.
export function seesItem(state, me, it, drawn = drawnFor(state, me)) {
  if (!canSee(state, me, it.ownerId, drawn)) return false;
  if (!Array.isArray(it.audience) || it.addedBy === me.id || it.audience.includes(me.id)) return true;
  if (!it.secret && keepsList(relation(state, me, it.ownerId))) return true;
  if (me.admin && !state.people.some(p => p.id === it.addedBy)) return true;
  return state.buys.some(b => b.itemId === it.id && b.buyerId === me.id) || state.chips.some(c => c.itemId === it.id && c.personId === me.id);
}

export function canSee(state, me, ownerId, drawn = drawnFor(state, me)) {
  if (ownerId === me.id || me.admin) return true;
  const owner = state.people.find(p => p.id === ownerId);
  if (!owner) return false;
  if ((owner.managers || []).includes(me.id)) return true;
  const open = !Array.isArray(owner.audience) || owner.audience.includes(me.id);
  // Someone on a branch sees only the lists the branch shares (and their own kids, above).
  if (me.branch) return (open && branchShares(state, branchOf(state, me), ownerId)) || drawn.has(ownerId);
  // A branch's own people are seen by the branch's admins only (and the top admin, above).
  if (owner.branch) return (open && runsBranch(branchOf(state, owner), me)) || drawn.has(ownerId);
  return open || drawn.has(ownerId);
}

// ---------------------------------------------------------------- branches
// A branch is a separate circle inside the wish list, like Smith Friends and Family. Its
// admins (grown-ups from the main family) add and remove its people. Its people see only the
// lists the branch shares: its admins, the kids its admins keep, and any other lists chosen
// (`shared`), plus lists for their own kids. The main family never sees a branch's people.
// The top admin sees everything. Someone asks to join a branch from its own sign-in link
// (/lists?join=<key>), and that request goes to the branch's admins.
//
// state.branches: [{ id, name, key, admins: [personId], shared: [personId], createdAt }]
// person.branch / request.branch: the branch id, for people and requests that belong to one.

export const branchOf = (state, p) => (p && p.branch ? (state.branches || []).find(b => b.id === p.branch) || null : null);
export const runsBranch = (b, me) => Boolean(b && me && b.admins.includes(me.id));
export const branchesRunBy = (state, me) => (state.branches || []).filter(b => runsBranch(b, me));

// Every list a branch shares with its people.
export function branchLists(state, b) {
  if (!b) return new Set();
  const out = new Set([...b.admins, ...(b.shared || [])]);
  for (const k of state.people) if (!k.email && (k.managers || []).some(id => b.admins.includes(id))) out.add(k.id);
  return out;
}
const branchShares = (state, b, ownerId) => branchLists(state, b).has(ownerId);

// Whether `me` knows this person is on the wish list at all, for the names offered when
// choosing who sees a list or who to ask. A branch's people know only the branch's shared
// lists and admins; the main family does not know a branch's people.
export function knows(state, me, p) {
  if (me.admin || p.id === me.id) return true;
  if (me.branch) { const b = branchOf(state, me); return Boolean(b) && (b.admins.includes(p.id) || branchShares(state, b, p.id)); }
  if (p.branch) return runsBranch(branchOf(state, p), me);
  return true;
}

// What a changed gift said before, field by field, for the people who already bought it.
function wasOf(it, left) {
  const b = it.before;
  if (!b) return null;
  const out = {};
  if (b.title !== it.title) out.title = b.title;
  if ((b.note || '') !== (it.note || '')) out.note = b.note || '';
  if ((b.priceCents ?? null) !== (it.priceCents ?? null)) out.priceCents = b.priceCents ?? null;
  if (b.qty !== left) out.qty = b.qty;
  return Object.keys(out).length ? out : null;
}

// ---------------------------------------------------------------- going in together

// Who could go in on a gift: a grown-up who can see it and shops that list. Never the person it
// is for, and never parents kept from a kid's purchases.
export function canChipIn(state, p, it) {
  if (!p || !p.email || !seesItem(state, p, it)) return false;
  return !hidesPurchases(relation(state, p, it.ownerId));
}

// Was this person sent this kind of note about this gift within `within` ms?
const noted = (state, to, itemId, kind, now, within) =>
  (state.notes || []).some(n => n.to === to && n.itemId === itemId && n.kind === kind && now - n.at < within);

// The day's allowance of emails about going in together (Resend's free plan allows 100 a day).
function mailBudget(state, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  const m = state.settings && state.settings.noteMail;
  const n = m && m.d === day ? m.n : 0;
  if (n >= NOTE_MAIL_PER_DAY) return false;
  state.settings = { ...(state.settings || {}), noteMail: { d: day, n: n + 1 } };
  return true;
}

// The others going in on a gift are told when someone joins, changes their amount or drops out.
// At most one such email per person per gift an hour; the "New" mark in the app shows the rest.
function tellChippers(state, it, me, change, cents, now, outbox) {
  const told = [];
  for (const c of state.chips.filter(x => x.itemId === it.id && x.personId !== me.id)) {
    const p = state.people.find(x => x.id === c.personId);
    if (!p || p.chipMail === false || !canChipIn(state, p, it)) continue;
    if (noted(state, p.id, it.id, 'update', now, HOUR) || !mailBudget(state, now)) continue;
    state.notes.push({ to: p.id, itemId: it.id, kind: 'update', at: now });
    outbox.push({ kind: 'update', to: p.id, itemId: it.id, from: me.id, change, cents });
    told.push(p.name);
  }
  return told;
}

// ---------------------------------------------------------------- gift history
// A given gift outlives its item: when a given purchase is cleared away, a short record of it
// stays in the giver's history, so nobody gives the same thing twice.
function archive(state, buys, now) {
  state.history = state.history || [];
  for (const b of buys) {
    const at = givenTime(b, now);
    if (!at) continue;
    const it = state.items.find(i => i.id === b.itemId);
    if (!it || state.history.some(h => h.id === b.id)) continue;
    const owner = state.people.find(p => p.id === it.ownerId);
    state.history.push({ id: b.id, giverId: b.buyerId, ownerId: it.ownerId, ownerName: owner ? owner.name : '',
      title: it.title, store: it.store || '', priceCents: it.priceCents ?? null, qty: b.qty, at });
  }
  // Keep the newest KEEP_HISTORY for each giver.
  const count = new Map();
  state.history = [...state.history].sort((a, b) => b.at - a.at).filter(h => {
    const n = (count.get(h.giverId) || 0) + 1;
    count.set(h.giverId, n);
    return n <= KEEP_HISTORY;
  });
}

function itemTotals(state, item, now) {
  const buys = state.buys.filter(b => b.itemId === item.id);
  const given = buys.filter(b => isGiven(b, now));
  const open = buys.filter(b => !isGiven(b, now));
  const givenQty = given.reduce((n, b) => n + b.qty, 0);
  const openQty = open.reduce((n, b) => n + b.qty, 0);
  const left = Math.max(0, item.qty - givenQty);
  return { buys, open, openQty, left, need: Math.max(0, left - openQty) };
}

// ---------------------------------------------------------------- what a person sees

export function view(state, me, now = Date.now()) {
  const nameOf = id => state.people.find(p => p.id === id)?.name || 'Someone no longer on the list';
  const itemOf = id => state.items.find(i => i.id === id);

  const drawn = drawnFor(state, me);
  const sees = id => canSee(state, me, id, drawn);
  const mine = branchesRunBy(state, me);
  const audienceOf = p => (Array.isArray(p.audience) ? p.audience : null);

  // Only the lists this person may see. Everyone else stays out of the names entirely.
  const people = state.people.filter(p => sees(p.id)).map(p => {
    const rel = relation(state, me, p.id);
    const out = { id: p.id, name: p.name, about: p.about || '', kid: !p.email, rel };
    if (Array.isArray(p.managers) && p.managers.length) out.keptBy = p.managers.map(nameOf);
    if (p.branch) out.branch = p.branch;
    if (me.admin) {
      Object.assign(out, { email: p.email || '', admin: Boolean(p.admin),
        managers: Array.isArray(p.managers) ? p.managers : [], parentsSee: Boolean(p.parentsSee), audience: audienceOf(p) });
      if (p.addedBy && p.addedBy !== me.id) out.addedBy = nameOf(p.addedBy);
    } else if (p.branch && runsBranch(branchOf(state, p), me)) {
      // A branch's admins see the email of each person on their branch, to manage them.
      out.email = p.email || '';
      if (p.addedBy && p.addedBy !== me.id) out.addedBy = nameOf(p.addedBy);
      if (keepsList(rel)) out.audience = audienceOf(p);
    } else if (keepsList(rel)) {
      // Their own list, or a child's list they keep: they see who it is shared with.
      out.audience = audienceOf(p);
      // A parent who keeps a child's list sees its settings, to change them.
      if (out.kid) Object.assign(out, { managers: Array.isArray(p.managers) ? p.managers : [], parentsSee: Boolean(p.parentsSee) });
    }
    return out;
  });
  // Everyone who can sign in, by name only: for choosing who sees a list.
  const members = state.people.filter(p => p.email && knows(state, me, p)).map(p => ({ id: p.id, name: p.name, ...(p.admin ? { admin: true } : {}) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const items = [];
  for (const it of state.items) {
    if (!seesItem(state, me, it, drawn)) continue;
    const rel = relation(state, me, it.ownerId);
    const t = itemTotals(state, it, now);
    const mayEdit = mayChangeItem(state, me, it);
    const base = {
      id: it.id, ownerId: it.ownerId, title: it.title, url: it.url || '', store: it.store || '',
      image: it.image || '', priceCents: it.priceCents ?? null, note: it.note || '', createdAt: it.createdAt, rel,
      // Whether the store link looks safe to open (lib/lists/linkcheck.js). Older gifts get the
      // instant checks here; new and changed ones were looked up when saved.
      linkCheck: it.url ? forPage(it.linkCheck || localCheck(it.url)) : null,
      // Everyone who sees a limited gift is told so; only whoever can change it sees the names.
      limited: Array.isArray(it.audience), ...(mayEdit && Array.isArray(it.audience) ? { audience: it.audience } : {})
    };
    if (hidesPurchases(rel)) {
      // The owner's copy: no secret ideas, nothing they removed, nothing already given,
      // and no purchase or chip-in data of any kind.
      if (it.secret || it.removedAt || t.left <= 0) continue;
      items.push({ ...base, qty: t.left, canEdit: true });
      continue;
    }
    if (t.left <= 0) continue;                       // every one of them was given: done
    if (it.removedAt && t.open.length === 0) continue;
    items.push({
      ...base,
      qty: t.left, bought: t.openQty, need: t.need,
      secret: Boolean(it.secret), addedBy: it.secret ? nameOf(it.addedBy) : '', addedByMe: it.addedBy === me.id,
      canEdit: mayEdit,
      removed: Boolean(it.removedAt),
      buys: t.open.map(b => ({
        // A buyer can keep their name from the other shoppers: they see "someone" bought it.
        // Only the buyer knows it was them; not the admin, not a kid's parents.
        id: b.id, buyer: b.anon && b.buyerId !== me.id ? '' : nameOf(b.buyerId), anon: Boolean(b.anon),
        mine: b.buyerId === me.id, qty: b.qty, at: b.at,
        changed: Boolean(it.editedAt && it.editedAt > b.at)
      })),
      ...(t.open.some(b => it.editedAt && it.editedAt > b.at) && wasOf(it, t.left) ? { was: wasOf(it, t.left) } : {}),
      chips: (() => {
        // New to me: who went in, or changed their amount, since I joined or last opened this gift.
        const mine = state.chips.find(c => c.itemId === it.id && c.personId === me.id);
        const seenAt = Math.max(mine ? mine.joinedAt || mine.at : Infinity, (me.chipSeen && me.chipSeen[it.id]) || 0);
        return state.chips.filter(c => c.itemId === it.id).map(c => ({ id: c.id, person: nameOf(c.personId), mine: c.personId === me.id,
          cents: c.cents, at: c.at, isNew: c.personId !== me.id && c.at > seenAt }));
      })()
    });
  }

  // "My shopping": what this person bought or pledged, on any list.
  const shopping = { buys: [], chips: [] };
  for (const b of state.buys) {
    if (b.buyerId !== me.id) continue;
    const it = itemOf(b.itemId);
    if (!it) continue;
    const gAt = givenTime(b, now);
    if (gAt && now - gAt > SHOW_GIVEN_DAYS * DAY) continue;
    // A purchase stays here even if its list was later hidden from the buyer, so they can
    // still mark it given; `hidden` means the item page is not open to them any more.
    shopping.buys.push({
      id: b.id, itemId: it.id, ownerId: it.ownerId, ownerName: nameOf(it.ownerId), hidden: !sees(it.ownerId),
      title: it.title, url: it.url || '', store: it.store || '',
      image: it.image || '', priceCents: it.priceCents ?? null, qty: b.qty, at: b.at,
      given: Boolean(gAt), givenAt: gAt, manual: Boolean(b.givenAt),
      removed: Boolean(it.removedAt), changed: Boolean(it.editedAt && it.editedAt > b.at),
      ...(it.editedAt && it.editedAt > b.at && !gAt && wasOf(it, itemTotals(state, it, now).left) ? { was: wasOf(it, itemTotals(state, it, now).left) } : {})
    });
  }
  for (const c of state.chips) {
    if (c.personId !== me.id) continue;
    const it = itemOf(c.itemId);
    if (!it) continue;
    const seenAt = Math.max(c.joinedAt || c.at, (me.chipSeen && me.chipSeen[it.id]) || 0);
    const others = state.chips.filter(x => x.itemId === it.id && x.personId !== me.id);
    shopping.chips.push({ id: c.id, itemId: it.id, ownerId: it.ownerId, ownerName: nameOf(it.ownerId), hidden: !sees(it.ownerId),
      title: it.title, cents: c.cents, at: c.at, total: others.reduce((n, x) => n + x.cents, c.cents),
      priceCents: it.priceCents ?? null, others: others.map(x => nameOf(x.personId)),
      newFrom: others.filter(x => x.at > seenAt).map(x => nameOf(x.personId)) });
  }

  // Name draws this person is part of: as a giver, as the parent of a kid giver, or as the
  // organizer. Nobody, not the organizer and not the admin, sees who drew whom, except the giver
  // (or the giver's parents, for a kid).
  const keptKids = new Set(state.people.filter(p => !p.email && (p.managers || []).includes(me.id)).map(p => p.id));
  const draws = [];
  for (const d of state.draws || []) {
    const inIt = d.participants.includes(me.id), mine = d.organizerId === me.id;
    const kids = d.participants.filter(id => keptKids.has(id));
    if (!inIt && !mine && !kids.length && !me.admin) continue;
    const out = {
      id: d.id, name: d.name, organizer: nameOf(d.organizerId), mine, canManage: mine || Boolean(me.admin),
      participants: d.participants.map(id => ({ id, name: nameOf(id), kid: !state.people.find(p => p.id === id)?.email })),
      budget: d.budget || '', giveBy: d.giveBy || '', createdAt: d.createdAt,
      drawnAt: d.pairs ? d.drawnAt : null, redraw: Boolean(d.redraw), inIt
    };
    // Everyone in it sees how many pairs are kept apart; only the organizer sees which.
    out.apartCount = (d.apart || []).length;
    if (out.canManage) out.apart = d.apart || [];
    if (d.pairs) {
      if (inIt && d.pairs[me.id]) out.myMatch = { id: d.pairs[me.id], name: nameOf(d.pairs[me.id]) };
      out.kidMatches = kids.filter(k => d.pairs[k]).map(k => ({ kid: k, kidName: nameOf(k), id: d.pairs[k], name: nameOf(d.pairs[k]) }));
    }
    draws.push(out);
  }

  return {
    me: { id: me.id, name: me.name, admin: Boolean(me.admin), about: me.about || '',
      ...(me.branch && branchOf(state, me) ? { branch: { id: me.branch, name: branchOf(state, me).name } } : {}),
      setup: me.setup || null, tour: me.tour || null, chipMail: me.chipMail !== false },
    // What this person gave, newest first: their history, plus gifts given and not yet cleared.
    history: [
      ...(state.history || []).filter(h => h.giverId === me.id),
      ...state.buys.filter(b => b.buyerId === me.id && givenTime(b, now)).map(b => {
        const it = itemOf(b.itemId);
        return it ? { id: b.id, ownerId: it.ownerId, ownerName: nameOf(it.ownerId), title: it.title, store: it.store || '',
          priceCents: it.priceCents ?? null, qty: b.qty, at: givenTime(b, now) } : null;
      }).filter(Boolean)
    ].map(h => ({ ...h, ownerName: state.people.some(p => p.id === h.ownerId) ? nameOf(h.ownerId) : h.ownerName || 'Someone' }))
      .sort((a, b) => b.at - a.at),
    people, members, items, shopping, draws, now,
    // Requests to join, from the sign-in page. The top admin sees them all; a branch's admins
    // see the ones that came in through their branch's own link.
    ...(me.admin || mine.length ? { requests: (state.requests || []).filter(r => me.admin || mine.some(b => b.id === r.branch))
      .map(r => ({ id: r.id, name: r.name, email: r.email, note: r.note || '', at: r.at, ...(r.branch ? { branch: r.branch } : {}) })) } : {}),
    // The branches this person runs (all of them, for the top admin), to manage on People.
    ...(me.admin || mine.length ? { branches: (me.admin ? state.branches || [] : mine).map(b => ({
      id: b.id, name: b.name, key: b.key, admins: [...b.admins], shared: [...(b.shared || [])],
      lists: [...branchLists(state, b)], kept: [...branchLists(state, b)].filter(id => !b.admins.includes(id) && !(b.shared || []).includes(id)) })) } : {}),
    // Family-wide settings everyone may see: the iPhone shortcut's iCloud link, once the admin
    // shares it, and the names of this wish list (empty until the admin sets them on People).
    settings: { shortcutLink: (state.settings && state.settings.shortcutLink) || '',
      title: (state.settings && state.settings.title) || '', shortTitle: (state.settings && state.settings.shortTitle) || '' },
    site: (({ title, shortTitle, adminName, contact }) => ({ title, shortTitle, adminName,
      ...(me.branch ? { contactHex: Buffer.from(contact || '').toString('hex') } : {}) }))(siteInfo(state, me))
  };
}

// ---------------------------------------------------------------- asking to join

// A request from the sign-in page: name, email and an optional note for the admin.
export function cleanJoinRequest(body) {
  const name = oneLine(body && body.name, LIMITS.name);
  if (!name) throw new OpError('invalid', 'Enter your name.');
  const email = normEmail(body && body.email);
  if (!email || !EMAIL_RE.test(email)) throw new OpError('invalid', 'That email address does not look right.');
  return { name, email, note: oneLine(body && body.note, 200) };
}

// ---------------------------------------------------------------- changes

const NOT_FOUND = () => new OpError('not_found', 'That gift is no longer on the list. The page now shows the latest.', 409);

// Check and trim a request body before touching storage.
export function validate(body) {
  if (!body || typeof body !== 'object') throw new OpError('bad_request', 'Something went wrong. Reload the page and try again.');
  const op = body.op;
  const needId = (v, what = 'item') => {
    if (!isId(v)) throw new OpError('invalid', `That ${what} could not be found. Reload and try again.`);
    return v;
  };
  const itemFields = () => {
    const url = cleanUrl(body.url);
    if (url === null) throw new OpError('invalid', 'That link does not look right. Paste the whole address, starting with https.', 400);
    const title = oneLine(body.title, LIMITS.title);
    if (!title) throw new OpError('invalid', 'Say what it is.', 400);
    // Who can see this gift: null (everyone who can see the list) or the grown-ups chosen.
    const audience = Array.isArray(body.audience) ? [...new Set(body.audience.filter(isId))].slice(0, LIMITS.people) : null;
    return {
      url, title, store: storeOf(url), image: cleanImage(body.image), priceCents: parsePrice(body.price),
      note: multiLine(body.note, LIMITS.note), qty: qtyOf(body.qty), audience
    };
  };
  switch (op) {
    case 'addItem': return { op, ownerId: needId(body.ownerId, 'person'), ...itemFields() };
    case 'editItem': return { op, id: needId(body.id), ...itemFields() };
    case 'removeItem': return { op, id: needId(body.id) };
    case 'buy': return { op, itemId: needId(body.itemId), qty: qtyOf(body.qty), ...(body.anon !== undefined ? { anon: Boolean(body.anon) } : {}) };
    case 'buyName': return { op, buyId: needId(body.buyId, 'purchase'), anon: Boolean(body.anon) };
    case 'unbuy': case 'given': case 'ungiven': return { op, buyId: needId(body.buyId, 'purchase') };
    case 'chip': {
      const cents = body.amount === 0 || body.amount === '0' || body.amount === '' ? 0 : parsePrice(String(body.amount ?? ''));
      if (cents === null) throw new OpError('invalid', 'Enter an amount in dollars, like 25.');
      return { op, itemId: needId(body.itemId), cents };
    }
    case 'askChip': {
      const people = Array.isArray(body.people) ? [...new Set(body.people.filter(isId))].slice(0, 20) : [];
      if (!people.length) throw new OpError('invalid', 'Pick at least one person to ask.');
      return { op, itemId: needId(body.itemId), people };
    }
    case 'sawChips': return { op, itemId: needId(body.itemId) };
    case 'saveMailPrefs': return { op, chipMail: Boolean(body.chipMail) };
    case 'saveAbout': return { op, personId: needId(body.personId, 'person'), about: multiLine(body.about, LIMITS.about) };
    case 'savePerson': {
      const name = oneLine(body.name, LIMITS.name);
      if (!name) throw new OpError('invalid', 'Enter a name.');
      const email = normEmail(body.email);
      if (email && !EMAIL_RE.test(email)) throw new OpError('invalid', 'That email address does not look right.');
      const managers = Array.isArray(body.managers) ? [...new Set(body.managers.filter(isId))].slice(0, 6) : [];
      if (!email && !managers.length) throw new OpError('invalid', 'Add an email address, or pick the parents who keep this kid\'s list.');
      if (body.id !== undefined) needId(body.id, 'person');
      // Which branch they are on: an id, null for the main family, or left out to keep it as is.
      const branch = body.branch === undefined ? undefined : isId(body.branch) ? body.branch : null;
      return { op, id: body.id, name, email, admin: Boolean(body.admin), managers, parentsSee: Boolean(body.parentsSee), branch };
    }
    case 'saveKid': {
      // A parent adds or changes a list for their own child: a name, the other parent, and
      // whether the parents see what was bought. Never an email, never admin.
      const name = oneLine(body.name, LIMITS.name);
      if (!name) throw new OpError('invalid', 'Enter your child\'s name.');
      const managers = Array.isArray(body.managers) ? [...new Set(body.managers.filter(isId))].slice(0, 6) : [];
      if (body.id !== undefined) needId(body.id, 'person');
      return { op, id: body.id, name, managers, parentsSee: Boolean(body.parentsSee) };
    }
    case 'removePerson': case 'removeKid': case 'signOutPerson': return { op, id: needId(body.id, 'person') };
    case 'saveAudience': {
      // Who can see a list: null for everyone, or the grown-ups chosen.
      const audience = body.audience === null ? null
        : Array.isArray(body.audience) ? [...new Set(body.audience.filter(isId))].slice(0, LIMITS.people) : undefined;
      if (audience === undefined) throw new OpError('bad_request', 'Something went wrong. Reload the page and try again.');
      return { op, personId: needId(body.personId, 'person'), audience, kidsToo: Boolean(body.kidsToo) };
    }
    case 'dismissRequest': return { op, id: needId(body.id, 'request') };
    case 'saveBranch': {
      const name = oneLine(body.name, 60);
      if (!name) throw new OpError('invalid', 'Give the branch a name, like Smith Friends and Family.');
      const ids = v => (Array.isArray(v) ? [...new Set(v.filter(isId))].slice(0, LIMITS.people) : []);
      if (body.id !== undefined) needId(body.id, 'branch');
      return { op, id: body.id, name, admins: ids(body.admins).slice(0, 6), shared: ids(body.shared) };
    }
    case 'removeBranch': return { op, id: needId(body.id, 'branch') };
    case 'saveDraw': {
      const name = oneLine(body.name, 60);
      if (!name) throw new OpError('invalid', 'Give the draw a name, like Christmas 2026.');
      const participants = Array.isArray(body.participants) ? [...new Set(body.participants.filter(isId))].slice(0, 60) : [];
      if (participants.length < 3) throw new OpError('invalid', 'Pick at least three people for the draw.');
      const apart = (Array.isArray(body.apart) ? body.apart : [])
        .filter(x => Array.isArray(x) && x.length === 2 && isId(x[0]) && isId(x[1]) && x[0] !== x[1]
          && participants.includes(x[0]) && participants.includes(x[1]))
        .slice(0, 60).map(x => [x[0], x[1]]);
      const giveBy = typeof body.giveBy === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.giveBy) ? body.giveBy : '';
      if (body.id !== undefined) needId(body.id, 'draw');
      return { op, id: body.id, name, participants, apart, budget: oneLine(body.budget, 40), giveBy };
    }
    case 'drawNames': case 'removeDraw': return { op, id: needId(body.id, 'draw') };
    case 'saveSettings': {
      // Any of: the iPhone shortcut's iCloud link (or empty, to clear it), and the names of
      // this wish list (empty goes back to the default).
      const out = { op };
      if (body.shortcutLink !== undefined) {
        const raw = typeof body.shortcutLink === 'string' ? body.shortcutLink.trim() : '';
        const link = raw ? cleanUrl(raw) : '';
        if (link === null || (link && !/^https:\/\/(www\.)?icloud\.com\/shortcuts\/[A-Za-z0-9]+\/?$/.test(link))) {
          throw new OpError('invalid', 'That is not an iCloud shortcut link. In Shortcuts, touch and hold the shortcut, tap Share, then Copy iCloud Link.');
        }
        out.shortcutLink = link;
      }
      if (body.title !== undefined) out.title = oneLine(body.title, 80);
      if (body.shortTitle !== undefined) out.shortTitle = oneLine(body.shortTitle, 40);
      if (Object.keys(out).length === 1) throw new OpError('bad_request', 'Something went wrong. Reload the page and try again.');
      return out;
    }
    case 'saveSetup': {
      // First-run setup and the tour: where this person is, and whether they finished or skipped.
      const step = Number.isInteger(body.step) && body.step >= 0 && body.step <= 20 ? body.step : null;
      const setup = ['done', 'skipped'].includes(body.setup) ? body.setup : null;
      const tour = ['pending', 'done', 'skipped'].includes(body.tour) ? body.tour : null;
      if (step === null && !setup && !tour) throw new OpError('bad_request', 'Something went wrong. Reload the page and try again.');
      return { op, step, setup, tour };
    }
    default: throw new OpError('bad_request', 'Something went wrong. Reload the page and try again.');
  }
}

// Take a person off the family list with everything that hangs on them: their list, the
// ideas for them, what was bought from it, and what they bought or pledged elsewhere.
function dropPerson(state, id) {
  const theirs = new Set(state.items.filter(i => i.ownerId === id).map(i => i.id));
  // Gifts others already gave this person stay in the givers' history.
  archive(state, state.buys.filter(b => theirs.has(b.itemId) && b.buyerId !== id), Date.now());
  state.history = (state.history || []).filter(h => h.giverId !== id);
  state.people = state.people.filter(p => p.id !== id);
  for (const b of state.branches || []) { b.admins = b.admins.filter(x => x !== id); b.shared = (b.shared || []).filter(x => x !== id); }
  // A kid left with no parent cannot be reached; the admin sees "no parent" and can fix it.
  for (const p of state.people) if (Array.isArray(p.managers)) p.managers = p.managers.filter(m => m !== id);
  state.items = state.items.filter(i => !theirs.has(i.id));
  state.buys = state.buys.filter(b => !theirs.has(b.itemId) && b.buyerId !== id);
  state.chips = state.chips.filter(c => !theirs.has(c.itemId) && c.personId !== id);
  // Out of any name draw; a draw that was already drawn has to be drawn again.
  for (const d of state.draws || []) {
    if (!d.participants.includes(id)) continue;
    d.participants = d.participants.filter(x => x !== id);
    d.apart = (d.apart || []).filter(([a, b]) => a !== id && b !== id);
    if (d.pairs) { d.pairs = null; d.drawnAt = null; d.redraw = true; }
  }
}

// ---------------------------------------------------------------- name draws

const shuffled = list => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

// Who may draw whom: never yourself, never a pair kept apart, never a parent and their own
// kid, never two parents of the same kid (most likely partners), and only someone whose list
// the giver can already see. For a kid, every parent who keeps the kid's list shops for that
// match, so every one of them must already see the list: drawing a name never opens a list
// to someone it was hidden from.
// Then one random match each, so everyone gives once and gets once.
//
// A draw must also stay a secret from whoever set it up. The organizer picks the people and the
// Keep apart pairs, so they could pick them to force one match. The draw is refused when any
// giver could end up with only one person, and (above three people) when the names can only be
// matched two ways, since then anyone could work out every match from their own.
export function drawPairs(state, d) {
  const person = id => state.people.find(p => p.id === id);
  const keepers = id => person(id)?.managers || [];
  const partners = (a, b) => state.people.some(k => !k.email && (k.managers || []).includes(a) && (k.managers || []).includes(b));
  const apart = new Set((d.apart || []).flatMap(([a, b]) => [`${a}|${b}`, `${b}|${a}`]));
  const shoppers = id => { const p = person(id); return p.email ? [p] : keepers(id).map(person).filter(Boolean); };
  const allowed = (g, r) => {
    if (g === r || apart.has(`${g}|${r}`) || keepers(g).includes(r) || keepers(r).includes(g) || partners(g, r)) return false;
    const who = shoppers(g);
    return who.length > 0 && who.every(v => canSee(state, v, r, new Set()));
  };
  const ids = d.participants.filter(id => person(id));
  if (ids.length < 3) throw new OpError('invalid', 'A draw needs at least three people.');
  const options = new Map(ids.map(g => [g, ids.filter(r => allowed(g, r))]));
  const stuck = ids.find(g => !options.get(g).length);
  if (stuck) {
    throw new OpError('invalid', `${person(stuck).name} has nobody they can draw. Take out a Keep apart pair, add more people, `
      + 'or check who can see whose list.');
  }
  // Fewest choices first, then try matches in a random order, backing up when stuck.
  const order = shuffled(ids).sort((a, b) => options.get(a).length - options.get(b).length);
  const taken = new Set(), pairs = {};
  let steps = 0;
  const place = i => {
    if (i === order.length) return true;
    if (++steps > 100000) return false;
    const g = order[i];
    for (const r of shuffled(options.get(g))) {
      if (taken.has(r)) continue;
      taken.add(r); pairs[g] = r;
      if (place(i + 1)) return true;
      taken.delete(r); delete pairs[g];
    }
    return false;
  };
  if (!place(0)) throw new OpError('invalid', 'These names cannot be drawn with these rules. Take out a Keep apart pair, or add more people.');
  const room = matchRoom(ids, options, pairs);
  const forced = ids.find(g => room.choices.get(g) < 2);
  if (forced) {
    throw new OpError('invalid', `With these rules, ${person(forced).name} could only draw one person, so the draw would not be `
      + 'a secret. Take out a Keep apart pair, or add more people.');
  }
  if (ids.length > 3 && room.onlyTwo) {
    throw new OpError('invalid', 'With these rules the names can only be matched two ways, so everyone could work out who drew whom. '
      + 'Take out a Keep apart pair, or add more people.');
  }
  return pairs;
}

// How much room a draw has, worked out from one full match (`pairs`) instead of trying them
// all. Picture an arrow from each giver to every person they may draw but did not, and an
// arrow from each person drawn back to the giver who drew them. A giver could have drawn
// someone else exactly when that arrow sits on a loop. Each loop is another full match, so
// a single loop and nothing more means only two ways to match the names.
export function matchRoom(ids, options, pairs) {
  const n = ids.length;
  const at = new Map(ids.map((id, i) => [id, i]));
  const out = Array.from({ length: 2 * n }, () => []);          // 0..n-1 givers, n..2n-1 people drawn
  ids.forEach((g, i) => {
    for (const r of options.get(g)) if (r !== pairs[g]) out[i].push(n + at.get(r));
    out[n + at.get(pairs[g])].push(i);
  });
  // Tarjan's strongly connected parts, without recursion.
  const index = new Array(2 * n).fill(-1), low = new Array(2 * n).fill(0), part = new Array(2 * n).fill(-1);
  const onStack = new Array(2 * n).fill(false), stack = [];
  let next = 0, parts = 0;
  for (let start = 0; start < 2 * n; start++) {
    if (index[start] !== -1) continue;
    const work = [[start, 0]];
    index[start] = low[start] = next++; stack.push(start); onStack[start] = true;
    while (work.length) {
      const top = work[work.length - 1];
      const [v, k] = top;
      if (k < out[v].length) {
        top[1]++;
        const w = out[v][k];
        if (index[w] === -1) {
          index[w] = low[w] = next++; stack.push(w); onStack[w] = true; work.push([w, 0]);
        } else if (onStack[w]) low[v] = Math.min(low[v], index[w]);
        continue;
      }
      work.pop();
      if (work.length) { const u = work[work.length - 1][0]; low[u] = Math.min(low[u], low[v]); }
      if (low[v] === index[v]) {
        let w;
        do { w = stack.pop(); onStack[w] = false; part[w] = parts; } while (w !== v);
        parts++;
      }
    }
  }
  const choices = new Map(ids.map((g, i) => [g, 1 + out[i].filter(w => part[w] === part[i]).length]));
  const size = new Map(), arrows = new Map();
  for (let v = 0; v < 2 * n; v++) {
    size.set(part[v], (size.get(part[v]) || 0) + 1);
    for (const w of out[v]) if (part[w] === part[v]) arrows.set(part[v], (arrows.get(part[v]) || 0) + 1);
  }
  const loops = [...size].filter(([, k]) => k > 1).map(([p]) => p);
  return { choices, onlyTwo: loops.length === 1 && arrows.get(loops[0]) === size.get(loops[0]) };
}

// `outbox` collects the emails a change should send; the data route sends them after saving.
export function apply(state, op, me, now = Date.now(), outbox = []) {
  state.notes = state.notes || [];
  const item = id => state.items.find(i => i.id === id);
  const person = id => state.people.find(p => p.id === id);
  const boss = siteInfo(state, me).adminName;
  const branchById = id => (state.branches || []).find(b => b.id === id) || null;
  const adminOnly = () => { if (!me.admin) throw new OpError('forbidden', `Only ${boss} can change who is on the list.`, 403); };
  const drawn = drawnFor(state, me);
  const visible = ownerId => canSee(state, me, ownerId, drawn);
  const seen = it => seesItem(state, me, it, drawn);
  // A gift's audience keeps only grown-ups who would not see it anyway: not the person adding
  // it, and for the owner's own gifts not the owner or a kid's parents. A secret idea never
  // goes to the person it is for.
  const giftAudience = (list, owner, secret) => (list === null ? null : list.filter(id => id !== me.id && person(id)?.email
    && id !== owner.id && (secret || !(owner.managers || []).includes(id))));
  const draw = id => {
    const d = (state.draws || []).find(x => x.id === id);
    if (!d) throw new OpError('not_found', 'That draw is no longer here.', 409);
    if (d.organizerId !== me.id && !me.admin) throw new OpError('forbidden', 'Only the person who started this draw can change it.', 403);
    return d;
  };
  const canChangeItem = it => mayChangeItem(state, me, it);
  const shoppable = it => {
    const rel = relation(state, me, it.ownerId);
    if (hidesPurchases(rel)) {
      throw new OpError('forbidden', rel === 'own'
        ? 'This is your own list, so purchases are kept from you.'
        : 'You keep this list, so its purchases are kept from you.', 403);
    }
  };

  switch (op.op) {
    case 'addItem': {
      const owner = person(op.ownerId);
      if (!owner) throw new OpError('not_found', 'That person is no longer on the list.', 409);
      if (!visible(owner.id)) throw new OpError('forbidden', 'That list is not shared with you.', 403);
      // Gifts and secret ideas are counted apart, so the owner can never work out how many
      // secret ideas there are by finding where their own list fills up.
      const rel = relation(state, me, owner.id);
      const secret = rel === 'shop';
      const onList = state.items.filter(i => i.ownerId === owner.id && !i.removedAt && Boolean(i.secret) === secret).length;
      if (state.items.length >= LIMITS.items) throw new OpError('limit', 'The wish list is full. Remove a few old gifts first.');
      if (onList >= (secret ? LIMITS.ideasPerList : LIMITS.itemsPerList)) {
        throw new OpError('limit', secret ? `There are already ${LIMITS.ideasPerList} secret ideas for ${owner.name}. Remove a few of yours first.`
          : 'This list is full. Remove a few gifts first.');
      }
      const id = newId();
      state.items.push({
        id, ownerId: owner.id, addedBy: me.id, secret,
        url: op.url, store: op.store, title: op.title, image: op.image, priceCents: op.priceCents,
        note: op.note, qty: op.qty, audience: giftAudience(op.audience, owner, secret),
        linkCheck: op.url ? (op.linkCheck || localCheck(op.url)) : null,
        createdAt: now, editedAt: null, removedAt: null
      });
      return id;
    }
    case 'editItem': {
      const it = item(op.id);
      if (!it || it.removedAt || !seen(it)) throw NOT_FOUND();
      if (!canChangeItem(it)) throw new OpError('forbidden', 'Only the person who added this can change it.', 403);
      // Every page shows how many are still wanted, so that is what the form sends back. The
      // ones already given stay counted on top, or they would be wanted all over again.
      const t = itemTotals(state, it, now);
      // Keep what it said before the first change after the latest purchase, so the buyers can
      // be shown what changed. Only buyers ever see this (see view()).
      const lastBuy = t.open.reduce((n, b) => Math.max(n, b.at), 0);
      if (lastBuy && (!it.before || it.before.at < lastBuy)) {
        it.before = { title: it.title, note: it.note || '', priceCents: it.priceCents ?? null, qty: t.left, at: now };
      }
      if (!lastBuy) it.before = null;
      Object.assign(it, { url: op.url, store: op.store, title: op.title, image: op.image,
        priceCents: op.priceCents, note: op.note, qty: op.qty + (it.qty - t.left),
        linkCheck: op.url ? (op.linkCheck || localCheck(op.url)) : null,
        audience: giftAudience(op.audience, person(it.ownerId) || { id: it.ownerId }, Boolean(it.secret)), editedAt: now });
      return it.id;
    }
    case 'removeItem': {
      const it = item(op.id);
      if (!it || it.removedAt) return op.id;       // already gone: same answer either way
      if (!seen(it) || !canChangeItem(it)) throw new OpError('forbidden', 'Only the person who added this can remove it.', 403);
      // If someone already bought it, keep it for the buyers so they find out. The
      // owner gets exactly the same answer either way, so nothing is given away.
      const open = state.buys.some(b => b.itemId === it.id && !isGiven(b, now));
      if (open) { it.removedAt = now; return it.id; }
      archive(state, state.buys.filter(b => b.itemId === it.id), now);
      state.items = state.items.filter(i => i.id !== it.id);
      state.buys = state.buys.filter(b => b.itemId !== it.id);
      state.chips = state.chips.filter(c => c.itemId !== it.id);
      return op.id;
    }
    case 'buy': {
      const it = item(op.itemId);
      if (!it || !seen(it)) throw NOT_FOUND();
      shoppable(it);
      if (it.removedAt) throw new OpError('removed', 'This was taken off the list, so it cannot be marked bought.', 409);
      const t = itemTotals(state, it, now);
      if (t.need <= 0) throw new OpError('covered', 'Someone already bought this. The page now shows the latest.', 409);
      const qty = Math.min(op.qty, t.need);
      const mine = t.open.find(b => b.buyerId === me.id);
      if (mine) { mine.qty += qty; mine.at = now; if (op.anon !== undefined) mine.anon = op.anon; return mine.id; }
      const id = newId();
      state.buys.push({ id, itemId: it.id, buyerId: me.id, qty, at: now, givenAt: null, ...(op.anon ? { anon: true } : {}) });
      return id;
    }
    case 'buyName': {
      // Show or hide your name on something you bought, any time before it is given.
      const b = state.buys.find(x => x.id === op.buyId);
      if (!b || b.buyerId !== me.id) throw new OpError('not_found', 'That purchase could not be found. Reload and try again.', 409);
      if (op.anon) b.anon = true; else delete b.anon;
      return b.id;
    }
    case 'unbuy': case 'given': case 'ungiven': {
      const b = state.buys.find(x => x.id === op.buyId);
      if (!b || b.buyerId !== me.id) throw new OpError('not_found', 'That purchase could not be found. Reload and try again.', 409);
      if (op.op === 'unbuy') {
        if (isGiven(b, now)) throw new OpError('given', 'That gift was already given.', 409);
        state.buys = state.buys.filter(x => x.id !== b.id);
      } else if (op.op === 'given') {
        b.givenAt = b.givenAt || now;
      } else {
        if (!b.givenAt) throw new OpError('given', 'Gifts count as given after Christmas, so this one cannot be undone.', 409);
        b.givenAt = null;
      }
      return b.id;
    }
    case 'chip': {
      const it = item(op.itemId);
      if (!it || !seen(it)) throw NOT_FOUND();
      shoppable(it);
      const mine = state.chips.find(c => c.itemId === it.id && c.personId === me.id);
      if (op.cents === 0) {
        if (!mine) return null;
        const notified = tellChippers(state, it, me, 'left', 0, now, outbox);
        state.chips = state.chips.filter(c => c !== mine);
        return { id: null, notified };
      }
      if (it.removedAt) throw new OpError('removed', 'This was taken off the list.', 409);
      if (mine) {
        if (mine.cents === op.cents) return { id: mine.id, notified: [] };
        mine.cents = op.cents; mine.at = now;
        return { id: mine.id, notified: tellChippers(state, it, me, 'changed', op.cents, now, outbox) };
      }
      const id = newId();
      state.chips.push({ id, itemId: it.id, personId: me.id, cents: op.cents, at: now, joinedAt: now });
      return { id, notified: tellChippers(state, it, me, 'joined', op.cents, now, outbox) };
    }
    case 'askChip': {
      // Ask chosen people to go in on a gift. Only people who could go in are asked, at most
      // once a day per gift, and never anyone who turned these emails off.
      const it = item(op.itemId);
      if (!it || !seen(it)) throw NOT_FOUND();
      shoppable(it);
      if (it.removedAt) throw new OpError('removed', 'This was taken off the list.', 409);
      if (itemTotals(state, it, now).need <= 0) throw new OpError('covered', 'Everything on this gift is already bought.', 409);
      const notified = [], skipped = [];
      for (const id of op.people) {
        const p = person(id);
        if (!p || p.id === me.id || !knows(state, me, p) || !canChipIn(state, p, it)) continue;
        if (p.chipMail === false) { skipped.push({ name: p.name, why: 'off' }); continue; }
        if (noted(state, p.id, it.id, 'ask', now, DAY)) { skipped.push({ name: p.name, why: 'today' }); continue; }
        if (!mailBudget(state, now)) { skipped.push({ name: p.name, why: 'limit' }); continue; }
        state.notes.push({ to: p.id, itemId: it.id, kind: 'ask', at: now });
        outbox.push({ kind: 'ask', to: p.id, itemId: it.id, from: me.id });
        notified.push(p.name);
      }
      if (!notified.length && !skipped.length) throw new OpError('invalid', 'None of those people can go in on this gift.');
      return { id: it.id, notified, skipped };
    }
    case 'sawChips': {
      const p = person(me.id);
      const kept = Object.entries(p.chipSeen || {}).filter(([id]) => state.items.some(i => i.id === id));
      p.chipSeen = Object.fromEntries([...kept, [op.itemId, now]].slice(-200));
      return null;
    }
    case 'saveMailPrefs': {
      person(me.id).chipMail = op.chipMail;
      return null;
    }
    case 'saveAbout': {
      const p = person(op.personId);
      if (!p) throw new OpError('not_found', 'That person is no longer on the list.', 409);
      if (!keepsList(relation(state, me, p.id))) throw new OpError('forbidden', 'Only the list\'s owner can change this.', 403);
      p.about = op.about;
      return p.id;
    }
    case 'savePerson': {
      const target = op.id ? person(op.id) : null;
      if (!me.admin) {
        // A branch's admins add and change the people on their own branch: grown-ups only
        // (parents add their own kids from their list), never an admin, never moved off it.
        const b = branchById(target ? target.branch : op.branch);
        if (!runsBranch(b, me)) adminOnly();
        if (!op.email) throw new OpError('invalid', 'Add their email address. Parents add lists for their own kids from their list.');
        Object.assign(op, { admin: false, branch: b.id, managers: [] });
      } else if (op.branch) {
        if (!branchById(op.branch)) throw new OpError('not_found', 'That branch is no longer here. Reload and try again.', 409);
        if (op.id && (state.branches || []).some(b => b.admins.includes(op.id))) {
          throw new OpError('invalid', `${target ? target.name : 'They'} run a branch, so they stay in the main family.`);
        }
        if (op.id === me.id) throw new OpError('invalid', 'You stay in the main family.');
        op.admin = false;
      }
      const clash = op.email && state.people.find(p => p.email === op.email && p.id !== op.id);
      if (clash) throw new OpError('invalid', `${clash.name} already uses that email address.`);
      const managers = op.email ? [] : op.managers.filter(id => id !== op.id && person(id)?.email);
      if (!op.email && !managers.length) throw new OpError('invalid', 'Pick at least one parent who has an email address.');
      if (op.id) {
        const p = person(op.id);
        if (!p) throw new OpError('not_found', 'That person is no longer on the list.', 409);
        if (p.id === me.id && (!op.admin || !op.email)) throw new OpError('invalid', 'You cannot take away your own access.');
        if (p.email !== op.email) { p.ver = (p.ver || 0) + 1; p.code = null; }
        Object.assign(p, { name: op.name, email: op.email, admin: Boolean(op.email) && op.admin, managers, parentsSee: !op.email && op.parentsSee });
        if (op.branch) p.branch = op.branch;
        else if (op.branch === null) delete p.branch;
        if (op.email) state.requests = (state.requests || []).filter(r => r.email !== op.email);
        return p.id;
      }
      if (state.people.length >= LIMITS.people) throw new OpError('limit', `The list holds up to ${LIMITS.people} people.`);
      const id = newId();
      state.people.push({ id, name: op.name, email: op.email, admin: Boolean(op.email) && op.admin, managers,
        parentsSee: !op.email && op.parentsSee, about: '', ver: 0, createdAt: now,
        ...(op.branch ? { branch: op.branch } : {}), ...(me.admin ? {} : { addedBy: me.id }) });
      // Adding someone who asked to join answers their request.
      if (op.email) state.requests = (state.requests || []).filter(r => r.email !== op.email);
      return id;
    }
    case 'removePerson': {
      if (!me.admin && !runsBranch(branchOf(state, person(op.id)), me)) adminOnly();
      if (op.id === me.id) throw new OpError('invalid', 'You cannot remove yourself.');
      dropPerson(state, op.id);
      return op.id;
    }
    case 'saveKid': {
      const chosen = op.managers.filter(id => id !== op.id && person(id)?.email && knows(state, me, person(id)));
      const same = state.people.find(p => p.id !== op.id && p.name.toLowerCase() === op.name.toLowerCase());
      if (same) {
        // Grown-ups' names are no secret (everyone picks from them when sharing). For a kid,
        // say whose list it is only to someone who can already see it; anyone else gets a
        // message that gives nothing away about a list kept from them.
        const keepers = (same.managers || []).map(id => person(id)?.name).filter(Boolean);
        throw new OpError('invalid', same.email
          ? `${same.name} is already on the list. Add a last name or initial so people can tell them apart.`
          : keepers.length && visible(same.id)
            ? `There is already a list for ${same.name}, kept by ${keepers.join(' and ')}. Ask them to add you as a parent on it.`
            : 'That name is already taken. Add a last name or initial so people can tell them apart.');
      }
      if (op.id) {
        const p = person(op.id);
        if (!p) throw new OpError('not_found', 'That list is no longer here.', 409);
        if (p.email) throw new OpError('forbidden', `Only ${boss} can change a grown-up's list settings.`, 403);
        if (!me.admin && !keepsList(relation(state, me, p.id))) {
          throw new OpError('forbidden', `Only the parents who keep ${p.name}'s list can change it.`, 403);
        }
        // The parent who made the list always stays on it, and so does a parent changing it.
        // The admin can change any kid's list without being made one of its parents.
        const creator = p.addedBy && person(p.addedBy)?.email ? [p.addedBy] : [];
        const managers = [...new Set([...creator, ...(me.admin ? [] : [me.id]), ...chosen])].slice(0, 6);
        if (!managers.length) throw new OpError('invalid', `Pick at least one parent to keep ${op.name}'s list.`);
        Object.assign(p, { name: op.name, managers, parentsSee: op.parentsSee });
        return p.id;
      }
      const managers = [...new Set([me.id, ...chosen])].slice(0, 6);
      if (state.people.length >= LIMITS.people) throw new OpError('limit', `The list holds up to ${LIMITS.people} people. Ask ${boss}.`);
      const added = state.people.filter(p => !p.email && p.addedBy === me.id).length;
      if (!me.admin && added >= LIMITS.kidsPerParent) {
        throw new OpError('limit', `You can add up to ${LIMITS.kidsPerParent} children. Ask ${boss} if you need more.`);
      }
      const id = newId();
      state.people.push({ id, name: op.name, email: '', admin: false, managers, parentsSee: op.parentsSee,
        about: '', ver: 0, createdAt: now, addedBy: me.id, ...(me.branch ? { branch: me.branch } : {}) });
      return id;
    }
    case 'removeKid': {
      const p = person(op.id);
      if (!p) throw new OpError('not_found', 'That list is no longer here.', 409);
      if (p.email) throw new OpError('forbidden', `Only ${boss} can remove a grown-up.`, 403);
      if (!me.admin && !keepsList(relation(state, me, p.id))) {
        throw new OpError('forbidden', `Only the parents who keep ${p.name}'s list can remove it.`, 403);
      }
      dropPerson(state, p.id);
      return p.id;
    }
    case 'saveAudience': {
      const p = person(op.personId);
      if (!p) throw new OpError('not_found', 'That person is no longer on the list.', 409);
      const rel = relation(state, me, p.id);
      if (!me.admin && rel !== 'own' && !(!p.email && keepsList(rel))) {
        throw new OpError('forbidden', 'Only the list\'s owner, or a kid\'s parents, can change who sees it.', 403);
      }
      // Only grown-ups who could not already see it: not the owner, and not a kid's own parents.
      const only = (list, owner) => (list === null ? null
        : list.filter(id => id !== owner.id && !(owner.managers || []).includes(id) && person(id)?.email));
      p.audience = only(op.audience, p);
      if (op.kidsToo && p.id === me.id) {
        for (const k of state.people) if (!k.email && (k.managers || []).includes(me.id)) k.audience = only(op.audience, k);
      }
      return p.id;
    }
    case 'dismissRequest': {
      const r = (state.requests || []).find(x => x.id === op.id);
      if (!me.admin && !(r && runsBranch(branchById(r.branch), me))) adminOnly();
      state.requests = (state.requests || []).filter(x => x.id !== op.id);
      return null;
    }
    case 'saveBranch': {
      // The top admin sets up a branch and picks who runs it. Its admins may rename it and
      // change which lists it shares, from the lists they can see themselves.
      const b = op.id ? branchById(op.id) : null;
      if (op.id && !b) throw new OpError('not_found', 'That branch is no longer here. Reload and try again.', 409);
      if (!me.admin && !runsBranch(b, me)) throw new OpError('forbidden', `Only ${boss} can set up a branch.`, 403);
      const main = id => { const p = person(id); return Boolean(p) && !p.branch; };
      const picked = op.shared.filter(id => main(id) && (me.admin || visible(id)));
      // Lists the top admin shared that this branch admin cannot see stay shared.
      const shared = me.admin ? picked : [...(b.shared || []).filter(id => !visible(id)), ...picked];
      if (!me.admin) { Object.assign(b, { name: op.name, shared: [...new Set(shared)] }); return b.id; }
      const admins = op.admins.filter(id => main(id) && person(id).email);
      if (!admins.length) throw new OpError('invalid', 'Pick at least one grown-up to run this branch.');
      if (b) { Object.assign(b, { name: op.name, admins, shared }); return b.id; }
      state.branches = state.branches || [];
      if (state.branches.length >= LIMITS.branches) throw new OpError('limit', `There can be up to ${LIMITS.branches} branches.`);
      const id = newId();
      state.branches.push({ id, name: op.name, key: randomUUID().replace(/-/g, '').slice(0, 12), admins, shared, createdAt: now });
      return id;
    }
    case 'removeBranch': {
      adminOnly();
      const b = branchById(op.id);
      if (!b) return op.id;
      const n = state.people.filter(p => p.branch === b.id).length;
      if (n) throw new OpError('invalid', `${b.name} still has ${n} ${n === 1 ? 'person' : 'people'}. Remove them, or move them to the main family, first.`);
      state.branches = state.branches.filter(x => x.id !== b.id);
      state.requests = (state.requests || []).filter(r => r.branch !== b.id);
      return op.id;
    }
    case 'saveDraw': {
      // Anyone who signs in may start a draw among the lists they can see. When a draw is
      // changed, the people already in it stay even if their list is now kept from the
      // organizer; only people being added must be visible.
      const before = op.id ? draw(op.id).participants : [];
      const participants = op.participants.filter(id => person(id) && (before.includes(id) || visible(id)));
      if (participants.length < 3) throw new OpError('invalid', 'Pick at least three people for the draw.');
      const apart = op.apart.filter(([a, b]) => participants.includes(a) && participants.includes(b));
      const fields = { name: op.name, participants, apart, budget: op.budget, giveBy: op.giveBy };
      if (op.id) {
        const d = draw(op.id);
        const same = d.participants.length === participants.length && participants.every(id => d.participants.includes(id))
          && JSON.stringify(d.apart || []) === JSON.stringify(apart);
        Object.assign(d, fields);
        // A different group means the names already drawn no longer fit: draw again.
        if (d.pairs && !same) { d.pairs = null; d.drawnAt = null; d.redraw = true; }
        return d.id;
      }
      state.draws = state.draws || [];
      if (state.draws.length >= LIMITS.draws) throw new OpError('limit', 'There are too many draws. Remove an old one first.');
      const id = newId();
      state.draws.push({ id, organizerId: me.id, ...fields, createdAt: now, drawnAt: null, pairs: null, redraw: false });
      return id;
    }
    case 'drawNames': {
      const d = draw(op.id);
      d.pairs = drawPairs(state, d);
      d.drawnAt = now;
      d.redraw = false;
      return d.id;
    }
    case 'removeDraw': {
      draw(op.id);
      state.draws = state.draws.filter(d => d.id !== op.id);
      return null;
    }
    case 'saveSettings': {
      adminOnly();
      const { op: _, ...changes } = op;
      state.settings = { ...(state.settings || {}), ...changes };
      return null;
    }
    case 'saveSetup': {
      const p = person(me.id);
      const setup = { ...(p.setup || {}) };
      if (op.step !== null) setup.step = op.step;
      if (op.setup === 'done') setup.doneAt = now;
      if (op.setup === 'skipped') setup.skippedAt = now;
      p.setup = setup;
      if (op.tour) p.tour = { state: op.tour, at: now };
      return p.id;
    }
    case 'signOutPerson': {
      if (!me.admin && op.id !== me.id && !runsBranch(branchOf(state, person(op.id)), me)) {
        throw new OpError('forbidden', `Only ${boss} can sign other people out.`, 403);
      }
      const p = person(op.id);
      if (!p) throw new OpError('not_found', 'That person is no longer on the list.', 409);
      p.ver = (p.ver || 0) + 1;
      p.code = null;
      return p.id;
    }
  }
  throw new OpError('bad_request', 'Something went wrong. Reload the page and try again.');
}

// Drop finished things after a while so the file stays small: items every copy of which
// was given, items removed after their buyers gave them, and old given purchases.
export function tidy(state, now = Date.now()) {
  // Name draws go 120 days after their give-by date (or 400 days after they were made).
  if (Array.isArray(state.draws)) {
    state.draws = state.draws.filter(d => {
      const by = d.giveBy ? Date.parse(d.giveBy + 'T12:00:00Z') : NaN;
      return Number.isFinite(by) ? now - by < KEEP_DONE_DAYS * DAY : now - (d.createdAt || now) < 400 * DAY;
    });
  }
  const cutoff = now - KEEP_DONE_DAYS * DAY;
  const drop = new Set();
  for (const it of state.items) {
    const buys = state.buys.filter(b => b.itemId === it.id);
    if (buys.some(b => !isGiven(b, now))) continue;
    const given = buys.reduce((n, b) => n + b.qty, 0);
    const last = buys.reduce((t, b) => Math.max(t, givenTime(b, now) || 0), it.removedAt || 0);
    if ((it.removedAt || given >= it.qty) && last && last < cutoff) drop.add(it.id);
  }
  // Notes about emails sent are only needed for a day.
  if (Array.isArray(state.notes)) state.notes = state.notes.filter(n => now - n.at < 2 * DAY);
  if (drop.size) {
    archive(state, state.buys.filter(b => drop.has(b.itemId)), now);
    state.items = state.items.filter(i => !drop.has(i.id));
    state.buys = state.buys.filter(b => !drop.has(b.itemId));
    state.chips = state.chips.filter(c => !drop.has(c.itemId));
  }
}
