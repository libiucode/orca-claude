import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSummaries, validateEvent } from "../src/isolated-summary.mjs";
import { openUsageDb } from "../src/db.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const node = "claude-1";
const event = {node,ts:Date.now(),input:300,output:100,short:6,long:4,read:10};
test("report only numeric usage, reject unknown fields and incorrect identity",()=>{
  validateEvent(event,node);
  for (const e of [{...event,email:"not allowed"},{...event,node:"claude-2"},{...event,path:"x"},{...event,output:-1},{...event,input:NaN}])
    assert.throws(()=>validateEvent(e,node));
});
test("summary ingests once with no account home and preserves sample time",()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"summary-"));
  const db=openUsageDb(path.join(dir,"out.db"));
  try {
    const folder=path.join(dir,"events",node);
    fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,"a".repeat(64)+".json"),JSON.stringify(event));
    fs.writeFileSync(path.join(folder,"b".repeat(64)+".json"),JSON.stringify({...event,node:"claude-2"}));
    const sample=Math.floor(Date.now()/1000)-7400;
    const r={five_hour_pct:null,five_hour_status:"expired",five_hour_resets_at:sample+200,
      seven_day_pct:12,seven_day_status:"allowed",seven_day_resets_at:sample+80000,updated_at:sample};
    fs.writeFileSync(path.join(dir,"quota.json"),JSON.stringify({[node]:r}));
    const out=collectSummaries(db,dir,[node]);
    assert.equal(out.events_ingested,1);
    assert.equal(out.rejected,1);
    assert.equal(out.quotas_updated,1);
    assert.equal(collectSummaries(db,dir,[node]).events_ingested,0);
    const q=db.getAllQuotas({expectedFleetNodes:[node]}).accounts[0];
    assert.equal(q.updated_at_ms,sample*1000);
    assert.equal(q.account_id,"us-claude-1");
    assert.equal(q.stale,true);
    fs.writeFileSync(path.join(dir,"quota.json"),JSON.stringify({[node]:{...r,path:"x"}}));
    assert.throws(()=>collectSummaries(db,dir,[node]),/invalid_quota/);
  } finally { db.close();fs.rmSync(dir,{recursive:true,force:true}); }
});
