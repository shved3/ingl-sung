import {releaseState} from './release.js';
import {readFileSync} from 'node:fs';
import {factorFor,confirmAction,sensitive,beginEnrollment,enroll} from './factor.js';
import {fileDescription} from '../shared/documentFileName.js';
import {fileLocations,renderFile} from './documentFiles.js';
import {stagePart,registerVersion,saveRenderedFile} from './originals.js';
import {cloudConfig,currentCloud,checkedCloud} from './cloud.js';
import { database } from './database.js';
import { uid, hash, fail, clean, roles, canUpload, canReview, emailOf, passwordHash, login, person, cookieToken, newSession, sessionCookie } from './auth.js';
import { answer, modelConfigured, sourceThreshold } from './evaluate.js';
import { timingSafeEqual } from 'node:crypto';
let publishedReport;
function report() {
  if (!publishedReport) publishedReport = JSON.parse(readFileSync(new URL('./published/report.json', import.meta.url), 'utf8'));
  return publishedReport;
}
function json(payload, status = 200, cookie) {
  const h = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  };
  if (cookie) h['Set-Cookie'] = cookie;
  return new Response(JSON.stringify(payload), {
    status,
    headers: h
  });
}
// Limited delegation for the two fictional DFC accounts. The supervisor's
// original full-document grant is checked on approval and on every later read.
const juryManager = 'andreas.mueller@evidence.example';
const juryReader = 'sandra.koch@evidence.example';
async function juryParent(db, sender, d) {
  if (sender !== juryReader || !/^FK-0(?:09|10) /.test(d.name) || d.issuer !== 'Fiktive Schulungsbank') return null;
  return db.one("SELECT r.id,r.expires FROM requests r JOIN users u ON u.id=r.requester WHERE u.email=? AND u.role='manager' AND r.doc=? AND r.status='approved' AND r.expires>? AND COALESCE(r.excerpt,'')='' AND NOT EXISTS(SELECT 1 FROM grant_parents WHERE child=r.id) ORDER BY r.expires DESC LIMIT 1",juryManager,d.id,Date.now());
}
async function documents(db, u, token) {
  const full = await db.all("SELECT * FROM documents WHERE owner=? OR scope='team' ORDER BY created DESC", u.id);
  const granted = await db.all("SELECT d.*,r.id AS grantId,r.excerpt FROM requests r JOIN documents d ON d.id=r.doc WHERE r.requester=? AND r.status='approved' AND r.expires>? AND NOT EXISTS(SELECT 1 FROM grant_parents l LEFT JOIN requests parent ON parent.id=l.parent WHERE l.child=r.id AND (parent.id IS NULL OR parent.status<>'approved' OR parent.expires<=?))" , u.id, Date.now(),Date.now());
  for (const d of granted) {
    if (full.some(x => x.id === d.id)) continue;
    full.push({
      ...d,
      sourceId: d.id,
      id: 'grant:' + d.grantId,
      body: d.excerpt || d.body
    });
  }
  const versions = new Map((await db.all('SELECT doc,cloud,manifest FROM source_versions')).map(row => [row.doc,row]));
  const accessible = await Promise.all(full.map(async d => {
    const version = versions.get(d.sourceId || d.id);
    d.exercise = /fiktiv|übungsdaten/i.test(d.issuer || '') || /^FIKTIVE (ÜBUNGS|TEST)DATEN/i.test(d.body.trimStart());
    const attached = !d.excerpt && version && JSON.parse(version.manifest)[0];
    d.convertAttachment = Boolean(d.exercise && attached && /\.(txt|md|csv)$/i.test(attached.name));
    const file = d.convertAttachment ? null : attached;
    if (file) {
      d.fileName = file.name;
      d.format = file.name.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toUpperCase() || 'Datei';
    } else Object.assign(d,fileDescription(d, d.convertAttachment ? attached.name : d.name));
    d.generated = !file || Boolean(file.generated);
    d.hasOriginal = Boolean(attached);
    return !version?.cloud || (d.owner===u.id && await currentCloud(JSON.parse(version.cloud),token));
  }));
  return full.filter((_,i)=>accessible[i]).concat(report());
}
function provenance(result, docs) {
  return [...new Set(result.dependencies)].map(key => {
    const d = docs.find(d => d.id === key);
    if (!d) fail('Zugriff hat sich geändert.', 409);
    return {
      key,
      source: d.sourceId || d.id,
      scopeHash: hash(d.body),
      version: d.sourceId || d.id,
      inContext: (result.contextDependencies || result.dependencies).includes(key),
      important: (result.contextDependencies || result.dependencies).includes(key) && d.importance === 'important'
    };
  });
}
function applyPolicy(row, docs, decisions) {
  const r = JSON.parse(row.result);
  if(r.warning==='Die zweite KI-Prüfung ist unvollständig. Keine bestätigte Bewertung; Gegenbelege und Nachweise fachlich prüfen.'){
    const previous=r.warning;
    r.warning='Gesamtbewertung noch offen. Welche Einzelprüfung ausstand, wurde bei dieser Anfrage nicht gespeichert.';
    if(r.audit){
      r.audit.openEvidence=(r.audit.openEvidence||[]).filter(x=>x!==previous && x!=='Vollständige zweite KI-Prüfung steht aus.').concat(r.warning);
      const step=r.audit.steps?.find(s=>s.id==='ai2');
      if(step){step.status='blocked';step.detail=r.warning;}
    }
  }
  const prov = r.provenance || [];
  const current = prov.map(p => docs.find(d => d.id === p.key || d.id === p.source || d.sourceId === p.source && hash(d.body) === p.scopeHash));
  if (current.some(d => !d)) return null;
  const important = prov.filter((p, i) => p.inContext !== false && (p.important || current[i].importance === 'important'));
  const initial = releaseState(r);
  const mark = (important.length && (r.audit || r.refs.length)) || initial === 'yellow';
  const signature = mark ? hash(JSON.stringify(current.map((d, i) => [prov[i].source, d.revision, prov[i].important]))) : null;
  const decision = signature && decisions.find(x => x.message === row.id && x.signature === signature);
  let correction;
  if (decision?.note?.startsWith('{"format":"claim-review-v1",')) {
    try {
      const record = JSON.parse(decision.note);
      if (record.claim && record.replacement && record.source) correction = record;
    } catch { /* Legacy free-text review. */ }
  }
  const review = mark ? {
    status: decision?.decision || 'pending',
    reason: important.length ? 'Wichtige Quelle im Auswertungskontext' : 'Verbleibende Unsicherheit in der Auswertung',
    sources: [...new Set(important.map(p => current[prov.indexOf(p)].name))],
    by: decision?.name,
    note: correction?.note || decision?.note,
    correction,
    signature
  } : null;
  const release = releaseState({...r,review});
  // A reviewer may see the same source through ownership rather than the author's grant.
  const refs = r.refs.map(ref => {
    const index = prov.findIndex(p => p.key === ref.doc);
    return index < 0 ? ref : {
      ...ref,
      doc: current[index].id, fileName: current[index].fileName, format: current[index].format
    };
  });
  const audit = r.audit ? { ...r.audit, sources: r.audit.sources.map(source => {
    const index = prov.findIndex(p => p.key === source.doc);
    return index < 0 ? source : { ...source, doc: current[index].id, fileName: current[index].fileName, format: current[index].format };
  }) } : undefined;
  return {
    ...row,
    result: {
      ...r,
      ...(audit && { audit }),
      refs,
      newSources: r.provenance ? docs.filter(d => d.created > row.created && !prov.some(p => p.source === (d.sourceId || d.id))).map(d => d.name) : [],
      review, release,
      ...(['red','access','withheld'].includes(release) && {text:'',reasoning:'',claims:[], missing:true})
    }
  };
}
const withheld = row => ({
  ...row,
  result: {
    text: 'Eine verwendete Quelle ist für Sie nicht mehr freigegeben.',
    refs: [],
    groups: [],
    score: null,
    missing: true,
    mode: 'Zugriff abgelaufen', release:'access', gap:'Eine verwendete Quelle ist für Sie nicht mehr freigegeben.',
    dependencies: []
  }
});
async function handle(req) {
  const db = await database();
  const u = await person(db, req);
  if (req.method !== 'GET' && req.method !== 'POST') fail('Methode nicht unterstützt.', 405);
  if (req.method === 'POST') {
    if (!req.headers.get('content-type')?.startsWith('application/json')) fail('JSON erforderlich.', 415);
    const origin = req.headers.get('origin');
    if (origin && origin !== new URL(process.env.APP_ORIGIN || req.url).origin) fail('Fremder Ursprung.', 403);
  }
  const b = req.method === 'POST' ? await req.json() : {};
  const now = Date.now();
  if (!u) {
    if (req.method === 'GET') return json({
      auth: false,
      setup: !(await db.one('SELECT id FROM users LIMIT 1'))
    });
    if (b.action === 'setup') {
      const token = process.env.EVIDENCE_SETUP_TOKEN || '';
      if (token.length < 24 || !timingSafeEqual(Buffer.from(hash(token)), Buffer.from(hash(String(b.token || ''))))) fail('Setup-Code fehlt oder ist ungültig.', 403);
      const email = emailOf(b.email),
        name = clean(b.name, 120);
      if (!name) fail('Name fehlt.');
      const admin = {
        id: uid()
      };
      const created = await db.run("INSERT INTO users SELECT ?,?,?,'admin',? WHERE NOT EXISTS(SELECT 1 FROM users)", [admin.id, email, name, await passwordHash(b.password)]);
      if (!created.changes) fail('Das erste Konto wurde bereits angelegt.', 409);
      return json({
        ok: true
      }, 201, await newSession(db, admin, req));
    }
    if (b.action === 'login') {
      const user = await login(db, b);
      const factor=await factorFor(db,user);
      if(factor){
        const options=await confirmAction(db,user,req,b,factor);
        if(options)return json({options},428);
      }
      return json({
        ok: true
      }, 200, await newSession(db, user, req, factor?.id));
    }
    fail('Bitte anmelden.', 401);
  }
  if (b.action === 'logout') {
    await db.run('DELETE FROM sessions WHERE token=?', [hash(cookieToken(req))]);
    return json({
      ok: true
    }, 200, sessionCookie(req, '', 0));
  }
  const factor=await factorFor(db,u);
  if(b.action==='factorBegin') await login(db,{email:u.email,password:b.password});
  if(factor && sensitive(b)){
    const options=await confirmAction(db,u,req,b,factor);
    if(options)return json({options},428);
  }
  if(b.action==='factorBegin')return json({options:await beginEnrollment(db,u,req,factor)});
  if(b.action==='factorFinish'){
    const codes=await enroll(db,u,req,b,factor);
    return json({codes},200,await newSession(db,u,req,b.response.id));
  }
  if (b.action === 'user') {
    if (u.role !== 'admin') fail('Nur die Administration kann Konten anlegen.', 403);
    const mail = emailOf(b.email);
    if (!roles.includes(b.role) || !clean(b.name, 120)) fail('Name oder Rolle fehlt.');
    if (await db.one('SELECT id FROM users WHERE email=?', mail)) fail('Diese Adresse ist bereits vergeben.', 409);
    await db.run('INSERT INTO users VALUES (?,?,?,?,?)', [uid(), mail, clean(b.name, 120), b.role, await passwordHash(b.password)]);
    return json({
      ok: true
    });
  }
  const token = req.headers.get('x-evidence-microsoft');
  if (b.action==='stage' || b.action==='legacyWord') {
    if (!canUpload(u)) fail('Dokumentverantwortliche Rolle erforderlich.',403);
    if (b.action==='stage') { await stagePart(db,u,b); return json({ok:true}); }
    const WordExtractor=(await import('word-extractor')).default;
    if(typeof b.bytes!=='string'||b.bytes.length>4000000)fail('DOC maximal 3 MB.');
    try { return json({text:(await new WordExtractor().extract(Buffer.from(b.bytes,'base64'))).getBody().slice(0,200001)}); }
    catch { fail('DOC nicht lesbar. Eine freigegebene PDF-Kopie importieren.'); }
  }
  const docs = await documents(db, u, token);
  if (req.method === 'GET') {
    const decisions = await db.all('SELECT * FROM reviews ORDER BY created DESC');
    const history = (await db.all('SELECT * FROM messages WHERE user=? ORDER BY created DESC LIMIT 240', u.id)).map(row => applyPolicy(row, docs, decisions) || withheld(row));
    const queue = canReview(u) ? (await db.all("SELECT m.*,u.name AS author FROM messages m JOIN users u ON u.id=m.user WHERE m.user<>? ORDER BY created DESC", u.id)).map(row => applyPolicy(row, docs, decisions)).filter(row => row?.result.review?.status === 'pending') : [];
    const requests = await db.all("SELECT id,requester,sender,recipient,purpose,status,expires,created, CASE WHEN recipient=? AND status='open' THEN doc END AS requestedDoc FROM requests WHERE requester=? OR recipient=? ORDER BY created DESC", u.email,u.id, u.email);
    const users = u.role === 'admin' ? await db.all('SELECT name,email,role FROM users ORDER BY name') : [];
    return json({
      auth: true, factorEnabled:!!factor, cloudConfig: cloudConfig(),
      aiEnabled: modelConfigured(process.env),
      sourceThreshold: sourceThreshold(process.env),
      me: u,
      docs: docs.map(({
        body,
        owner,
        excerpt,
        convertAttachment,
        grantId,
        ...d
      }) => ({
        ...d,
        mine: owner === u.id,
        shared: !!grantId
      })),
      history,
      queue,
      requests,
      users,
      live: modelConfigured(process.env)
    });
  }
  if (b.action === 'read' || b.action === 'original') {
    const d = docs.find(d => d.id === b.doc);
    if (!d) fail('Keine Leseberechtigung.', 403);
    if (d.publishedUrl) {
      if (b.action !== 'read') fail('Diese Veröffentlichung ist direkt als PDF verfügbar.', 400);
      return json({name:d.name, key:d.id, publishedUrl:d.publishedUrl, publisher:d.publisher, pages:d.pages});
    }
    const sourceKey = d.sourceId || d.id;
    const fileKey = d.convertAttachment ? 'rendered:' + sourceKey : sourceKey;
    const version = !d.excerpt && await db.one('SELECT manifest FROM source_versions WHERE doc=?',fileKey);
    let files=version?JSON.parse(version.manifest):[];
    if(b.action==='original'){
      const f=files.find(f=>f.hash===b.hash);
      if(!f||!Number.isInteger(b.part)||b.part<0||b.part>=f.count)fail('Keine Leseberechtigung.',403);
      const part=await db.one('SELECT bytes FROM original_parts WHERE owner=? AND hash=? AND part=?',d.owner,f.hash,b.part);
      if(!part) fail('Original unvollständig.',409);
      return json(part);
    }
    let excerptFile;
    if (!files.length) {
      const bytes = await renderFile(d);
      if (d.excerpt) excerptFile = bytes.toString('base64');
      else files = await saveRenderedFile(db,d,bytes,fileKey);
    }
    const location = d.generated && Number.isInteger(b.position) ? fileLocations(d)[b.position] : undefined;
    return json({
      files,key:d.id,version:d.sourceId||d.id,created:d.created,author:(await db.one('SELECT name FROM users WHERE id=?',d.owner))?.name,
      name: d.fileName, location, excerptFile, generated: d.generated,
      excerptOnly: Boolean(d.excerpt), exercise: d.exercise, text: d.body
    });
  }
  if (b.action === 'upload') {
    if (!canUpload(u)) fail('Dokumentverantwortliche Rolle erforderlich.', 403);
    const title = clean(b.name, 150),
      body = clean(b.text, 200001);
    if (!title || !body || body.length > 200000) fail('Titel und maximal 200.000 Zeichen Dokumenttext erforderlich.');
    if (!['normal', 'important'].includes(b.importance)) fail('Wichtigkeit auswählen.');
    const cloud=b.cloud?await checkedCloud(b.cloud,token,b.files):null;
    const doc=cloud?hash(JSON.stringify([u.id,cloud.drive,cloud.item,cloud.tag])):uid();
    if(cloud && await db.one('SELECT id FROM documents WHERE id=?',doc))return json({ok:true});
    if(cloud && (!b.files?.length || b.team))fail('Cloudquellen sind persönlich gebunden.');
    if (b.files?.length) await registerVersion(db,u,doc,b.files,cloud);
    else {
      const record = {id:doc,owner:u.id,name:title,body,issuer:clean(b.issuer,160),created:now,
        exercise:/fiktiv|übungsdaten/i.test(b.issuer || '') || /^FIKTIVE (ÜBUNGS|TEST)DATEN/i.test(body)};
      Object.assign(record,fileDescription(record));
      await saveRenderedFile(db,record,await renderFile(record));
    }
    await db.run('INSERT INTO documents(id,owner,name,body,scope,issuer,reviewed,importance,created) VALUES(?,?,?,?,?,?,?,?,?)', [doc, u.id, title, body, b.team ? 'team' : 'private', clean(b.issuer, 160), b.reviewed ? 1 : 0, b.importance, now]);
  } else if (b.action === 'classify') {
    if (!canUpload(u) || !['normal', 'important'].includes(b.importance)) fail('Keine Berechtigung.', 403);
    const updated = await db.run('UPDATE documents SET importance=?,revision=revision+1 WHERE id=? AND owner=? AND importance<>?', [b.importance, b.doc, u.id, b.importance]);
    if (!updated.changes) fail('Keine Änderung möglich.', 409);
  } else if (b.action === 'ask') {
    const question = clean(b.question, 2500);
    if (!question) fail('Bitte eine Frage eingeben.');
    const thread = clean(b.thread, 80) || uid();
    const rows = await db.all('SELECT * FROM messages WHERE user=? AND thread=? ORDER BY created DESC LIMIT 3', u.id, thread);
    const history = rows.reverse().map(x => applyPolicy(x, docs, [])).filter(Boolean).map(h => ({
      frage: h.question,
      antwort: [h.result.text, h.result.reasoning, h.result.gap].filter(Boolean).join('\n'),
      dependencies: h.result.dependencies,
      contextDependencies: h.result.contextDependencies
    }));
    const threshold = sourceThreshold(process.env, b.threshold);
    const originalsOnly = b.sourceScope === 'originals';
    const sources = originalsOnly ? docs.filter(d => (d.hasOriginal || d.publishedUrl) && !d.exercise) :
      b.sourceScope === 'all' ? docs : docs.filter(d => !d.publishedUrl);
    const sourceIds = new Set(sources.map(d => d.id));
    const relevantHistory = history.filter(h => (h.dependencies || []).every(id => sourceIds.has(id)));
    const r = await answer(process.env, sources, question, relevantHistory, { threshold, weights: b.weights });
    if (b.previousId) {
      const previous = await db.one('SELECT * FROM messages WHERE id=? AND user=? AND thread=?', b.previousId, u.id, thread);
      if (!previous || previous.question !== question || !applyPolicy(previous, docs, [])) fail('Frühere Prüfung nicht verfügbar.', 409);
      r.previousId = previous.id;
    }
    r.provenance = provenance(r, docs);
    if (!applyPolicy({
      result: JSON.stringify(r)
    }, await documents(db, u, token), [])) fail('Berechtigung wurde geändert.', 409);
    await db.run('INSERT INTO messages VALUES(?,?,?,?,?,?)', [uid(), u.id, thread, question, JSON.stringify(r), now]);
    return json({
      thread
    });
  } else if (b.action === 'review') {
    if (!canReview(u)) fail('Fachprüferrolle erforderlich.', 403);
    const row = await db.one('SELECT * FROM messages WHERE id=?', b.id);
    if (!row || row.user === u.id) fail('Unabhängige Fachprüfung erforderlich.', 403);
    const current = applyPolicy(row, docs, []);
    const rev = current?.result.review;
    if (!rev || rev.signature !== b.signature) fail('Quelle oder Berechtigung hat sich geändert.', 409);
    const note = clean(b.note, 2000);
    if (!note || !['confirmed', 'rejected'].includes(b.decision)) fail('Begründung und Entscheidung erforderlich.');
    let savedNote = note;
    if (b.replacement) {
      const claim = (current.result.claims?.length ? current.result.claims.map(c => c.text) : [current.result.text, current.result.reasoning, current.result.gap]).find(t => t && t === b.claim);
      const source = current.result.audit?.sources.find(s => s.id === b.source);
      if (!claim || !source || !clean(b.replacement, 2000)) fail('Aussage, Korrektur und Fundstelle erforderlich.');
      savedNote = JSON.stringify({ format: 'claim-review-v1', claim, replacement: clean(b.replacement, 2000), source: source.name + ', Absatz ' + source.position, note });
    } else if (note.startsWith('{"format":"claim-review-v1",')) fail('Ungültiges Notizformat.');
    const inserted = await db.run('INSERT OR IGNORE INTO reviews VALUES(?,?,?,?,?,?,?,?)', [uid(), row.id, rev.signature, u.id, u.name, b.decision, savedNote, now]);
    if (!inserted.changes) fail('Bereits geprüft.', 409);
  } else if (b.action === 'requestAccess') {
    const row = await db.one('SELECT * FROM messages WHERE id=? AND user=?',b.message,u.id);
    const keys = row && applyPolicy(row,docs,[])?.result.accessKeys;
    if (!keys?.length) fail('Keine passende Zugriffsanfrage vorhanden.',409);
    const owners = [...new Set(docs.filter(d => d.exercise && /^FK-\d{3} /.test(d.name)).map(d=>d.owner))];
    if (owners.length !== 1) fail('Bitte die zuständige Person über Freigaben kontaktieren.',409);
    for (const key of keys) {
      const matches = await db.all("SELECT d.id,d.name,d.issuer,u.email FROM documents d JOIN users u ON d.owner=u.id WHERE d.owner=? AND substr(d.name,1,length(?)+1)=? || ' ' AND u.role IN ('manager','admin')",owners[0],key,key);
      if (matches.length !== 1) fail('Die Zuordnung ist offen. Bitte eine manuelle Nachweisanfrage stellen.',409);
      const {id,email} = matches[0];
      const recipient = await juryParent(db,u.email,matches[0]) ? juryManager : email;
      if (docs.some(d => (d.sourceId || d.id) === id && !d.excerpt)) continue;
      await db.run("INSERT INTO requests(id,requester,sender,recipient,purpose,status,doc,created) SELECT ?,?,?,?,?,'open',?,? WHERE NOT EXISTS(SELECT 1 FROM requests WHERE requester=? AND doc=? AND status='open')",[uid(),u.id,u.email,recipient,'Lesefreigabe für '+key+' zur Kreditprüfung',id,now,u.id,id]);
    }
  } else if (b.action === 'request') {
    const recipient = emailOf(b.recipient),
      purpose = clean(b.purpose, 1600);
    if (!purpose || recipient === u.email) fail('Zweck und andere zuständige Person erforderlich.');
    if (!(await db.one("SELECT id FROM users WHERE email=? AND role IN ('admin','manager')", recipient))) fail('Für diese Adresse ist kein Dokumentverantwortlicher hinterlegt.');
    await db.run('INSERT INTO requests(id,requester,sender,recipient,purpose,status,created) VALUES(?,?,?,?,?,?,?)', [uid(), u.id, u.email, recipient, purpose, 'open', now]);
  } else if (['approve', 'deny', 'revoke'].includes(b.action)) {
    const q = await db.one('SELECT * FROM requests WHERE id=? AND recipient=?', b.id, u.email);
    if (!q || !canUpload(u)) fail('Keine Berechtigung.', 403);
    const old = b.action === 'revoke' ? 'approved' : 'open';
    let doc = null,
      excerpt = null,
      expires = null;
    if (b.action === 'approve') {
      const d = docs.find(d => (d.sourceId || d.id) === b.doc && (d.owner === u.id || q.doc === b.doc));
      const parent = d && u.email === juryManager && d.owner !== u.id
        ? await juryParent(db,q.sender,{...d,id:d.sourceId}) : null;
      if (!d || (d.owner !== u.id && !parent) || (q.doc && q.doc !== b.doc)) fail('Angefragtes eigenes Dokument wählen.');
      doc = d.sourceId || d.id;
      excerpt = clean(b.excerpt, 200000) || null;
      if (excerpt && !d.body.includes(excerpt)) fail('Auszug muss wörtlich im Dokument stehen.');
      expires = now + (b.days === 7 ? 7 : 1) * 86400000;
      if (parent) {
        expires = Math.min(expires,parent.expires);
        await db.run('INSERT OR IGNORE INTO grant_parents(child,parent) VALUES(?,?)',[q.id,parent.id]);
      }
    }
    const op = await db.run('UPDATE requests SET status=?,doc=?,excerpt=?,expires=? WHERE id=? AND recipient=? AND status=?', [{
      approve: 'approved',
      deny: 'denied',
      revoke: 'revoked'
    }[b.action], doc, excerpt, expires, q.id, u.email, old]);
    if (!op.changes) fail('Anfrage bereits bearbeitet.', 409);
  } else fail('Unbekannte Aktion.');
  return json({
    ok: true
  });
}
export async function workspace(req) {
  try {
    return await handle(req);
  } catch (e) {
    if (!e.status) console.error('Evidence:', e.name, e.message?.slice(0, 160));
    return json({
      error: e.status ? e.message : 'Dienst derzeit nicht verfügbar. Serverkonfiguration und Protokoll prüfen.'
    }, e.status || 503);
  }
}
