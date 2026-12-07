// Asking to join, who can see a list, name draws, and names from store links, driven in the
// browser the way people use them. People are seeded through the API; the steps under test
// are all clicks and typing.
import assert from 'node:assert/strict';
import { PHOTOS } from './paths.mjs';
import { chromium } from 'playwright';

const BASE = process.argv[2];
const errors = []; let n = 0;
const step = m => console.log(`  ok ${++n}. ${m}`);

class User {
  constructor(email) { this.email = email; this.cookie = ''; }
  async call(path, body) {
    const init = { method: body === undefined ? 'GET' : 'POST', headers: { Accept: 'application/json' }, redirect: 'manual' };
    if (this.cookie) init.headers.Cookie = this.cookie;
    if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(BASE + path, init);
    for (const c of res.headers.getSetCookie()) if (c.startsWith('wl_session=')) this.cookie = c.split(';')[0];
    const d = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`${path} ${res.status} ${JSON.stringify(d)}`);
    return d;
  }
  async signIn() {
    const r = await this.call('/api/lists/login', { email: this.email });
    await this.call('/api/lists/login', { email: this.email, code: r.dev.code });
    await this.call('/api/lists/data', { op: 'saveSetup', setup: 'done', tour: 'done' });
  }
  op(b) { return this.call('/api/lists/data', b); }
}

// ------------------------------------------------------------ seed
const john = new User('john@example.com');
await john.signIn();
const id = { John: (await john.call('/api/lists/data')).me.id };
for (const [name, email] of [['Jane', 'jane@example.com'], ['Mary', 'mary@example.com'], ['Carlos Garcia', 'carlos@example.com'], ['Maria Garcia', 'maria@example.com']]) {
  id[name] = (await john.op({ op: 'savePerson', name, email })).id;
}
const U = { Jane: new User('jane@example.com'), Mary: new User('mary@example.com'), Carlos: new User('carlos@example.com'), Maria: new User('maria@example.com') };
for (const u of Object.values(U)) await u.signIn();
id.Lucy = (await U.Carlos.op({ op: 'saveKid', name: 'Lucy', managers: [id['Maria Garcia']], parentsSee: true })).id;
const reel = (await U.Carlos.op({ op: 'addItem', ownerId: id['Carlos Garcia'], title: 'Fishing reel', price: '40' })).id;
await U.Carlos.op({ op: 'addItem', ownerId: id.Lucy, title: 'Paint set' });
await U.Mary.op({ op: 'buy', itemId: reel, qty: 1 });

const browser = await chromium.launch();
async function pageFor(user, { width = 1280, height = 900 } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  if (user) {
    const [k, v] = user.cookie.split('=');
    await ctx.addCookies([{ name: k, value: v, url: BASE, httpOnly: true, secure: true, sameSite: 'Lax' }]);
  }
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  return page;
}
const toast = (p, text) => p.locator('#toastText', { hasText: text }).waitFor();
const h1 = (p, name) => p.getByRole('heading', { level: 1, name }).waitFor();

