# 2026 MDS 配置基线

依据用户提供的工作簿逐行整理。测试夹具保留工作表名称和单元格位置；密码、共享密钥、community、地址替换为实验值，不内置原表凭据。附件中的生产操作说明仅作为需求资料。

| 工作表 | 回放命令数（包含重复命令） |
| --- | ---: |
| MDS9710上线 | 131 |
| MDS9396T上线 | 126 |
| MDS9396S上线 | 125 |
| MDS9148S上线 | 125 |
| 利旧设备再上线 | 10 |

`tests/baseline.test.ts` 对 517 条命令逐条执行并保留单元格失败定位，额外检查状态、查询、保存/重载、参数拒绝和旧数据迁移。

## 新增范围

- 管理：点分十进制掩码、密码强度配置、本地账号和角色、硬件 ejector、电源冗余、功能开关、时区、console/vty 超时与会话限制。
- 系统：默认 shutdown/F/E/trunk、默认 enhanced zoning 和 full 分发、edge/core timeout。默认接口参数作用于未显式覆盖的端口，`default interface` 恢复系统默认。
- NTP：prefer、distribute、commit/abort 和状态查询。配置在本地立即生效；commit/abort 仅模拟分发操作，不撤销已生效的本地 server 配置。
- Port-monitor：策略子模式、core/edge 类型、表中全部 16 种 counter 名称、阈值/event/portguard 参数、激活/停用、删除、查询。
- Fabric：带引号的 VSAN 名称、跨模块范围、增强模式、overwrite-control。启用 overwrite-control 后，替换不同的活动 zoneset 前必须先停用旧 zoneset。
- Port-channel：无成员时预配置，后加入成员继承模式/速率/trunk/允许 VSAN；`channel mode active`、`switchport description`、`switchport rate-mode dedicated`。
- 管理服务：Syslog、TACACS key/host、AAA 服务器组/认证/授权/记账、SNMP community、EEM applet/syslog action；支持相关 `show`、`no` 和手动 `event manager run`。
- 运维：模拟 `install all kickstart … system …`、`show boot`、`show install all status`、`write erase`。擦除仅清除启动配置，随后 reload 才恢复空配置。
- CLI：分号串联（引号内分号保留）、`| i ^fc|pid` 正则或运算和链式过滤、批量 transceiver 查询、命令参考与上下文帮助。

所有新增配置进入运行/启动快照；旧浏览器存档迁移后保留既有设置。

## 表格参数与机型

`fcx/y`、`XX`、`ip_address`、`netmask`、`x-y`、`z` 必须替换成实际参数。`8000/16000/32000` 表示三种备选速率，单次命令选择一个值；`show version/show module` 应分成两条命令。

9710 的接口扩展为四块 48 口模块以支持表内 fc3、fc4。界面仍保留 9710 / 9396 两种模拟设备；9396T、9396S、9148S 工作表验证的是共用命令语法，不表示已实现各机型的物理限制。原表 9148S 页包含超过 48 的端口编号，因此其回放使用 9396 的 96 口逻辑端口布局。

## 模拟边界

固件安装仅更新模拟版本/镜像信息，不下载或执行镜像。AAA、SNMP、NTP、Syslog 不连接真实服务器；密码检查、登录会话限制、电源和硬件控制仅保存配置。Port-monitor 保存策略和查询状态，不运行真实定时采样或自动 errordisable；EEM 支持手动运行 syslog action，不运行硬件事件调度。enhanced zoning 支持按 VSAN 暂存、查看差异、提交和撤销，详见[日常运维练习](operations.md)。多交换机锁协商未模拟。完整硬件、外部认证和真实 FC 转发仍不在模拟范围内。

例如：

```text
config t
port-monitor name LAB_EDGE
  logical-type edge
  counter link-loss poll-interval 60 delta rising-threshold 5 event 4 falling-threshold 0 event 4
exit
port-monitor activate LAB_EDGE
show port-monitor
copy run start
```
