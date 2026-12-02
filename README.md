# session-stats

Claude Code 桌面版的会话统计侧栏：轮次、Token、API 参考费用、缓存命中率、本会话额度消耗、吞吐速度、5 小时/每周额度条、上下文进度（按 400k 自动压缩窗口），以及常驻的「立即压缩」按钮。

## 安装

终端会话里：

```
/plugin install session-stats --marketplace MiraiQWQ/session-stats
```

Shell 里：

```
claude plugin install session-stats --marketplace MiraiQWQ/session-stats
```

桌面版里 `/plugin` 不可用：点输入框旁的 +，选 Plugins，Add marketplace 填 `MiraiQWQ/session-stats`，再 Add plugin。

## 小功能

- 点额度的时间：在「剩余倒计时」和「重置时刻」之间切换
- 点上下文数字：k / M / 万 之间切换