// ------------------------------------------------------------ asking to join
{
  const p = await pageFor(null, { width: 390, height: 800 });
  await p.goto(BASE + '/lists', { waitUntil: 'networkidle' });
  await p.getByRole('button', { name: 'Not on the list yet? Ask to join' }).click();
  assert.equal(await p.evaluate(() => document.activeElement.id), 'rq-name', 'focus on the name');
  await p.getByRole('button', { name: 'Send my request' }).click();
  assert.equal(await p.locator('#rq-name-err').innerText(), 'Enter your name.');
  await p.getByLabel('Your name').fill('Cousin Pat');
  await p.getByLabel('Your email', { exact: true }).fill('pat@example.com');
  await p.getByLabel('How do you know the family? (optional)').fill('Jane\'s cousin');
  await p.getByRole('button', { name: 'Send my request' }).click();
  await p.locator('#signinStatus', { hasText: 'John will see your request' }).waitFor();
  assert.ok(await p.locator('#emailForm').isVisible(), 'back on the sign-in step');
  step('A relative asks to join from the sign-in page (name required), and is told John will see it');

  const s = await pageFor(john);
  await s.goto(BASE + '/lists?view=people', { waitUntil: 'networkidle' });
  await s.getByRole('heading', { name: 'Asking to join (1)' }).waitFor();
  assert.ok((await s.locator('.wl-group', { hasText: 'Asking to join' }).innerText()).includes('"Jane\'s cousin"'));
  await s.getByRole('button', { name: 'Add Cousin Pat' }).click();
  assert.equal(await s.locator('#pf-name').inputValue(), 'Cousin Pat');
  assert.equal(await s.locator('#pf-email').inputValue(), 'pat@example.com');
  await s.getByRole('button', { name: 'Add person' }).click();
  await toast(s, 'Cousin Pat was added.');
  assert.equal(await s.getByRole('heading', { name: /Asking to join/ }).count(), 0, 'the request is answered');
  step('John sees the request on People; Add fills the form with their name and email, and adding answers it');

  await p.getByRole('button', { name: 'Not on the list yet? Ask to join' }).click();
  await p.getByLabel('Your name').fill('Someone');
  await p.getByLabel('Your email', { exact: true }).fill('someone@example.com');
  await p.getByRole('button', { name: 'Send my request' }).click();
  await p.locator('#signinStatus', { hasText: 'will see your request' }).waitFor();
  await s.reload({ waitUntil: 'networkidle' });
  await s.getByRole('button', { name: 'Decline' }).click();
  await s.getByText("Decline Someone's request?").waitFor();
  await s.getByRole('button', { name: 'Yes, decline' }).click();
  await toast(s, 'Declined. Nothing is sent to Someone.');
  assert.equal(await s.getByRole('heading', { name: /Asking to join/ }).count(), 0);
  step('Decline clears a request from someone John does not know');
}

// ------------------------------------------------------------ who can see a list
{
  const d = await pageFor(U.Carlos, { width: 390, height: 800 });
  await d.goto(BASE + '/lists', { waitUntil: 'networkidle' });
  assert.ok((await d.locator('.wl-listhead').innerText()).includes('Everyone on the wish list can see your list.'));
  await d.getByRole('button', { name: 'Change who can see it' }).click();
  await d.getByLabel('Only the people I pick').check();
  for (const name of ['Jane', 'Cousin Pat']) await d.getByLabel(name, { exact: true }).check();
  assert.equal(await d.getByLabel('Mary', { exact: true }).isChecked(), false);
  assert.equal(await d.getByLabel('Maria Garcia', { exact: true }).count(), 1, 'every grown-up can be picked');
  await d.getByLabel("Use the same for Lucy's list").check();
  await d.getByRole('button', { name: 'Save' }).click();
  await toast(d, 'Saved. Only you, Jane, Cousin Pat and John can see your list.');
  assert.ok((await d.locator('.wl-listhead').innerText()).includes('Only you, Jane, Cousin Pat and John can see your list.'));
  step('Carlos shares his list with only Jane and Cousin Pat, and uses the same for Lucy\'s list');

  const t = await pageFor(U.Mary);
  await t.goto(BASE + '/lists', { waitUntil: 'networkidle' });
  const names = await t.locator('.wl-side').innerText();
  assert.ok(!names.includes('Carlos Garcia') && !names.includes('Lucy'), 'no Garcias in Mary\'s names: ' + names);
  assert.ok(names.includes('Maria Garcia'), 'Maria did not hide her list');
  await t.goto(BASE + `/lists?list=${id.Lucy}`, { waitUntil: 'networkidle' });
  await h1(t, 'My list');
  step('Mary does not see Carlos or Lucy at all, even by typing the address; Maria still shows');

  await t.goto(BASE + '/lists?view=shopping', { waitUntil: 'networkidle' });
  const row = t.locator('.wl-row', { hasText: 'Fishing reel' });
  assert.ok((await row.innerText()).includes('Carlos Garcia no longer shares this list with you'));
  assert.equal(await row.locator('a').count(), 0, 'no link to a page she cannot open');
  await row.getByRole('button', { name: 'It has been given' }).click();
  await toast(t, 'Marked given.');
  step('Mary\'s earlier purchase stays in My shopping, without a link, and she can still mark it given');

  await d.goto(BASE + `/lists?list=${id.Lucy}`, { waitUntil: 'networkidle' });
  assert.ok((await d.locator('.wl-listhead').innerText()).includes("Only Lucy's parents, Jane, Cousin Pat and John can see Lucy's list."));
  await d.getByRole('button', { name: 'Who can see it' }).click();
  await d.getByLabel('Everyone on the wish list').check();
  await d.getByRole('button', { name: 'Save' }).click();
  await toast(d, "Everyone on the wish list can see Lucy's list.");
  await t.goto(BASE + '/lists', { waitUntil: 'networkidle' });
  assert.ok((await t.locator('.wl-side').innerText()).includes('Lucy'), 'Lucy shows for Mary again');
  step('On Lucy\'s list, Who can see it switches her back to everyone, and Mary sees her again');

  const s = await pageFor(john);
  await s.goto(BASE + '/lists?view=people', { waitUntil: 'networkidle' });
  assert.ok((await s.locator('.wl-row', { hasText: 'carlos@example.com' }).innerText()).includes('Shared with 2 people'));
  step('People shows John who limited their list');
}

