import {test} from 'node:test';
import assert from 'node:assert/strict';
import {classifyPayout} from '../server/payoutCheck.js';
const policy='Auszug aus Bankvorgabe K-04 Bis 31.05.2026 genügt eine Auszahlungsfreigabe. Ab 01.06.2026 muss bei Auszahlungen ab einschließlich 250.000 EUR eine zweite Person vor der Buchung freigeben. Beide Freigaben sind im Journal zu dokumentieren. Maßgeblich ist der Auszahlungstag, auch bei älteren Beschlüssen.';
function check(second, amount='250.000', rule=policy) {
  const groups=['Auszahlungsbetrag '+amount+' EUR','Gebucht am 11.06.2026 um 11:00 Uhr','Erstfreigabe · MK 11.06.2026 um 08:05 Uhr','Zweitfreigabe '+second].map(body=>[{body}]);
  return classifyPayout(groups,rule).status;
}
for(const [second, amount, status] of [
  ['· LS 11.06.2026 um 10:59 Uhr','250.000','rechtzeitig'],
  ['· LS 11.06.2026 um 11:01 Uhr','250.000','verspätet'],
  ['· LS 11.06.2026 um 11:00 Uhr','250.000','offen'],
  ['Kein Eintrag im Journalexport','250.000','Nachweis fehlt'],
  ['· LS 11.06.2026 um 11:24 Uhr','249.999,99','außerhalb'],
  ['· MK 11.06.2026 um 10:45 Uhr','250.000','offen'],
  ['· LS 31.02.2026 um 10:45 Uhr','250.000','offen']
]) test(second+' / '+amount,()=>assert.equal(check(second,amount),status));
test('Unbekannte Ausnahme bleibt offen',()=>assert.equal(check('· LS 11.06.2026 um 11:24 Uhr','250.000',policy+' Ausnahme laut Nachtrag.'),'offen'));
