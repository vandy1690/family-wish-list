// Branches, run against the local dev server: a separate circle inside the wish list, run by
// grown-ups from the main family, whose people see only the lists it shares (rules.js).
import assert from 'node:assert/strict';

const BASE = process.argv[2] || 'http://localhost:4350';
let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); passed++; };
const step = text => console.log('  ok ' + text);

class User {
  constructor(email) { this.email = email; this.cookie = ''; }
  async call(path, body) {
    const init = { method: body === undefined ? 'GET' : 'POST', headers: { Accept: 'application/json' } };
    if (this.cookie) init.headers.Cookie = this.cookie;
    if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(BASE + path, init);
    for (const c of res.headers.getSetCookie()) if (c.startsWith('wl_session=')) this.cookie = c.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  }
  async signIn() {
    const r = await this.call('/api/lists/login', { email: this.email });
    assert.ok(r.data && r.data.dev, `no dev code for ${this.email}`);
    const c = await this.call('/api/lists/login', { email: this.email, code: r.data.dev.code });
    assert.equal(c.status, 200, `code ${this.email}`);
  }
  data() { return this.call('/api/lists/data').then(r => r.data); }
  op(body) { return this.call('/api/lists/data', body); }
}
const names = d => d.people.map(p => p.name).sort();

// The main family, and the Smiths in it.
const john = new User('john@example.com');
await john.signIn();
const id = {};
for (const [name, email] of [['Jane', 'jane@example.com'], ['Pat', 'pat@example.com'], ['Robin', 'robin@example.com'], ['Lee', 'lee@example.com']]) {
  id[name] = (await john.op({ op: 'savePerson', name, email })).data.id;
}
id.Ivy = (await john.op({ op: 'savePerson', name: 'Ivy', email: '', managers: [id.Pat, id.Robin] })).data.id;
const jane = new User('jane@example.com'), pat = new User('pat@example.com'), robin = new User('robin@example.com');
for (const u of [jane, pat, robin]) await u.signIn();
const janeGift = (await jane.op({ op: 'addItem', ownerId: id.Jane, title: 'Jane scarf' })).data.id;
const patGift = (await pat.op({ op: 'addItem', ownerId: id.Pat, title: 'Pat mug' })).data.id;
const patGrill = (await pat.op({ op: 'addItem', ownerId: id.Pat, title: 'Pat grill', price: '300' })).data.id;
ok(janeGift && patGift, 'gifts added');

// Setting up a branch is for the top admin.
let r = await jane.op({ op: 'saveBranch', name: 'Nope', admins: [id.Jane], shared: [] });
ok(r.status === 403, 'someone else cannot set up a branch');
r = await john.op({ op: 'saveBranch', name: "Smith Friends and Family", admins: [id.Pat, id.Robin], shared: [id.Lee] });
ok(r.status === 200 && r.data.branches.length === 1, 'John sets up the branch');
const branch = r.data.branches[0];
ok(/^[a-f0-9]{12}$/.test(branch.key), 'it gets a sign-in key');
ok(branch.lists.includes(id.Ivy) && branch.kept.includes(id.Ivy), 'the kids its admins keep are shared without asking');
step('John sets up Smith Friends and Family, run by Pat and Robin; Ivy comes along as their kid');