// ------------------------------------------------------------ drawing names
{
  const s = await pageFor(john, { width: 390, height: 800 });
  await s.goto(BASE + '/lists?view=draws', { waitUntil: 'networkidle' });
  await h1(s, 'Draw names');
  assert.ok(await s.getByText('No name draws yet.').isVisible());
  await s.getByRole('button', { name: 'Start a name draw' }).click();
  await s.getByRole('button', { name: 'Save the draw' }).click();
  assert.equal(await s.locator('#df-name-err').innerText(), 'Give the draw a name, like Christmas 2026.');
  await s.getByLabel('Name of the draw').fill('Christmas 2026');
  await s.getByLabel('Spending limit (optional)').fill('$30');
  await s.getByLabel('Give gifts by (optional)').fill('2026-12-24');
  for (const name of ['Jane', 'Mary', 'Carlos Garcia', 'Maria Garcia', 'Lucy (kid)']) await s.getByLabel(name, { exact: true }).check();
  await s.locator('#df-a').selectOption({ label: 'John' });
  await s.locator('#df-b').selectOption({ label: 'Jane' });
  await s.getByRole('button', { name: 'Keep apart', exact: true }).click();
  assert.ok((await s.locator('.wl-apart').innerText()).includes('John and Jane'));
  await s.getByRole('button', { name: 'Save the draw' }).click();
  await toast(s, 'Christmas 2026 is ready. Tap Draw names when everyone is in.');
  const card = s.locator('.wl-draw', { hasText: 'Christmas 2026' });
  assert.ok((await card.innerText()).includes('Spending limit $30') && (await card.innerText()).includes('Give by December 24'));
  assert.ok((await card.innerText()).includes('Names have not been drawn yet.'));
  step('John starts a draw: name required, six people with a kid, a $30 limit, a date, and John and Jane kept apart');

  await card.getByRole('button', { name: 'Draw names' }).click();
  await toast(s, 'Names are drawn.');
  const mine = await card.locator('.wl-match').innerText();
  assert.ok(/^You are giving to (Mary|Carlos Garcia|Maria Garcia|Lucy)\.$/.test(mine), 'John sees only his own match: ' + mine);
  assert.equal(await card.locator('.wl-match').count(), 1, 'one line for John, nobody else\'s');
  step(`Draw names shows John one line, his own: "${mine}"`);

  const dp = await pageFor(U.Carlos, { width: 390, height: 800 });
  await dp.goto(BASE + '/lists?view=draws', { waitUntil: 'networkidle' });
  const lines = await dp.locator('.wl-match').allInnerTexts();
  assert.equal(lines.length, 2, 'Carlos sees his own match and Lucy\'s: ' + lines.join(' | '));
  assert.ok(lines[1].startsWith('Lucy is giving to') && !/Carlos Garcia|Maria Garcia/.test(lines[1]), 'Lucy never draws her parents');
  assert.ok(!/Lucy\.$|Maria Garcia\.$/.test(lines[0]), 'Carlos draws neither his kid nor Maria, who shares a kid with him');
  const to = await dp.locator('.wl-match a').first().innerText();
  await dp.locator('.wl-match a').first().click();
  await h1(dp, to === 'John' ? "John's list" : `${to}'s list`);
  step(`Carlos sees his match and Lucy's (${lines.join('; ')}), and the name opens that list`);

  await card.getByRole('button', { name: 'Draw again' }).click();
  await s.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await card.locator('.wl-match').innerText(), mine, 'Cancel keeps the names');
  await card.getByRole('button', { name: 'Draw again' }).click();
  await s.getByRole('button', { name: 'Yes, draw again' }).click();
  await toast(s, 'Names are drawn again.');
  step('Draw again asks first; Cancel keeps everyone\'s names');

  await card.getByRole('button', { name: 'Edit' }).click();
  assert.ok(await s.getByText('Names are already drawn.').isVisible());
  await s.getByLabel('Mary', { exact: true }).uncheck();
  await s.getByRole('button', { name: 'Save' }).click();
  await toast(s, 'Saved.');
  assert.ok((await s.locator('.wl-draw').innerText()).includes('names need to be drawn again'));
  step('Taking Mary out after the draw warns first, then asks for a new draw');

  const t = await pageFor(U.Mary);
  await t.goto(BASE + '/lists?view=draws', { waitUntil: 'networkidle' });
  assert.ok(await t.getByText('No name draws yet.').isVisible(), 'Mary is no longer in it');
  await s.locator('.wl-draw').getByRole('button', { name: 'Remove this draw' }).click();
  await s.getByRole('button', { name: 'Yes, remove it' }).click();
  await toast(s, 'Christmas 2026 was removed.');
  assert.ok(await s.getByText('No name draws yet.').isVisible());
  step('Remove this draw asks first, then it is gone');
}

