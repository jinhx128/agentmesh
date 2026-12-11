import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { PermitRecoveryList } from "../apps/studio-web/src/features/recovery/RecoveryCenter.js";
import type { PermitRecoveryRecord } from "../apps/studio-web/src/api/recovery.js";
const record: PermitRecoveryRecord={id:'claim',hash:'a'.repeat(64),phase:'starting',status:'unknown',owner:null,process:null,resources:[],canRelease:false,canStop:false,reason:'启动窗口未知'};
const render=(claims:PermitRecoveryRecord[])=>renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(PermitRecoveryList,{claims,disabled:false,onRelease(){},onStop(){}})));
test('unknown and invalid records display evidence but no release control',()=>{
  const html=render([record,{...record,id:'broken',status:'invalid'}]);assert.match(html,/启动窗口未知/);assert.doesNotMatch(html,/核对并释放这一项/);assert.doesNotMatch(html,/停止执行进程/);
});
test('a confirmed releasable record offers only its own release control',()=>{
  const html=render([{...record,status:'releasable',canRelease:true}]);assert.match(html,/核对并释放这一项/);assert.match(render([]),/当前没有执行许可占用/);
});
test('an active record with a bound process offers a stop control and no release',()=>{
  const html=render([{...record,status:'active',phase:'running',process:{pid:4242,host:'localhost',start:'started'},canStop:true,reason:'持有者或进程组仍可能活动'}]);
  assert.match(html,/停止执行进程/);assert.doesNotMatch(html,/核对并释放这一项/);
  assert.doesNotMatch(render([{...record,status:'active',phase:'reserved',reason:'持有者仍可能活动'}]),/停止执行进程/);
  assert.doesNotMatch(render([{...record,status:'active',phase:'running',process:{pid:4242,host:'localhost',start:null},canStop:false,reason:'执行进程组已退出或无法安全定位'}]),/停止执行进程/);
});
