// GET -> the names the sign-in page shows before anyone signs in: the wish list's title,
// its short name, the admin's first name, the contact address (hex, so it is not plain text
// in the page), and an Adobe Fonts kit id if one is set. Nothing private.
import { json } from '../http.js';
import { readState } from '../store.js';
import { siteInfo, branchInfo, adobeKit } from '../site.js';

// GET ?join=<key> -> the same, for a branch's own sign-in link: its name and its admins.
export async function GET(request) {
  let state = null;
  try { ({ state } = await readState()); } catch { state = null; }
  let join = '';
  try { join = new URL(request.url).searchParams.get('join') || ''; } catch {}
  const branch = state && /^[a-f0-9]{12}$/.test(join) ? (state.branches || []).find(b => b.key === join) : null;
  const site = branch ? branchInfo(state, branch) : siteInfo(state);
  return json({
    title: site.title, shortTitle: site.shortTitle, adminName: site.adminName,
    contactHex: Buffer.from(site.contact || '').toString('hex'), adobeKit: adobeKit(), ...(branch ? { branch: true } : {})
  });
}