// ------------------------------------------------------------ a pasted store link the store will not let us read
{
  const a = await pageFor(U.Jane, { width: 390, height: 800 });
  await a.goto(BASE + '/lists', { waitUntil: 'networkidle' });
  await a.getByRole('button', { name: 'Add a gift' }).click();
  // A local address stands in for a store that says no: the lookup is refused, and the
  // name still comes from the link.
  await a.getByLabel('Store link').fill('http://127.0.0.1:9/p/threshold-fleece-throw-blanket/-/A-81234567');
  await a.getByRole('button', { name: 'Get details from the link' }).click();
  await a.locator('#toastText', { hasText: 'The name was filled in from the link' }).waitFor();
  assert.equal(await a.getByLabel('What is it?').inputValue(), 'Threshold Fleece Throw Blanket');
  step('A store that refuses the lookup still gets its name filled in, from the link alone');

  // The link is checked too: a bare number address over http gets a warning under Store link.
  const box = a.locator('#f-url-check');
  assert.equal(await box.locator('.wl-linkcheck__title').innerText(), 'This link looks unsafe');
  const said = await box.innerText();
  assert.ok(/number instead of a website name/.test(said) && /not secure/.test(said), 'says why: ' + said);
  assert.ok((await a.getByLabel('Store link').getAttribute('aria-describedby')).includes('f-url-check'), 'the warning is tied to the field');
  assert.ok(/This link looks unsafe/.test(await a.locator('#toastText').innerText()), 'and the message points to it');

  // No picture came back, so the question to add one sits right under the link, with focus on it.
  assert.ok((await a.locator('#fa-q').innerText()).includes('Would you like to add one yourself?'));
  assert.equal(await a.evaluate(() => document.activeElement.id), 'fa-file', 'focus moves to Choose a photo, right there');
  assert.equal(await a.getByRole('button', { name: 'Choose a photo' }).or(a.getByLabel('Choose a photo')).count() > 0, true);
  await a.getByRole('button', { name: 'Use a link to a picture' }).click();
  await a.getByLabel('Link to the picture').fill('not a link');
  await a.getByRole('button', { name: 'Use this picture' }).click();
  await a.locator('#fa-url-err', { hasText: 'Paste the whole link to the picture' }).waitFor();
  await a.getByLabel('Link to the picture').fill('https://127.0.0.1:9/no-such-picture.png');
  await a.getByLabel('Link to the picture').press('Enter');
  await a.locator('#fa-url-err', { hasText: 'did not load here' }).waitFor();
  assert.equal(await a.locator('.wl-card', { hasText: 'Threshold Fleece' }).count(), 0, 'Enter in the picture link does not send the gift form');
  await a.locator('#fa-file').setInputFiles(`${PHOTOS}/snoopy.png`);
  await a.locator('#toastText', { hasText: 'Photo added.' }).waitFor();
  await a.locator('#fa-box img').waitFor();
  assert.ok((await a.locator('#fa-box').innerText()).includes('Photo added. It shows on the gift.'));
  step('No picture from the store: Choose a photo or a link to a picture, right under the link; a bad picture link says so');
  await a.getByLabel('Store link').fill('https://www.lego.com/en-us/product/millennium-falcon-75192');
  assert.equal(await box.count(), 0, 'changing the link takes the old warning away');
  assert.equal(await a.locator('#fa-box').count(), 0, 'and the photo note about the old link');
  await a.getByRole('button', { name: 'Cancel' }).click();

  // Moving on while a pasted link is looked up: the page stays where the person is.
  await a.getByRole('button', { name: 'Add a gift' }).click();
  await a.getByLabel('Store link').fill('http://127.0.0.1:9/p/knit-beanie/-/A-123');
  // Scroll down to the photo section, then tap it: leaving the link starts the lookup.
  const top = () => a.evaluate(() => document.getElementById('f-more-sum').getBoundingClientRect().top);
  await a.evaluate(() => document.getElementById('f-more-sum').scrollIntoView({ block: 'center' }));
  const before = await top();
  await a.evaluate(() => document.getElementById('f-more-sum').focus({ preventScroll: true }));
  await a.locator('#fa-box').waitFor();
  await a.waitForTimeout(200);
  const after = await top();
  assert.ok(Math.abs(after - before) < 3, `the photo section stays put on screen (${before} then ${after})`);
  assert.equal(await a.evaluate(() => document.activeElement.id), 'f-more-sum', 'and keeps focus');
  await a.getByRole('button', { name: 'Cancel' }).click();
  step('Moving on while a pasted link is looked up: the page does not jump, and focus stays put');
  step('A link that looks unsafe gets a warning under Store link, with the reasons; changing the link clears it');
}

