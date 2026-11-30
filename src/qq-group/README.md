# QQ 群单次签到

独立进程，适用于一个指定的 QQ 群。使用 SQLite 保存一对一绑定，独立于原有 QQ 私聊服务。支持 **QQ 官方机器人（`official`）** 与 **NapCatQQ / OneBot 11（`onebot`）** 两种接入方式。

## 启动

1. 使用支持 `node:sqlite` 的 Node.js 22.13 或更新版本。在仓库根目录安装现有依赖。
2. 把 `.env.qq-group.example` 复制为 `.env.qq-group.local`，按所选协议填写配置（不要提交配置文件）：
   - **`QQ_GROUP_PROTOCOL=official`（QQ 官方群机器人，需企业认证）**：填入 `QQ_GROUP_APP_ID`、`QQ_GROUP_APP_SECRET`、`QQ_GROUP_OPENID`、`QQ_GROUP_ADMIN_OPENID` 和 64 位十六进制 `QQ_GROUP_INBOX_SECRET`。
   - **`QQ_GROUP_PROTOCOL=onebot`（NapCatQQ / OneBot 11，个人 QQ 小号扫码登录）**：填入真实群号 `QQ_GROUP_ID`、管理员真实 QQ 号 `QQ_GROUP_ADMIN_QQ`、`QQ_GROUP_ONEBOT_TOKEN`（16～128 位字符），并配置正向 `QQ_GROUP_ONEBOT_WS_URL`（如 `ws://127.0.0.1:3001`）或反向 `QQ_GROUP_ONEBOT_LISTEN_PORT`（二选一）。
3. 两种模式均需为 `QQ_GROUP_ADMIN_TOKEN` 生成 24～128 位高强度口令，并填入已授权账号的 `QQ_GROUP_UCAS_PASSWORD`。
4. 执行 `npm run qq:group`（或使用 [deploy/qq-group/](../../deploy/qq-group/compose.example.yaml) 的 Docker Compose 模板运行 NapCatQQ + `ucas-qq-group`）。后台默认在 `http://127.0.0.1:3111/`，用户名是 `admin`，密码是 `QQ_GROUP_ADMIN_TOKEN`，可通过 SSH 端口转发访问。

数据默认写入 `data/qq-group/<AppID>/<群 OpenID>/`（`onebot` 模式为 `data/qq-group/onebot/<群号>/`）。

## 绑定和签到

1. 群成员发送 `@机器人 绑定 学号`。服务会在后台使用 `学号 + QQ_GROUP_UCAS_PASSWORD` 调用 UCAS 登录校验；校验通过后绑定立即生效（一个 QQ 与一个学号一一对应，无需管理员审核），校验失败则不保存绑定。
2. 群成员可发送 `@机器人 绑定状态` 查看当前绑定状态，或发送 `@机器人 解绑` 解除自己的绑定后再重新绑定。
3. 管理员可通过私聊机器人发送 `已绑定` 查看当前绑定列表、发送 `解绑 学号` 强制解绑，或登录本地管理后台（`http://127.0.0.1:3111/`）查看并解绑。
4. 已绑定的群成员发送 `@机器人 签到`。服务查询当天课表，匹配从上课前 30 分钟到下课的课程，返回已签到状态或提交一次签到。时间窗口重叠时可发送 `@机器人 签到 课程名`。服务在群里 @ 发起者并回复课程名与结果。
