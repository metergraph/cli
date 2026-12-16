import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const example = process.argv[2]
if (!['orders','routing','billing'].includes(example)) throw Error('Choose orders, routing or billing')
const cwd = mkdtempSync(join(tmpdir(), 'metergraph-example-'))
const cli = fileURLToPath(new URL('../bin/metergraph.js', import.meta.url))
function run(args, code=0) {
  const r = spawnSync(process.execPath,[cli,...args],{cwd,encoding:'utf8'})
  console.log('$ metergraph '+args.join(' '), '\n'+r.stdout.trim())
  assert.equal(r.status,code,r.stderr || 'Unexpected exit')
}
console.log('Synthetic example. Files kept in '+cwd)
if(example==='orders'){
  run(['demo','--out','.'])
  for(const arm of ['floor_a1','floor_a2','t1'])
    run(['eval','run','quantity.json','--sample','--arm',arm],arm==='t1'?21:0)
} else {
  const fixture = JSON.parse(readFileSync(new URL('./'+example+'/cases.json',import.meta.url)))
  const rows = fixture.cases.map(([input,,actual],i)=>({
    id:'case-'+i, type:'GENERATION', model:'synthetic',input,output:{[fixture.field]:actual}
  }))
  writeFileSync(join(cwd,'observations.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n')+'\n')
  run(['dataset','build','observations.jsonl','--rows','all','--out','data'])
  run(['dataset','verify','data'])
  run(['eval','create','data','--field',fixture.field,'--split','all','--out','checks.json'])
  const path=join(cwd,'checks.json')
  const suite=JSON.parse(readFileSync(path))
  assert.equal(suite.checks.length,rows.length)
  for(const check of suite.checks) check.expected=fixture.cases[Number(check.caseId.slice(5))][1]
  writeFileSync(path,JSON.stringify(suite,null,2))
  run(['eval','run','checks.json','--dataset','data'],21)
  if(example==='billing'){
    const py = process.env.PYTHON || spawnSync('python3',['-c','import sys;print(sys.executable)'],{encoding:'utf8'}).stdout?.trim()
    assert(py,'Set PYTHON to an absolute Python 3.11+ executable path')
    const args=['train','classifier','--dataset','data','--labels','checks.json','--python',py]
    run([...args,'--dry-run'])
    run([...args,'--approve','--out','model'])
    run(['export','model','--out','portable'])
    const result=spawnSync(py,['-I','-S','portable/predict.py'],{cwd,encoding:'utf8',input:JSON.stringify(['My invoice is wrong','I cannot log in'])})
    assert.equal(result.status,0,result.stderr)
    const predictions=JSON.parse(result.stdout)
    assert.equal(predictions.length,2)
    assert(predictions.every(v=>typeof v==='boolean'))
    console.log('Standalone Python predictions',predictions)
  }
}