// ------------------------------------------------------------ sending a list by text or email
{
  const a = await pageFor(U.Jane, { width: 390, height: 800 });
  await a.goto(BASE + '/lists', { waitUntil: 'networkidle' });
  await a.getByRole('button', { name: 'Share by text, WhatsApp or email' }).click();
  await a.getByRole('heading', { name: 'Share by text, WhatsApp or email' }).waitFor();
  const text = await a.getByRole('link', { name: 'Send a text' }).getAttribute('href');
  const mail = await a.getByRole('link', { name: 'Send an email' }).getAttribute('href');
  const wa = await a.getByRole('link', { name: /Send on WhatsApp/ }).getAttribute('href');
  const listUrl = `${BASE}/lists?list=${id.Jane}`;
  assert.ok(text.startsWith('sms:') && decodeURIComponent(text).includes(listUrl), 'the text carries the link: ' + text);
  assert.ok(wa.startsWith('https://wa.me/?text=') && decodeURIComponent(wa).includes(listUrl), 'so does WhatsApp: ' + wa);
  assert.ok(mail.startsWith('mailto:?subject=My%20wish%20list') && decodeURIComponent(mail).includes(listUrl), 'so does the email: ' + mail);
  assert.equal(await a.locator('section[aria-labelledby="sendH"]').locator('input, textarea').count(), 0, 'no box to copy a link from');
  assert.equal(await a.getByRole('button', { name: /copy/i }).count(), 0, 'and no copy button');
  assert.equal(await a.evaluate(() => document.activeElement.id), 'sendText');
  await a.getByRole('button', { name: 'Done' }).click();
  assert.equal(await a.evaluate(() => document.activeElement.id), 'sendBtn', 'Done puts focus back');
  step('Share by text, WhatsApp or email offers all three with the link written in, and nothing to copy');
}

