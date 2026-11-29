import test from 'node:test';
import assert from 'node:assert/strict';
import {releaseState} from '../server/release.js';
const result = {text:'Ein belegter Befund',refs:[{}],audit:{steps:[{id:'ai2',status:'done'}],threshold:70}};
test('Freigabe unterscheidet technische Sperre, fachliche Unsicherheit und belegte Antwort',()=>{
  assert.equal(releaseState(result),'green');
  for (const update of [{missing:true},{score:69},{review:{status:'pending'}}])
    assert.equal(releaseState({...result,...update}),'yellow');
  for (const update of [{refs:[]},{review:{status:'rejected'}},{audit:{steps:[{id:'ai2',status:'failed'}]}}])
    assert.equal(releaseState({...result,...update}),'withheld');
  assert.equal(releaseState({...result,accessKeys:['FK-009']}),'access');
  assert.equal(releaseState({...result,agentConflict:true}),'red');
  assert.equal(releaseState({...result,missing:true,review:{status:'confirmed'}}),'green');
});
