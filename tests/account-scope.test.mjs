import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import ts from 'typescript';
import vm from 'node:vm';

test('all read/write forms use the selected account and never trust a caller account ID',async()=>{
 const path=new URL('../lib/account-scope.ts',import.meta.url);
 assert.ok(fs.existsSync(path),'account-scoped boundary must exist');
 const module={exports:{}};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(path,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,{module,exports:module.exports});
 const calls=[];const raw={from(table){return {select(cols){calls.push(['select',table,cols]);return this},update(value){calls.push(['update',table,value]);return this},delete(){calls.push(['delete',table]);return this},insert(value){calls.push(['insert',table,value]);return this},eq(k,v){calls.push(['eq',k,v]);return this}}}};
 const scoped=module.exports.createAccountClient(raw,'owned');
 scoped.from('events').select('*');assert.deepEqual(calls.at(-1),['eq','account_id','owned']);
 scoped.from('accounts').select('*');assert.deepEqual(calls.at(-1),['eq','id','owned']);
 scoped.from('link_clicks').select('clicked_at');assert.match(calls.at(-2)[2],/tracked_links!inner/);assert.deepEqual(calls.at(-1),['eq','tracked_links.account_id','owned']);
 scoped.from('rules').update({active:false});assert.deepEqual(calls.at(-1),['eq','account_id','owned']);
 scoped.from('rules').delete();assert.deepEqual(calls.at(-1),['eq','account_id','owned']);
 assert.throws(()=>scoped.from('rules').insert({account_id:'foreign'}));
 assert.throws(()=>scoped.from('rules').update({account_id:'foreign'}));
 scoped.from('rules').insert({account_id:'owned',name:'draft'});assert.equal(calls.at(-1)[2].active,false);
 assert.throws(()=>scoped.from('raw_webhooks'));assert.throws(()=>module.exports.createAccountClient(raw,''));
});
