import assert from 'node:assert/strict';
import test from 'node:test';
import {validFollowGate} from '../lib/follow-gate-config.ts';
test('follow gate cannot be enabled globally or without an explicit opening prompt',()=>{
 const value={follow_gate:true,post_id:'123',trigger_type:'comment',follow_prompt:'Follow and reply PRONTO',continuation_keyword:'PRONTO'};
 assert.equal(validFollowGate(value),true);
 for(const patch of [{post_id:null},{trigger_type:'first_dm'},{follow_prompt:null},{follow_prompt:'😀'.repeat(300)},{continuation_keyword:'bad keyword'}])assert.equal(validFollowGate({...value,...patch}),false);
 assert.equal(validFollowGate({follow_gate:false}),true);
});