// ------------------------------------------------------------ going in together, and gift history
{
  const kayak = (await U.Mary.op({ op: 'addItem', ownerId: id.Mary, title: 'Kayak', price: '600', qty: 1 })).id;
  const a = await pageFor(U.Jane, { width: 390, height: 844 });
  await a.goto(BASE + `/lists?item=${kayak}`, { waitUntil: 'networkidle' });
  await a.getByRole('button', { name: 'Go in together' }).click();
  await a.getByLabel('How much will you put in? (dollars)').fill('100');
  await a.getByRole('button', { name: 'Save my amount' }).click();
  await toast(a, 'Saved. Whoever buys it taps I bought this.');
  await a.getByRole('button', { name: 'Ask others to go in' }).click();
  await a.getByRole('heading', { name: 'Ask others to go in' }).waitFor();
  await a.locator('input[name="ask-who"]').first().waitFor();
  const offered = await a.locator('fieldset label').allInnerTexts();
  assert.ok(!offered.some(t => t.startsWith('Mary')), 'Mary, whose list it is, is never offered: ' + offered.join(' | '));
  await a.getByRole('button', { name: 'Email them' }).click();
  await a.locator('#ask-err', { hasText: 'Pick at least one person to ask.' }).waitFor();
  await a.getByLabel('Maria Garcia').check();
  assert.equal(await a.locator('#ask-err').count(), 0, 'the error goes once someone is picked');
  const wa = await a.getByRole('link', { name: /Send on WhatsApp/ }).getAttribute('href');
  assert.ok(decodeURIComponent(wa).includes(`/lists?item=${kayak}`), 'WhatsApp, text and email carry the gift\'s link');
  await a.getByRole('button', { name: 'Email them' }).click();
  await toast(a, 'Asked Maria Garcia. They get an email with a link to this gift.');
  step('Jane goes in on the kayak, then asks Maria by email (Mary is never offered); text, WhatsApp and email carry the link too');

  await U.Maria.op({ op: 'chip', itemId: kayak, amount: '75' });
  await a.goto(BASE + '/lists?view=shopping', { waitUntil: 'networkidle' });
  const row = a.locator('.wl-row', { hasText: 'toward Kayak' });
  assert.ok((await row.innerText()).includes('New: Maria Garcia'), 'My shopping marks Maria as new: ' + await row.innerText());
  assert.ok((await row.innerText()).includes('With Maria Garcia: $175 of $600 so far.'));
  await a.goto(BASE + `/lists?item=${kayak}`, { waitUntil: 'networkidle' });
  assert.ok((await a.locator('.wl-chipin').innerText()).includes('New'), 'the gift marks her new too');
  await a.goto(BASE + '/lists?view=shopping', { waitUntil: 'networkidle' });
  assert.equal(await a.locator('.wl-row', { hasText: 'toward Kayak' }).getByText('New:').count(), 0, 'once the gift is opened, New goes');
  const sw = a.getByLabel('Email me when someone asks me to go in on a gift, or joins one I am going in on');
  assert.ok(await sw.isChecked(), 'the emails are on to start with');
  await sw.uncheck();
  await toast(a, 'Saved. You will not get these emails.');
  assert.equal(await a.getByLabel('Email me when someone asks me to go in on a gift, or joins one I am going in on').isChecked(), false);
  await a.getByLabel('Email me when someone asks me to go in on a gift, or joins one I am going in on').check();
  step('Maria goes in: My shopping and the gift mark her New until Jane opens it; the email switch saves');

  // After you buy: one main button, Undo beside the purchase line, the store as a plain link.
  const hat = (await U.Mary.op({ op: 'addItem', ownerId: id.Mary, title: 'Wool hat', price: '20', qty: 2,
    url: 'https://www.rei.com/product/1/wool-hat' })).id;
  await a.goto(BASE + `/lists?item=${hat}`, { waitUntil: 'networkidle' });
  await a.getByRole('button', { name: 'I bought this', exact: true }).click();
  await a.getByRole('button', { name: /^Save/ }).click();
  await a.locator('#givenBtn').waitFor();
  const filled = await a.locator('.wl-stack .sdc-btn--primary').allInnerTexts();
  assert.deepEqual(filled, ['It has been given'], 'one main button, the next step: ' + filled.join(' | '));
  assert.ok(await a.locator('.wl-detail__fact', { hasText: 'You marked it bought' }).getByRole('button', { name: 'Undo, I did not buy it' }).isVisible(),
    'Undo sits with the purchase line');
  assert.equal(await a.getByRole('link', { name: /Open it at REI/ }).count(), 1, 'the store is a plain link now');
  step('After buying, the gift page has one main button, It has been given; Undo sits beside the purchase line');

  await a.getByRole('button', { name: 'It has been given' }).click();
  await a.getByRole('button', { name: 'Yes, it has been given' }).click();
  await a.goto(BASE + '/lists?view=shopping', { waitUntil: 'networkidle' });
  const hist = await a.locator('section[aria-labelledby="histH"]').innerText();
  assert.ok(hist.includes('Mary') && hist.includes('Wool hat'), 'Gift history lists the hat under Mary: ' + hist);
  await a.goto(BASE + `/lists?list=${id.Mary}`, { waitUntil: 'networkidle' });
  assert.ok((await a.locator('.wl-listhead').innerText()).includes('You gave Mary before: Wool hat'), 'her list reminds Jane what she gave');
  step('Given gifts go into Gift history on My shopping, and the person\'s list says what you gave them before');
  await U.Mary.op({ op: 'removeItem', id: kayak });
}

