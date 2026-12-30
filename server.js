// Run: ADMIN_PASSWORD=yourpassword node server.js   (Node 18+, no packages needed)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PASS = process.env.ADMIN_PASSWORD, PORT = process.env.PORT || 3000;
if (!PASS || PASS.length < 8) { console.error('Set ADMIN_PASSWORD (at least 8 characters).'); process.exit(1); }
const FILE = path.join(__dirname, 'data.json');
let db = { settings: { title: 'Class test', minutes: 30, count: 10, pass: 40, marks: 1, negative: 0, code: '', open: false, shuffleQ: true, shuffleO: true, review: false }, questions: [], attempts: [] };
if (fs.existsSync(FILE)) db = JSON.parse(fs.readFileSync(FILE));
const save = () => {
  const dir = path.join(__dirname, 'backups'), day = path.join(dir, `data-${new Date().toISOString().slice(0, 10)}.json`);
  if (fs.existsSync(FILE) && !fs.existsSync(day)) { fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(FILE, day); }
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(db)); fs.renameSync(FILE + '.tmp', FILE); };
const id = () => crypto.randomBytes(16).toString('hex');
if (!db.exams) { // upgrades older data: the old exam becomes the first exam
  if (fs.existsSync(FILE)) fs.copyFileSync(FILE, FILE + '.backup');
  const first = id();
  db = { exams: [{ id: first, settings: db.settings, questions: db.questions }], attempts: db.attempts.map(a => ({ ...a, exam: first })) };
  save();
}
const hash = s => crypto.createHash('sha256').update(String(s)).digest();
const sessions = new Map(), fails = new Map();
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const fail = (m, s = 400) => { throw Object.assign(new Error(m), { status: s }); };

function grade(a) {
  if (a.done) return;
  let right = 0, wrong = 0;
  a.paper.forEach((q, i) => { const c = [].concat(a.answers[i] ?? []); if (!c.length) return; String([...c].sort()) === String([...[].concat(q.answer)].sort()) ? right++ : wrong++; });
  const s = a.rules, total = a.paper.length * s.marks, score = +(right * s.marks - wrong * s.negative).toFixed(2);
  Object.assign(a, { done: Date.now(), right, wrong, score, total, passed: score / total * 100 >= s.pass });
}
const late = a => Date.now() > a.deadline + 10000;
const view = a => a.done
  ? { done: true, name: a.name, score: a.score, total: a.total, right: a.right, wrong: a.wrong, passed: a.passed,
      review: db.exams.find(x => x.id === a.exam)?.settings.review ? a.paper.map((q, i) => ({ ...q, chosen: a.answers[i] })) : null }
  : { token: a.token, name: a.name, title: a.rules.title, left: Math.max(0, a.deadline - Date.now()), answers: a.answers,
      paper: a.paper.map(q => ({ text: q.text, options: q.options, multi: q.multi })) };

db.students ||= [];
const users = new Map();
const pw = (p, salt) => crypto.scryptSync(String(p), salt, 32).toString('hex');
const setPw = (u, p) => { if (String(p || '').length < 6) fail('Password needs at least 6 characters.'); u.salt = id(); u.hash = pw(p, u.salt); };
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const me = b => db.students.find(u => u.roll === users.get(b.user)) || fail('Please log in again.', 401);
const signIn = u => { const t = id(); users.set(t, u.roll); return { user: t }; };
const rank = a => { const all = db.attempts.filter((x, i) => x.exam === a.exam && x.done && db.attempts.findIndex(y => y.exam === x.exam && same(y.roll, x.roll)) === i); return `${1 + all.filter(x => x.score > a.score).length} of ${all.length}`; };

