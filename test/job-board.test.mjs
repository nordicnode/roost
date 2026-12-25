import test from 'node:test';import assert from 'node:assert';
import {ingest,pickNext,claim,transition,counts} from '../src/job-board.mjs';
test('ingest dedupes, pickNext priority+deps, claim lease, transition',()=>{
 const b=[];assert.deepEqual(ingest(b,[{title:'Fix ack',priority:5},{title:'fix ack!'},{title:'Later',priority:1,deps:['job-fix-ack']}],0),{added:2,skipped:1,total:2});
 assert.equal(pickNext(b,'Bond',0).title,'Fix ack');
 assert.equal(claim(b,'job-fix-ack','Bond',0).ok,true);
 assert.equal(claim(b,'job-fix-ack','Nord',1).ok,false); // held
 assert.equal(pickNext(b,'Nord',31*60e3).title,'Fix ack'); // lease expired
 transition(b,'job-fix-ack','done','Bond',2);
 assert.equal(pickNext(b,'Nord',3).title,'Later'); // dep met
 assert.equal(counts(b).done,1);
});
