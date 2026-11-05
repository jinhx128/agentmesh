import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { PermitRecoveryList } from "../apps/studio-web/src/features/recovery/RecoveryCenter.js";
import type { PermitRecoveryRecord } from "../apps/studio-web/src/api/recovery.js";
const record: PermitRecoveryRecord={id:'claim',hash:'a'.repeat(64),phase:'starting',status:'unknown',owner:null,process:null,resources:[],canRelease:false,reason:'启动窗口未知'};
const render=(claims:PermitRecoveryRecord[])=>renderToStaticMarkup(React.createElement(MantineProvider,{},React.createElement(PermitRecoveryList,{claims,disabled:false,onRelease(){}})));
test('unknown and invalid records display evidence but no release control',()=>{
  const html=render([record,{...record,id:'broken',status:'invalid'}]);assert.match(html,/启动窗口未知/);assert.doesNotMatch(html,/核对并释放这一项/);
});
test('a confirmed releasable record offers only its own release control',()=>{
  const html=render([{...record,status:'releasable',canRelease:true}]);assert.match(html,/核对并释放这一项/);assert.match(render([]),/当前没有执行许可占用/);
});