// Its own sign-in link names it and its admins, and a request there goes to them.
const cfg = await (await fetch(`${BASE}/api/lists/config?join=${branch.key}`)).json();
ok(cfg.title === "Smith Friends and Family" && cfg.adminName === 'Pat and Robin', 'branch sign-in names ' + JSON.stringify(cfg));
const plain = await (await fetch(`${BASE}/api/lists/config`)).json();
ok(plain.title !== cfg.title, 'the main sign-in page keeps its own name');
const bad = await (await fetch(`${BASE}/api/lists/config?join=000000000000`)).json();
ok(bad.title === plain.title, 'a wrong key gives away nothing');
const stranger = new User('bob@example.com');
r = await stranger.call('/api/lists/request', { name: 'Bob', email: 'bob@example.com', note: 'Friend of Pat', join: branch.key });
ok(r.status === 200 && /Pat and Robin will see/.test(r.data.message), 'Bob is told Pat and Robin will see it: ' + r.data.message);
ok((await pat.data()).requests.some(x => x.email === 'bob@example.com'), 'Pat sees Bob\'s request');
ok((await robin.data()).requests.some(x => x.email === 'bob@example.com'), 'Robin sees it too');
ok((await john.data()).requests.some(x => x.email === 'bob@example.com' && x.branch === branch.id), 'John, the top admin, sees it, marked for the branch');
ok(!('requests' in (await jane.data())), 'Jane does not');
step('Bob asks to join from the branch\'s own link; Pat, Robin and John see it, Jane does not');

// Pat adds people to his branch, and only to his branch.
r = await pat.op({ op: 'savePerson', name: 'Bob', email: 'bob@example.com', admin: true, branch: branch.id });
ok(r.status === 200, 'Pat adds Bob'); id.Bob = r.data.id;
ok(!(await pat.data()).requests.length, 'adding Bob answers his request');
r = await pat.op({ op: 'savePerson', name: 'Cara', email: 'cara@example.com' });
ok(r.status === 403, 'Pat cannot add someone to the main family');
r = await pat.op({ op: 'savePerson', name: 'Cara', email: 'cara@example.com', branch: branch.id });
ok(r.status === 200, 'Pat adds Cara'); id.Cara = r.data.id;
r = await pat.op({ op: 'savePerson', id: id.Jane, name: 'Jane', email: 'jane@example.com', branch: branch.id });
ok(r.status === 403, 'Pat cannot edit or move someone in the main family');
const patView = await pat.data();
ok(patView.people.find(p => p.id === id.Bob).email === 'bob@example.com', 'Pat sees Bob\'s email, to manage him');
step('Pat adds Bob and Cara to the branch (never as admins); he cannot touch the main family');

// What Bob sees: the shared lists, never the main family, never Cara.
const bob = new User('bob@example.com'), cara = new User('cara@example.com');
await bob.signIn(); await cara.signIn();
let bv = await bob.data();
ok(!bv.me.admin && bv.me.branch && bv.me.branch.name === "Smith Friends and Family", 'Bob is on the branch');
assert.deepEqual(names(bv), ['Bob', 'Ivy', 'Lee', 'Pat', 'Robin'], 'Bob sees ' + names(bv));
passed++;
ok(bv.members.every(m => [id.Bob, id.Pat, id.Robin, id.Lee].includes(m.id)), 'Bob is only offered names he knows: ' + bv.members.map(m => m.name));
ok(bv.site.title === "Smith Friends and Family" && bv.site.adminName === 'Pat and Robin', 'his bar and emails name the branch');
ok(Buffer.from(bv.site.contactHex, 'hex').toString() === 'pat@example.com,robin@example.com', 'his Questions link writes to Pat and Robin');
ok(!('requests' in bv) && !('branches' in bv), 'Bob gets no People page');
ok(bv.items.some(i => i.id === patGift) && !bv.items.some(i => i.id === janeGift), 'Bob sees Pat\'s gift, not Jane\'s');
r = await bob.op({ op: 'buy', itemId: patGift, qty: 1 });
ok(r.status === 200, 'Bob buys Pat\'s mug');
r = await bob.op({ op: 'addItem', ownerId: id.Jane, title: 'Sneaky idea' });
ok(r.status === 403, 'Bob cannot add to Jane\'s list');
step('Bob sees Pat, Robin, Lee and Ivy only; not Jane, not Cara; his pages name the branch');

