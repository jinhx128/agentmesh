# Room SDK 与 CLI

> 历史旧引擎说明。当前工作空间客户端分支已经移除 rooms 执行入口，返回
> REMOVED_COMMAND/退出2；不迁移旧数据，也不把这些旧接口接回共享 runtime。
> 新版请读 [工作空间客户端协议](workspace-clients.md)。以下仅供历史测试原语参考。

SDK通过本机服务HTTP操作，不读写Room存储文件：

```ts
import { RoomClient } from '@agentmesh/sdk'; // 仓库内 SDK 包入口
const client = new RoomClient({ url: 'http://127.0.0.1:4777', token });
const rooms = await client.list({ scope: 'current' });
const detail = await client.overview(roomId);
const receipt = await client.command(roomId, request);
```

SDK源码入口为`packages/sdk/src/rooms.ts`，root SDK导出`RoomClient`。仅接受literal
127.0.0.1/[::1]的HTTP origin，不接受远程域名、URL内凭据或重定向。token只送
Authorization header；超时覆盖响应body，读取上限8MiB，错误不回显服务器正文
或传输错误。GET校验核心响应结构、ID和版本；409/422合法命令回执返回给调用方，
需检查receipt.status，不自动刷新revision或重复提交。

CLI：

```sh
agentmesh rooms list --scope current
agentmesh rooms show <room-id>
agentmesh rooms history <room-id> --after 0 --limit 100
agentmesh rooms command <room-id> --file command.json
agentmesh rooms member-command <room-id> --file command.json --url http://127.0.0.1:4777
```

输出为JSON；被拒绝的业务回执退出1。命令文件必须是普通文件、最大2MiB，并符合
核心RoomCommandRequest合同。身份actor不得放请求体。token使用
`AGENTMESH_ROOM_TOKEN`环境变量，不接受`--token`避免进入argv/历史。可用
`AGENTMESH_ROOM_URL`或`--url`显式指定服务；显式URL凭据仍由用户配置。

未指定URL时只为用户命令查询私有服务记录：
`~/.local/share/agentmesh/room-servers`目录0700、记录0600，含本机进程启动身份，
匹配真实workspace并通过已认证server-info核对随机实例ID。多个活服务明确
报歧义；不随意选端口，不使用supervisor lease UUID当密码。服务关闭删除自己的
原记录，不删除替换/篡改记录。只有带authToken的服务发布；无认证CLI Studio
可继续显式URL使用原本机user模式，但不能签发成员凭据。

成员凭据由已认证用户通过POST `/api/rooms/<id>/member-credentials`
对当前running turn签发，默认5分钟、最长1小时。随机token仅返回一次且no-store，
服务内存只保存摘要与room/workspace/member/turn/attempt/epoch/goal代际。重启失效。
只能访问member-commands；不能转到用户commands/create/probe等接口。
提交时在body后、资源等待后及事务锁内（含幂等重放前）重验凭据及当前回合。
暂停/结束/epoch变化/过期均拒绝。缺失或错误token不降级为user。

当前发现的是提供相同共享存储事务的本机Studio服务，不保证该服务拥有每个群的
scheduler lease；只有原supervisor owner会启动provider。成员CLI凭据尚未向
禁工具profile注入，环境凭据也不代表模型有shell能力；P7.3接入时须提供经验证的
受控通道并保持完整调用身份绑定。不要让模型凭token自授workspace写入权限。