// ------------------------------------------------------------ how many, and notes, on each gift
{
  const a = await pageFor(U.Jane, { width: 390, height: 800 });
  await a.goto(BASE + '/lists', { waitUntil: 'networkidle' });
  await a.getByRole('button', { name: 'Add a gift' }).click();
  assert.ok(await a.getByLabel('How many').isVisible() && await a.getByLabel('Notes (optional)').isVisible(),
    'How many and Notes are in view, nothing to open first');
  await a.getByLabel('What is it?').fill('Wool socks');
  await a.getByLabel('How many').selectOption('3');
  await a.getByLabel('Notes (optional)').fill('Size L, any color but pink.\nThe thick hiking kind.');
  await a.getByRole('button', { name: 'Add to the list' }).click();
  await toast(a, 'Added to your list.');
  const mine = a.locator('.wl-card', { hasText: 'Wool socks' });
  assert.ok((await mine.innerText()).includes('Wants 3') && (await mine.locator('.wl-card__note').innerText()).startsWith('Size L, any color but pink.'),
    'the card shows how many and the start of the note');

  const j = await pageFor(john);
  await j.goto(BASE + `/lists?list=${id.Jane}`, { waitUntil: 'networkidle' });
  const theirs = j.locator('.wl-card', { hasText: 'Wool socks' });
  assert.ok((await theirs.locator('.wl-card__note').innerText()).includes('any color but pink'), 'shoppers see the note on the card');
  await theirs.locator('.wl-card__link').click();
  await j.getByRole('heading', { level: 2, name: 'Notes' }).waitFor();
  assert.equal(await j.locator('.wl-detail__note').innerText(), 'Size L, any color but pink.\nThe thick hiking kind.');
  assert.ok((await j.locator('.wl-detail__body').innerText()).includes('Wants 3. 3 still needed.'));
  step('Jane adds 3 wool socks with a note, both in view on the form; the card and the item page show them to John');
}

