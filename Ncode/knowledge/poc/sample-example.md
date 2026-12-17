# example-component RCE（示例，格式演示）

- 受影响版本：example-component <= 1.2.3
- 公开来源：nuclei-templates / 厂商公告（按实际填写）
- 验证要点：请求 `POST /api/run` 携带 `cmd` 参数返回命令输出即命中；无回显用 DNS 外带确认
- 判据：响应出现标记串 or 回连命中
