// Read the supported journal and policy format conservatively. Unexpected wording
// or duplicate entries require a human review rather than an inferred verdict.
const date = '(\\d{2})\\.(\\d{2})\\.(\\d{4})';
const rowTime = new RegExp(date + ' um (\\d{2}):(\\d{2}) Uhr$');
const money = '(\\d{1,3}(?:\\.\\d{3})+|\\d+)(?:,(\\d{2}))?';
const amountRow = new RegExp('^Auszahlungsbetrag\\s+' + money + ' EUR$');
const rule = new RegExp('^Auszug aus Bankvorgabe [\\w-]+ Bis ' + date.replaceAll('(', '(?:') +
  ' genügt eine Auszahlungsfreigabe\\. Ab ' + date + ' muss bei Auszahlungen ab einschließlich ' +
  money + ' EUR eine zweite Person vor der Buchung freigeben\\. Beide Freigaben sind im Journal zu dokumentieren\\. Maßgeblich ist der Auszahlungstag, auch bei älteren Beschlüssen\\.$');
function stamp(day, month, year, hour='00', minute='00') {
  const iso = year+'-'+month+'-'+day+'T'+hour+':'+minute+':00.000Z';
  const t = Date.parse(iso);
  return Number.isFinite(t) && new Date(t).toISOString() === iso ? t : NaN;
}
const cents = (whole, fraction='00') => Number(whole.replaceAll('.',''))*100 + Number(fraction);
const euros = value => (value/100).toLocaleString('de-DE') + ' €';
function event(text, prefix) {
  if (!text.startsWith(prefix)) return null;
  const match = text.match(rowTime);
  if (!match) return null;
  const actor = text.slice(prefix.length,match.index).trim();
  if (prefix==='Gebucht am' ? actor!=='' : !/^·\s*[\p{L}\d_-]+$/u.test(actor)) return null;
  const time = stamp(...match.slice(1));
  return Number.isFinite(time) ? {time, label:match[0], actor:actor.replace(/\s/g,'').toUpperCase()} : null;
}
export function classifyPayout(groups, policy) {
  const unclear = {status:'offen', detail:'Journalfelder oder Regeltext sind nicht eindeutig lesbar. Originalakte fachlich prüfen.'};
  if (groups.some(group=>group.length!==1)) return unclear;
  const [amountText, booked, first, second] = groups.map(group=>group[0].body.trim().replace(/\s+/g,' '));
  const policyMatch = policy.replace(/\s+/g,' ').trim().match(rule);
  const amt = amountText.match(amountRow);
  const booking = event(booked,'Gebucht am');
  if (!amt || !booking || !policyMatch) return unclear;
  const start = stamp(...policyMatch.slice(1,4));
  const minimum = cents(policyMatch[4],policyMatch[5]), amount = cents(amt[1],amt[2]);
  if (!Number.isFinite(start) || !Number.isSafeInteger(minimum) || !Number.isSafeInteger(amount)) return unclear;
  if (booking.time < start || amount < minimum) return {status:'außerhalb',detail:'Auszahlung fällt außerhalb des zeitlichen oder betragsmäßigen Geltungsbereichs.'};
  const a = event(first,'Erstfreigabe'), b = event(second,'Zweitfreigabe');
  const pre = euros(amount)+' · Buchung '+booking.label+'. ';
  if (/^Zweitfreigabe\s+Kein Eintrag im Journalexport\.?$/i.test(second))
    return {status:'Nachweis fehlt',detail:pre+'Für die Zweitfreigabe fehlt der Journaleintrag. Die Revision sollte den ursprünglichen Freigabenachweis anfordern.'};
  if (!a || !b) return unclear;
  const delta = (b.time-booking.time)/60000;
  if (delta>0) {
    const sameDay=b.label.slice(0,10)===booking.label.slice(0,10);
    return {status:'verspätet',detail:pre+'Zweitfreigabe '+b.label+(sameDay?' ('+delta+' Minuten nach Buchung).':'.')+' Die Revision sollte klären, weshalb die Buchung vor der Freigabe möglich war.'};
  }
  if (delta===0 || a.time>=booking.time || a.time>b.time || a.actor===b.actor)
    return {status:'offen',detail:pre+'Eine unabhängige zweite Freigabe in der erforderlichen Reihenfolge ist anhand der Journalwerte nicht eindeutig belegt. Ereignisfolge und Personen prüfen.'};
  return {status:'rechtzeitig',detail:pre+'Zweitfreigabe '+b.label+'.'};
}
