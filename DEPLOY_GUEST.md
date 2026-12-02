# 矿洞夺宝 · 单机模式部署指南

本部署形态采用 **GitHub Pages 前端（`https://ymyh233.me/kddb/`）+ Cloudflare Worker 默认 `workers.dev` 后端**，零 DNS 改动，不涉及红包站结算。

## 1. 部署 Cloudflare Worker（`guest` 环境）

在 `game/` 目录下执行。注意：`wrangler login` 的 OAuth 回调在本机行不通（回调到本机 localhost），不要用它；Cloudflare 已接通（账号 960236607@qq.com，API token 存为 `custom.cloudflare`，Edit Cloudflare Workers 模板），用下面的 helper 跑 wrangler（它只给子进程设 `CLOUDFLARE_API_TOKEN`，不打印 token 值）：

```bash
cd game
WRANGLER_CWD=~/workspace/kddb/game python3 ~/workspace/custom-connectors/custom.cloudflare/bin/wrangler-auth.py whoami
```

`whoami` 打印出账号名和账号 ID（`c3e78fd9c7bb78509dcee7aa080bd9af`）即验证通过（注意：`GET /client/v4/user/tokens/verify` 对这个模板 token 会 401，用 whoami 或 Workers 列表验证，不要用它判断）。

现生成两把全新的随机密钥（每次运行 `openssl rand -hex 32` 各生成一把，**不要复用 `game/.dev.vars` 里的本地测试值**），分别写进 `guest` 环境的 Secret：

```bash
openssl rand -hex 32
WRANGLER_CWD=~/workspace/kddb/game python3 ~/workspace/custom-connectors/custom.cloudflare/bin/wrangler-auth.py secret put TICKET_KEY --env guest

openssl rand -hex 32
WRANGLER_CWD=~/workspace/kddb/game python3 ~/workspace/custom-connectors/custom.cloudflare/bin/wrangler-auth.py secret put BOT_KEY --env guest
```

记下你填入的 `BOT_KEY`（第 3 步配置机器人驱动要用）。然后部署 Worker：

```bash
WRANGLER_CWD=~/workspace/kddb/game python3 ~/workspace/custom-connectors/custom.cloudflare/bin/wrangler-auth.py deploy --env guest
```

部署完成后，记下终端输出的 `workers.dev` 地址（例如 `https://kddb-guest.<你的子域>.workers.dev`）。

## 2. 构建并发布前端到 GitHub Pages

在 `page/frontend/` 目录下，用上一步拿到的 `workers.dev` 地址构建 `pages` 产物：

```bash
cd page/frontend
KDDB_API_BASE=https://<上一步的 workers.dev 地址>/v3/api/ npm run build:pages
```

构建产物会输出到 `page/frontend/dist-v3-pages/`。把该目录里的全部内容拷进 `piaoni233.github.io` 仓库的 `kddb/` 子目录，提交并推送到 GitHub Pages，上线后访问地址为 `https://ymyh233.me/kddb/`。

## 3. 在 EC2 上安装并启动机器人驱动

在 EC2 上将仓库克隆到 `/home/ubuntu/kddb`，然后按 `game/scripts/guest-bot.service` 顶部的注释操作：

1. 复制 systemd unit 文件：
   ```bash
   sudo cp /home/ubuntu/kddb/game/scripts/guest-bot.service /etc/systemd/system/guest-bot.service
   ```
2. 创建 `/etc/kddb-bot.env` 并限制权限（`chmod 600`），写入第 1 步的 Worker 地址和 `BOT_KEY`：
   ```ini
   KDDB_API_BASE=https://<上一步的 workers.dev 地址>/v3/api/
   KDDB_BOT_KEY=<第 1 步现生成的 BOT_KEY>
   KDDB_ROOMS=lobby-easy,lobby-normal,lobby-tough
   ```
   （只跑一间房时写 `KDDB_ROOM=<房间>` 代替 `KDDB_ROOMS`；驱动随机 0–10 秒调一次、一次一格。）
3. 重载并启动服务：
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now guest-bot
   ```
4. 后续开关机器人：
   ```bash
   sudo systemctl stop guest-bot
   sudo systemctl start guest-bot
   ```

## 4. 上线验证

1. 打开 `https://ymyh233.me/kddb/`，先到大厅（三栏：我的状态 / 难度选择 / 排行榜+战报）。
2. 选一个难度进入对应房间，确认顶栏有「见好就收」和「大厅」按钮、底栏显示源码链接 `源码：LeUKi/kddb`。
3. 挖几格，确认机器人会在有人活跃时自动挖格（随机 0–10 秒一次，一次一格；本房间榜里出现固定名字的人机和随机英文名的野人机）。
4. 点顶栏「见好就收」，确认结算成 MC 积分（收益卡显示这次结算的 MC 数，大厅“我的累计 MC”涨了）；再点一次不重复记。
5. 点底栏「收益」，确认分数以整数「MC」显示；大厅总榜看累计 MC、今日榜只计真人。

## 5. 注意事项

- **不要**往 `guest` 环境设置 `CLAIM_KEY`：单机模式结算发的是 MC 积分、不签凭证、不走红包结算，用不上这把私钥。
- 以后如果想迁到自定义域名（形态 B，如 `kddb.ymyh233.me`）：把 `game/wrangler.jsonc` 里 `env.guest.vars.PAGE_ORIGIN` 改成新域名，前端改回同源 `/v3/api/` 即可；页面里也可以通过提前设置 `window.__API_BASE__` 临时覆盖后端接口地址。