// ------------------------------------------------------------ one gift for only some people
{
  const a = await pageFor(U.Jane, { width: 390, height: 800 });
  await a.goto(BASE + '/lists', { waitUntil: 'networkidle' });
  await a.getByRole('button', { name: 'Add a gift' }).click();
  await a.getByLabel('What is it?').fill('Concert tickets');
  assert.ok(await a.getByLabel('Everyone who can see this list').isChecked(), 'everyone is the default');
  await a.getByLabel('Only the people I pick').check();
  assert.equal(await a.getByLabel('Jane', { exact: true }).count(), 0, 'you are not offered to yourself');
  await a.getByLabel('Mary', { exact: true }).check();
  assert.ok((await a.locator('form:has(#f-save)').innerText()).includes('Anyone who already bought it keeps seeing it.'));
  assert.equal(await a.getByLabel('John', { exact: true }).count(), 1, 'the admin can be picked like anyone else');
  assert.ok((await a.locator('form:has(#f-save)').innerText()).includes('John sees it only if you pick John.'), 'and the form says so');
  await a.getByRole('button', { name: 'Add to the list' }).click();
  await toast(a, 'Added to your list.');
  const mine = a.locator('.wl-card', { hasText: 'Concert tickets' });
  assert.ok((await mine.innerText()).includes('Shown only to Mary'), 'Jane\'s card says who sees it');
  const johnSees = (await john.call('/api/lists/data')).items.some(i => i.title === 'Concert tickets');
  assert.equal(johnSees, false, 'John, the admin, was not picked, so he never receives it');
  step('Jane adds concert tickets shown only to Mary; her card says "Shown only to Mary", and John, the admin, does not get it');

  const m = await pageFor(U.Mary);
  await m.goto(BASE + `/lists?list=${id.Jane}`, { waitUntil: 'networkidle' });
  const seen = m.locator('.wl-card', { hasText: 'Concert tickets' });
  assert.ok((await seen.innerText()).includes('Shown only to some people') && !(await seen.innerText()).includes('Mary'),
    'Mary sees it, told it is limited, without the names');
  const c = await pageFor(U.Carlos);
  await c.goto(BASE + `/lists?list=${id.Jane}`, { waitUntil: 'networkidle' });
  assert.equal(await c.locator('.wl-card', { hasText: 'Concert tickets' }).count(), 0, 'Carlos does not see it');
  step('Mary sees it marked "Shown only to some people"; Carlos does not see it at all');

  await mine.locator('.wl-card__link').click();
  await a.getByRole('button', { name: 'Edit' }).click();
  assert.ok(await a.getByLabel('Only the people I pick').isChecked() && await a.getByLabel('Mary', { exact: true }).isChecked(), 'the edit form keeps the choice');
  await a.getByLabel('Everyone who can see this list').check();
  await a.getByRole('button', { name: 'Save changes' }).click();
  await a.locator('#toastText').waitFor();
  await c.reload({ waitUntil: 'networkidle' });
  assert.equal(await c.locator('.wl-card', { hasText: 'Concert tickets' }).count(), 1, 'Carlos sees it once it is for everyone');
  step('Editing it back to everyone who can see the list shows it to Carlos');
}

// ------------------------------------------------------------ the names of this wish list
{
  const s = await pageFor(john);
  await s.goto(BASE + '/lists?view=people', { waitUntil: 'networkidle' });
  assert.equal(await s.locator('.wl-bar__name').innerText(), 'Wish List', 'the default short name');
  await s.getByLabel('Full name').fill('Smith Family and Friends Wish List');
  await s.getByLabel('Short name').fill('Smith Wish List');
  await s.getByRole('button', { name: 'Save names' }).click();
  await toast(s, 'Saved. The new names show on every page and in emails.');
  assert.equal(await s.locator('.wl-bar__name').innerText(), 'Smith Wish List');
  assert.ok((await s.title()).endsWith('· Smith Wish List'));
  const out = await pageFor(null, { width: 390, height: 800 });
  await out.goto(BASE + '/lists', { waitUntil: 'networkidle' });
  await out.locator('#welcomeH', { hasText: 'Smith Family and Friends Wish List' }).waitFor();
  assert.equal(await out.locator('#email-hint').innerText(), 'The address John added for you. No password needed.');
  assert.equal(await out.locator('#mailAdmin').innerText(), 'Email John');
  assert.equal(await out.locator('#mailAdmin').getAttribute('href'), 'mailto:john@example.com');
  step('John names the wish list on People; the bar, the tab and the sign-in page use it, and the footer emails him');
}

await browser.close();
assert.deepEqual(errors, [], 'page errors: ' + errors.join(' | '));
console.log(`\nFAMILY: all ${n} steps passed, no page errors`);
