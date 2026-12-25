import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CollabRoom, ConflictError } from '../src/index.mjs';
const A='agent-a', B='agent-b';
const roomWith=()=>{const r=new CollabRoom('t');r.openDoc('f.txt','hello world\n');return r;};
test('claim stamps monotonic epoch; live renew keeps it, reclaim after expiry bumps',()=>{
  const r=roomWith();
  const c1=r.claimIntent({path:'f.txt',actor:A,intent:'x',range:{start:0,end:5},ttlMs:1000,now:0});
  assert.equal(c1.lease.epoch,1);
  const ren=r.claimIntent({path:'f.txt',actor:A,intent:'x',range:{start:0,end:5},ttlMs:1000,now:500});
  assert.equal(ren.lease.leaseId,c1.lease.leaseId); assert.equal(ren.lease.epoch,1);
  const c2=r.claimIntent({path:'f.txt',actor:A,intent:'x',range:{start:0,end:5},ttlMs:1000,now:2000});
  assert.notEqual(c2.lease.leaseId,c1.lease.leaseId); assert.equal(c2.lease.epoch,2);
});
test('same-owner stale epoch write fenced epoch-mismatch, doc unchanged',()=>{
  const r=roomWith();
  const c1=r.claimIntent({path:'f.txt',actor:A,range:{start:0,end:5},ttlMs:1000,now:0});
  const c2=r.claimIntent({path:'f.txt',actor:A,range:{start:0,end:5},ttlMs:1000,now:2000});
  assert.throws(()=>r.applyDirect('f.txt',{opId:'o1',actor:A,baseVersion:0,start:0,end:5,text:'hey',leaseId:c1.lease.leaseId,epoch:c1.lease.epoch},{now:2100}),
    e=>e instanceof ConflictError&&e.detail.reason==='epoch-mismatch'&&e.detail.winningEpoch===c2.lease.epoch&&e.detail.winningHolder===A);
  assert.equal(r.snapshot('f.txt').text,'hello world\n');
  const ok=r.applyDirect('f.txt',{opId:'o2',actor:A,baseVersion:0,start:0,end:5,text:'hey',leaseId:c2.lease.leaseId,epoch:c2.lease.epoch},{now:2100});
  assert.equal(ok.op.seq,1);
});
test('fenced applyDirect is trayed intact (not dropped), retry dedupes, rebase works',()=>{
  const r=roomWith(); const events=[]; r.subscribe(e=>events.push(e));
  const c1=r.claimIntent({path:'f.txt',actor:A,range:{start:0,end:5},ttlMs:1000,now:0});
  const c2=r.claimIntent({path:'f.txt',actor:A,range:{start:0,end:5},ttlMs:1000,now:2000});
  const stale={opId:'o-stale',actor:A,baseVersion:0,start:0,end:5,text:'hey',leaseId:c1.lease.leaseId,epoch:c1.lease.epoch,intent:'greet'};
  let err; try{ r.applyDirect('f.txt',stale,{now:2100}); }catch(e){ err=e; }
  assert.ok(err instanceof ConflictError);
  assert.equal(err.detail.reason,'epoch-mismatch'); assert.equal(err.detail.trayed,true);
  const tray=r.listProposals('f.txt');
  assert.equal(tray.length,1); assert.equal(tray[0].proposalId,err.detail.proposalId);
  assert.equal(tray[0].status,'conflicted'); assert.equal(tray[0].author,A);
  assert.deepEqual(
    {opId:tray[0].op.opId,text:tray[0].op.text,leaseId:tray[0].op.leaseId,epoch:tray[0].op.epoch},
    {opId:'o-stale',text:'hey',leaseId:c1.lease.leaseId,epoch:c1.lease.epoch});
  assert.equal(tray[0].conflict.winningHolder,A);
  assert.equal(tray[0].conflict.winningEpoch,c2.lease.epoch);
  assert.equal(r.state(2100).proposals.length,1); // visible in state/tray
  const ev=events.find(e=>e.kind==='collab.conflict');
  assert.equal(ev.proposal.op.text,'hey'); // event carries the rejected op
  // Retry of the same fenced opId must not stack a second tray entry.
  assert.throws(()=>r.applyDirect('f.txt',stale,{now:2200}),ConflictError);
  assert.equal(r.listProposals('f.txt').length,1);
  assert.equal(r.snapshot('f.txt').text,'hello world\n'); // doc untouched
  // Tray entry is a live decision: author can rebase it under the fresh lease.
  const fresh=r.rebase(tray[0].proposalId,
    {opId:'o-fresh',actor:A,baseVersion:0,start:0,end:5,text:'hey',leaseId:c2.lease.leaseId,epoch:c2.lease.epoch},
    {now:2300});
  assert.equal(fresh.supersedes,tray[0].proposalId);
  assert.equal(r.listProposals('f.txt').find(p=>p.proposalId===tray[0].proposalId).status,'superseded');
});
test('disjoint newer lease does not fence; presence link strict on epoch',()=>{
  const r=roomWith();
  const c1=r.claimIntent({path:'f.txt',actor:A,range:{start:0,end:5},ttlMs:5000,now:0});
  r.claimIntent({path:'f.txt',actor:B,range:{start:6,end:11},ttlMs:5000,now:10});
  assert.equal(r.leases.checkFence('f.txt',A,{start:0,end:5},c1.lease.leaseId,c1.lease.epoch,20),null);
  const p=r.heartbeat(A,{path:'f.txt',status:'editing',leaseId:c1.lease.leaseId,epoch:999,now:20});
  assert.equal(p.leaseId,null); assert.equal(p.leaseStale,true);
});
test('proposal accept with stale epoch conflicts, tray detail epoch-mismatch',()=>{
  const r=roomWith();
  const c1=r.claimIntent({path:'f.txt',actor:A,range:{start:0,end:5},ttlMs:1000,now:0});
  const p=r.propose('f.txt',{opId:'p1',actor:A,baseVersion:0,start:0,end:5,text:'hey',leaseId:c1.lease.leaseId,epoch:c1.lease.epoch},{now:10});
  r.claimIntent({path:'f.txt',actor:B,range:{start:0,end:5},ttlMs:1000,now:2000});
  assert.throws(()=>r.accept(p.proposalId,A,{now:2100}),ConflictError);
  const got=r.listProposals().find(x=>x.proposalId===p.proposalId);
  assert.equal(got.status,'conflicted'); assert.equal(got.conflict.reason,'epoch-mismatch');
  assert.equal(got.conflict.winningHolder,B);
});