const routes = {
  register: b => {
    const roll = String(b.roll || '').trim().slice(0, 40), name = String(b.name || '').trim().slice(0, 80);
    if (!roll || !name) fail('Enter your name and roll number.');
    if (db.students.some(u => same(u.roll, roll))) fail('This roll number is already registered.');
    const u = { roll, name, joined: Date.now() }; setPw(u, b.password); db.students.push(u); save(); return signIn(u);
  },
  signin: b => {
    const u = db.students.find(x => same(x.roll, String(b.roll || '').trim()));
    const f = u && (fails.get('s:' + u.roll) || { n: 0, until: 0 });
    if (f?.until > Date.now()) fail('Too many tries. Wait 5 minutes.', 429);
    if (!u || pw(b.password, u.salt) !== u.hash) {
      if (u) { if (++f.n >= 8) { f.until = Date.now() + 300000; f.n = 0; } fails.set('s:' + u.roll, f); }
      fail('Wrong roll number or password.');
    }
    fails.delete('s:' + u.roll); return signIn(u);
  },
  profile: b => {
    const u = me(b), mine = db.attempts.filter(a => same(a.roll, u.roll));
    mine.filter(a => !a.done && late(a)).forEach(grade); save();
    return { name: u.name, roll: u.roll, history: mine.reverse().map(a => ({ token: a.token, title: a.rules.title, started: a.started, done: !!a.done, score: a.score, total: a.total, rank: a.done ? rank(a) : '' })) };
  },
  password: b => { const u = me(b); if (pw(b.old, u.salt) !== u.hash) fail('Current password is wrong.'); setPw(u, b.password); save(); return {}; },

  info: () => db.exams.filter(e => !e.archived && e.settings.open && e.questions.length).reverse().map(({ id, settings: s, questions }) => ({ id, title: s.title, minutes: s.minutes, count: Math.min(s.count, questions.length), needCode: !!s.code, negative: s.negative })),
  start: b => {
    const e = db.exams.find(x => x.id === b.exam), { name, roll } = me(b);
    if (!e || e.archived || !e.settings.open || !e.questions.length) fail('This exam is not open right now.');
    const s = e.settings;
    const prior = db.attempts.filter(a => a.exam === e.id && same(a.roll, roll));
    const running = prior.find(a => !a.done && !late(a)); if (running) return view(running);
    if (s.code && b.code !== s.code) fail('Wrong exam code.');
    if (prior.some(a => !a.retakeAllowed)) fail('You have already taken this exam. Ask your teacher for a retake.');
    let qs = [...e.questions]; if (s.shuffleQ) shuffle(qs);
    const paper = qs.slice(0, s.count).map(q => {
      let o = q.options.map((t, i) => [t, [].concat(q.answer).includes(i)]); if (s.shuffleO) shuffle(o);
      return { text: q.text, options: o.map(x => x[0]), answer: o.flatMap((x, i) => x[1] ? [i] : []), multi: [].concat(q.answer).length > 1 };
    });
    const a = { token: id(), exam: e.id, name, roll, paper, rules: { ...s }, answers: {}, started: Date.now(), deadline: Date.now() + s.minutes * 60000 };
    db.attempts.push(a); save(); return view(a);
  },
  attempt: b => {
    const a = db.attempts.find(x => x.token === b.token) || fail('Attempt not found.', 404);
    if (!a.done) {
      if (b.answers && !late(a)) a.answers = b.answers;
      if (b.submit || late(a)) grade(a);
      save();
    }
    return view(a);
  },
  login: (b, req) => {
    const ip = req.socket.remoteAddress, f = fails.get(ip) || { n: 0, until: 0 };
    if (f.until > Date.now()) fail('Too many tries. Wait 5 minutes.', 429);
    if (!crypto.timingSafeEqual(hash(b.password), hash(PASS))) {
      if (++f.n >= 8) { f.until = Date.now() + 300000; f.n = 0; }
      fails.set(ip, f); fail('Wrong password.', 401);
    }
    fails.delete(ip); const t = id(); sessions.set(t, Date.now() + 8 * 3600000); return { session: t };
  },
  admin: b => {
    if (!(sessions.get(b.session) > Date.now())) fail('Please log in again.', 401);
    let e = db.exams.find(x => x.id === b.exam) || db.exams.at(-1);
    const blank = title => ({ id: id(), settings: { ...e.settings, title: String(title || 'New exam').slice(0, 120), open: false }, questions: [] });
    if (b.do === 'new') { e = blank(b.title); db.exams.push(e); }
    if (b.do === 'archive') e.archived = !e.archived;
    if (b.do === 'password') { setPw(db.students.find(u => u.roll === b.roll) || fail('Student not found.'), b.password); }
    if (b.do === 'backup') return db;
    if (b.do === 'settings') {
      const n = b.settings, num = (v, min) => Math.max(min, Number(v) || 0);
      e.settings = { title: String(n.title).slice(0, 120), code: String(n.code).trim(), minutes: num(n.minutes, 1), count: Math.floor(num(n.count, 1)), pass: num(n.pass, 0), marks: num(n.marks, 0.25), negative: num(n.negative, 0), open: !!n.open, shuffleQ: !!n.shuffleQ, shuffleO: !!n.shuffleO, review: !!n.review };
    }
    if (b.do === 'add') for (const q of b.questions) {
      if (!q.text || q.options.length < 2 || ![].concat(q.answer).length || ![].concat(q.answer).every(i => i >= 0 && i < q.options.length)) fail('Each question needs text, 2 or more options and at least one correct answer.');
    }
    if (b.do === 'add') for (const q of b.questions) {
      const item = { id: q.id || id(), text: q.text, options: q.options, answer: [].concat(q.answer) };
      const i = e.questions.findIndex(x => x.id === item.id); i < 0 ? e.questions.push(item) : e.questions[i] = item;
    }
    if (b.do === 'delete') e.questions = e.questions.filter(q => q.id !== b.id);
    if (b.do === 'retake') { const a = db.attempts.find(x => x.token === b.token) || fail('Not found.'); grade(a); a.retakeAllowed = true; }
    db.attempts.filter(a => !a.done && late(a)).forEach(grade); save();
    return { exams: db.exams.map(x => ({ id: x.id, title: x.settings.title + (x.archived ? ' (archived)' : '') })), archived: !!e.archived, students: db.students.map(u => ({ roll: u.roll, name: u.name, taken: db.attempts.filter(a => same(a.roll, u.roll)).length })), exam: e.id, settings: e.settings, questions: e.questions, results: db.attempts.filter(a => a.exam === e.id).map(({ paper, rules, answers, ...r }) => r) };
  }
};

http.createServer((req, res) => {
  const name = req.url.startsWith('/api/') && req.url.slice(5);
  if (!name) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(__dirname, 'index.html'))); }
  let body = '';
  req.on('data', d => { body += d; if (body.length > 1e6) req.destroy(); });
  req.on('end', () => {
    let status = 200, out;
    try { if (req.method !== 'POST' || !Object.hasOwn(routes, name)) fail('Not found', 404); out = routes[name](JSON.parse(body || '{}'), req); }
    catch (e) { status = e.status || 400; out = { error: e.message }; }
    res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out));
  });
}).listen(PORT, () => console.log(`Exam site: http://localhost:${PORT}   Admin: http://localhost:${PORT}/#admin`));
