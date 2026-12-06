// The name of this wish list, and who runs it.
//
// The admin sets the names on the People page (stored in settings). Until then they come
// from LISTS_TITLE and LISTS_SHORT_TITLE, or the defaults below. The admin's name is the
// name of the first person marked admin; the contact address for the page footer is
// LISTS_CONTACT_EMAIL, else LISTS_ADMIN_EMAIL.
export const DEFAULT_TITLE = 'Family Wish List';
export const DEFAULT_SHORT = 'Wish List';

export function siteInfo(state, person) {
  const s = (state && state.settings) || {};
  const admin = ((state && state.people) || []).find(p => p.admin);
  const title = s.title || process.env.LISTS_TITLE || DEFAULT_TITLE;
  // Someone on a branch (see rules.js) sees the branch's name, and its admins as the people
  // to ask, at their own addresses.
  const branch = person && person.branch ? branchInfo(state, (state.branches || []).find(b => b.id === person.branch)) : null;
  if (branch) return branch;
  return {
    title,
    shortTitle: s.shortTitle || process.env.LISTS_SHORT_TITLE || (s.title || process.env.LISTS_TITLE ? title : DEFAULT_SHORT),
    adminName: (admin && admin.name) || process.env.LISTS_ADMIN_NAME || 'the admin',
    contact: process.env.LISTS_CONTACT_EMAIL || process.env.LISTS_ADMIN_EMAIL || ''
  };
}

// A branch's names: its own title, and its admins ("Pat and Robin") with their addresses.
export function branchInfo(state, b) {
  if (!b) return null;
  const admins = b.admins.map(id => state.people.find(p => p.id === id)).filter(p => p && p.email);
  const names = admins.map(p => p.name);
  return {
    title: b.name, shortTitle: b.name,
    adminName: names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || 'the admin',
    contact: admins.map(p => p.email).join(','),
    emails: admins.map(p => p.email)
  };
}

// An Adobe Fonts web project id, for the SDC display face (Nickel Gothic). Optional.
export const adobeKit = () => (/^[a-z0-9]{5,12}$/.test(process.env.LISTS_ADOBE_FONTS_KIT || '') ? process.env.LISTS_ADOBE_FONTS_KIT : '');

// Where email comes from: LISTS_FROM, else "Short title <lists@your-domain>", using the
// domain of LISTS_ORIGIN without its first part (family.example.com -> example.com).
export function fromAddress(site) {
  if (process.env.LISTS_FROM) return process.env.LISTS_FROM;
  let host = 'example.com';
  try { host = new URL(process.env.LISTS_ORIGIN).hostname; } catch {}
  const parts = host.split('.');
  const domain = parts.length > 2 ? parts.slice(1).join('.') : host;
  return `${site.shortTitle.replace(/[<>"]/g, '')} <lists@${domain}>`;
}
