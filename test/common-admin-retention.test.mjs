import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
const source = await fs.readFile(new URL('../routes/commonAdmin.js', import.meta.url),'utf8');
const pattern = source.slice(source.indexOf('const BACKUP_FILE_PATTERN ='),source.indexOf('const backupName ='));
const helper = pattern + source.slice(source.indexOf('const pruneBackups ='),source.indexOf('const createBackup ='));
const deletion = source.slice(source.indexOf("app.delete('/api/backups/:filename'"),source.indexOf("app.post('/api/backups/restore'"));
async function fixture() {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'retention-'));
  const backupLogPath=path.join(dir,'backup-log.json');
  const history=[{filename:'backup-old.zip',status:'success',trigger:'automatic'},{filename:'backup-new.zip',status:'success',trigger:'manual'}];
  await fs.writeFile(backupLogPath,JSON.stringify(history));
  await fs.writeFile(path.join(dir,'backup-old.zip'),'old');await fs.writeFile(path.join(dir,'backup-new.zip'),'new');await fs.writeFile(path.join(dir,'unrelated.zip'),'keep');
  let remove;
  const context={fs,path,backupDir:dir,backupLogPath,persistentBackups:()=>false,readBackupLog:async()=>JSON.parse(await fs.readFile(backupLogPath,'utf8')),withDataOperation:fn=>fn(),app:{delete:(url,fn)=>{remove=fn;}}};
  vm.runInNewContext(`${helper}\nthis.prune=pruneBackups;${deletion}`,context);
  const call=async(filename)=>{const res={statusCode:200,status(code){this.statusCode=code;return this;},json(data){this.data=data;return this;}};await remove({params:{filename}},res,error=>{res.statusCode=error.status||500;res.error=error;});return res;};
  return {dir,prune:context.prune,call,history:context.readBackupLog,cleanup:()=>fs.rm(dir,{recursive:true,force:true})};
}
test('existing manual and automatic backups are reconciled to one archive and one history',async()=>{
  const f=await fixture();try{await f.prune('backup-new.zip');assert.deepEqual((await fs.readdir(f.dir)).sort(),['backup-log.json','backup-new.zip','unrelated.zip']);assert.equal((await f.history()).length,1);assert.equal((await f.history())[0].trigger,'manual');}finally{await f.cleanup();}
});
test('manual deletion removes latest ZIP and history and rejects traversal or unknown filenames',async()=>{
  const f=await fixture();try{
    assert.equal((await f.call('../backup-new.zip')).statusCode,400);
    assert.equal((await f.call('backup-unknown.zip')).statusCode,404);
    assert.equal((await f.call('backup-new.zip')).data.deleted,true);
    await assert.rejects(fs.access(path.join(f.dir,'backup-new.zip')));
    assert.equal((await f.history()).length,1);await fs.access(path.join(f.dir,'unrelated.zip'));
  }finally{await f.cleanup();}
});
test('missing latest backup never triggers pruning of older files',async()=>{
  const f=await fixture();try{await assert.rejects(f.prune('backup-missing.zip'));await fs.access(path.join(f.dir,'backup-old.zip'));assert.equal((await f.history()).length,2);}finally{await f.cleanup();}
});

test('backup file names start with finance- (older backup- files are still accepted)', () => {
  const context = {};
  vm.runInNewContext(`${pattern}\nthis.pattern=BACKUP_FILE_PATTERN;`, context);
  for (const name of ['finance-2026-12-02T10-00-00-000-JST.zip', 'backup-2026-12-02T06-45-43-841-JST.zip']) assert.ok(context.pattern.test(name), name);
  for (const name of ['chounaikai-2026.zip', 'finance-../x.zip/', 'backup-log.json', 'finance-a b.zip']) assert.ok(!context.pattern.test(name), name);
});
