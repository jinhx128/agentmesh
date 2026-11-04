import assert from 'node:assert/strict';
import test from 'node:test';
import tty from 'node:tty';
import {syncBuiltinESMExports} from 'node:module';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createTerminalBridge} from '../packages/runtime/src/invocations/terminal-bridge.js';

test('terminal resize errors cancel through the managed signal instead of escaping the event loop',t=>{
 const root=realpathSync(mkdtempSync(path.join(os.tmpdir(),'terminal-resize-'))), original=tty.isatty, columns=process.stdout.columns;
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 t.mock.method(tty,'isatty',()=>true);syncBuiltinESMExports();
 const bridge=createTerminalBridge({command:['unused'],cwd:root,captureStdout:false,timeoutMs:1000,stdio:{stdin:'inherit',stdout:'inherit',stderr:'inherit'}},root)!;
 let resizes=0;
 try {
  bridge.attach({write(){},resize(){if(++resizes>1)throw new Error('closed PTY fd');}});
  process.stdout.columns=111;
  assert.doesNotThrow(()=>process.stdout.emit('resize'));
  assert.equal(bridge.signal.aborted,true);
 } finally {bridge.close();process.stdout.columns=columns;tty.isatty=original;syncBuiltinESMExports();}
});
