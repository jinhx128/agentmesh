import assert from 'node:assert/strict';
import test from 'node:test';
import * as recovery from '../apps/studio-web/src/api/recovery.js';
test('recovery pending identity survives remount and cannot be overwritten before acknowledgement',()=>{
  const values=new Map<string,string>(),storage={getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>{values.set(k,v);},removeItem:(k:string)=>{values.delete(k);}};
  const save=Reflect.get(recovery,'saveRecoveryPending'),read=Reflect.get(recovery,'readRecoveryPending'),clear=Reflect.get(recovery,'clearRecoveryPending');
  assert.equal(typeof save,'function');
  const input={requestId:'request-one',expectedHash:'a'.repeat(64),evidence:'checked',id:'claim'};
  save(storage,'permits',input);assert.deepEqual(read(storage,'permits'),input);
  assert.throws(()=>save(storage,'permits',{...input,requestId:'different'}),/未确认/);
  assert.equal(clear(storage,'permits','wrong-id'),false);assert.deepEqual(read(storage,'permits'),input);
  assert.equal(clear(storage,'permits',input.requestId),true);assert.equal(read(storage,'permits'),null);
});
