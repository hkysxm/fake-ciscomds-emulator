# MDS 日常运维练习

命令参考里可以按用途浏览或直接搜索命令。下列示例使用初始实验环境，主机接在 fc1/1，存储接在 fc1/2，两端都在 VSAN 10。换成自己的端口时，可输入 `show interface fc3/17 ?` 查看该端口的查询选项。命令中的尖括号表示需要替换的参数。

## 由端口查到设备和生效的 Zone

```text
show vsan brief
show vsan membership interface fc1/1
show flogi database interface fc1/1
show fcns database pwwn 21:00:00:24:ff:01:00:01 detail
show device-alias pwwn 21:00:00:24:ff:01:00:01
show zone member device-alias ESXI01_HBA_A vsan 10
show zone active member interface fc1/1 vsan 10
show zoneset analysis active vsan 10
fctrace device-alias STORAGE01_CTL_A vsan 10
fcping device-alias STORAGE01_CTL_A vsan 10
```

FLOGI 和 FCNS 仅列出已登录的 F 端口。拔掉模拟光模块后，设备会从登录表消失，活动 Zone 仍可查到成员。用 `show zoneset analysis active vsan 10` 找出离线的 pWWN。使用 `show zoneset analysis name PROD_FABRIC vsan 10` 核对配置库中的同名集合。路径测试从该 VSAN 内第一个模拟主机端口发起，依据活动 Zone 和故障状态报告本地路径，不跨两台模拟交换机转发。

## 误码、拥塞和级联链路

```text
show interface fc1/1-2 brief
show interface counters errors non-zero
show interface fc1/1-2 transceiver details
show interface fc1/1-2 counters rates
show interface fc1/2 bbcredit
show interface counters slowport
show interface fc1/1 switchport
show port-channel summary
show fcdomain address-allocation vsan 10
show fspf interface vsan 10
show topology vsan 10
```

在侧栏注入 CRC 错误或 BB Credit 耗尽，再对比单口和汇总计数。解除 CRC 故障后，历史误码会保留到执行 `clear counters interface fc1/1`。速率、光功率和等待时间使用实验数据。级联查询依据本机端口状态和允许的 VSAN 生成。

## 增强 Zoning 的提交和撤销

下面的练习把当前 Zone 复制到新集合，检查差异后放弃。最后一条命令应仍显示原先的活动集合。已启用 overwrite-control 时，直接用其他集合覆盖活动集合会被拒绝。

```text
configure terminal
zone mode enhanced vsan 10
zone clone ESXI01_STORAGE01 APP_TEST vsan 10
zoneset name LAB_SET vsan 10
  member APP_TEST
exit
zoneset activate name LAB_SET vsan 10
show zone pending-diff vsan 10
show zone pending vsan 10
show zone status vsan 10
no zone commit vsan 10
end
show zoneset active vsan 10
```

要让变更生效，把 `no zone commit vsan 10` 换为 `zone commit vsan 10`。提交与保存启动配置是两步操作。只编辑完整配置库时，已激活的 ZoneSet 保持原样，重新激活并提交后才改变访问关系。不同 VSAN 的暂存区相互独立。刷新浏览器可继续编辑，执行 `reload` 会放弃未提交内容。这里模拟单机事务，不实现多交换机锁协商。

还可以使用 `zone rename`、`fcalias rename` 和 `zoneset rename` 修改完整库，或用 `copy active-zoneset full-zoneset vsan 10` 把活动集合和对应的 Zone 复制回完整库。复制会覆盖同名对象并保留其他对象。

## 备份、差异和回滚

```text
checkpoint BEFORE
copy running-config bootflash:before.cfg
configure terminal
interface fc1/3
  description TEST_CHANGE
end
show diff rollback-patch checkpoint BEFORE running-config
rollback running-config checkpoint BEFORE
show running-config diff
show checkpoint summary
dir bootflash:
show file bootflash:before.cfg
```

差异中的 `-` 是前一份配置独有的行，`+` 是后一份独有的行，子命令会附带所属接口或配置段。回滚会保留接线、故障、计数器和已安装的模拟版本，不会改写启动配置。存在未提交的 Zoning 或 device-alias 变更时，需要先提交或放弃。

检查点和模拟 bootflash 文件保存在当前浏览器的当前设备中。可以用 `no checkpoint BEFORE` 和 `delete bootflash:before.cfg` 清理。文件只支持模拟器自身保存的配置快照。设备重置会清空本机备份。

## 管理和日志

```text
show system redundancy status
show system reset-reason
show module 1
show ip interface brief vrf management
show ip route vrf management
show ip arp vrf management
show hosts
show logging server
show logging level
show ntp servers
show aaa groups
show radius-server
show snmp host
show terminal
show cli history
show running-config | section ^interface mgmt0$
show logging logfile | last 10
```

在 mgmt0 下使用 `shutdown` 或 `no shutdown` 会联动管理路由、ARP 和模拟 ping。DNS、RADIUS 和 SNMP 主机仅用于配置练习。使用 `terminal monitor` 回显命令触发的日志，用 `terminal no monitor` 关闭。终端长度和宽度作为会话设置保存，网页继续使用滚动显示。
