import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { PermitRecoveryList, RecoveryCenter } from "../apps/studio-web/src/features/recovery/RecoveryCenter.js";
import type { PermitRecoveryRecord } from "../apps/studio-web/src/api/recovery.js";
import { RecordModeTabs } from "../apps/studio-web/src/features/workspaces/RecordModeTabs.js";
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
test('recovery center filters by a dropdown and keeps refresh on the filter row',()=>{
  const html=renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(RecoveryCenter,{client:{} as any,modeTabs:React.createElement(RecordModeTabs,{value:"recovery",onChange(){}})})));
  assert.match(html,/恢复中心/);
  assert.match(html,/class="workspace-record-list-header"[\s\S]*class="workspace-brand"[\s\S]*\/brand\/agentmesh\.svg[\s\S]*恢复中心/,"恢复中心左侧栏顶部显示 AgentMesh logo");
  assert.match(html,/aria-label="按状态筛选"/);
  assert.doesNotMatch(html,/全部 \d|可释放 \d|占用 \d|待核对 \d/,'filter options carry no counts');
  assert.match(html,/aria-label="本机执行许可与残留进程的恢复入口/);
  assert.doesNotMatch(html,/mantine-SegmentedControl-root/,'status filter is a dropdown, not segmented tabs');
  assert.match(html,/workspace-record-tools[\s\S]*共 0 条[\s\S]*aria-label="刷新证据"[\s\S]*class="workspace-record-list/);
  assert.doesNotMatch(html,/条匹配/);
  assert.doesNotMatch(html,/刷新仅读取证据/,'the hint row is gone');
  assert.doesNotMatch(html,/mantine-Badge/,'the title no longer repeats the total as a badge');
});