// The main family never sees the branch's people.
const jv = await jane.data();
ok(!names(jv).includes('Bob') && !names(jv).includes('Cara'), 'Jane does not see Bob or Cara');
ok(!jv.members.some(m => m.id === id.Bob), 'Bob is not offered to Jane');
r = await jane.op({ op: 'askChip', itemId: patGrill, people: [id.Bob] });
ok(r.status === 400, 'Jane cannot email Bob about a gift');
r = await bob.op({ op: 'askChip', itemId: patGrill, people: [id.Jane, id.Cara] });
ok(r.status === 400, 'Bob cannot email Jane or Cara');
r = await bob.op({ op: 'askChip', itemId: patGrill, people: [id.Robin] });
ok(r.status === 200 && r.data.notified.includes('Robin'), 'but Bob can ask Robin to go in');
ok(names(await john.data()).includes('Bob'), 'John, the top admin, sees everyone');
step('Jane never sees or reaches the branch\'s people; John sees everyone');

// Bob adds his own kid: on the branch, kept by Bob, seen by Pat and Robin, not by Jane.
r = await bob.op({ op: 'saveKid', name: 'Timmy', managers: [id.Jane] });
ok(r.status === 200, 'Bob adds Timmy'); id.Timmy = r.data.id;
ok((await bob.data()).people.find(p => p.id === id.Timmy).keptBy.join() === 'Bob', 'Jane could not be made Timmy\'s parent');
ok(names(await pat.data()).includes('Timmy') && !names(await jane.data()).includes('Timmy'), 'Pat sees Timmy, Jane does not');
r = await bob.op({ op: 'savePerson', name: 'Dan', email: 'dan@example.com', branch: branch.id });
ok(r.status === 403, 'Bob cannot add people');
r = await bob.op({ op: 'removePerson', id: id.Cara });
ok(r.status === 403, 'Bob cannot remove people');
step('Bob adds his son Timmy, who stays on the branch; Bob cannot add or remove people');

// A new kid of Robin's joins the branch by itself; Pat can share another list or stop.
r = await robin.op({ op: 'saveKid', name: 'Rose', managers: [id.Pat] });
ok(r.status === 200, 'Robin adds Rose'); id.Rose = r.data.id;
ok(names(await bob.data()).includes('Rose'), 'Bob sees Rose as soon as her list exists');
r = await pat.op({ op: 'saveBranch', id: branch.id, name: "Smith Friends and Family", admins: [id.Pat], shared: [id.Lee, id.Jane] });
ok(r.status === 200 && r.data.branches[0].admins.length === 2, 'Pat can change what is shared, not who runs it');
ok(names(await bob.data()).includes('Jane'), 'sharing Jane shows her to Bob');
await pat.op({ op: 'saveBranch', id: branch.id, name: "Smith Friends and Family", shared: [id.Lee] });
ok(!names(await bob.data()).includes('Jane'), 'and unsharing hides her again');
step('Rose is shared the moment Robin makes her list; Pat can share Jane and take it back');

// Removing and signing out, by the branch's admins.
r = await robin.op({ op: 'signOutPerson', id: id.Cara });
ok(r.status === 200 && (await cara.call('/api/lists/data')).status === 401, 'Robin signs Cara out');
r = await robin.op({ op: 'removePerson', id: id.Cara });
ok(r.status === 200 && !names(await pat.data()).includes('Cara'), 'Robin removes Cara');
r = await pat.op({ op: 'removePerson', id: id.Jane });
ok(r.status === 403, 'Pat cannot remove Jane');
r = await john.op({ op: 'removeBranch', id: branch.id });
ok(r.status === 400, 'a branch with people cannot be removed');
r = await john.op({ op: 'savePerson', id: id.Pat, name: 'Pat', email: 'pat@example.com', branch: branch.id });
ok(r.status === 400, 'someone who runs a branch stays in the main family');
step('Robin signs out and removes Cara; Pat cannot remove Jane; John cannot remove a branch that has people');

console.log(`\nBRANCHES: all ${passed} checks passed`);
