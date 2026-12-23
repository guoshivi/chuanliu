# 川流不息 (Chuanliu)

> **100% Rust** 打造的本地一体化短视频电商工作台与 Agent-Native CLI（遵循 [CLI-Anything](https://github.com/HKUDS/CLI-Anything) 规范）。  
> 集 **经营数据总览、选品中心、纯 Rust PP-OCRv4 商品图去文字、9 版式图转视频、8 布局多宫格拼图、千川保本 ROI 与 7 大自动化风控规则、巨量千川 OpenAPI、抖音创作者平台 CDP 自动发布与守护调度、以及 15 脚本全功能 Chrome 选品扩展** 于一体。  
> **完全本地运行 · 内置 SQLite · 零云端锁定 · 无任何授权/付费墙限制。**

---

## 一、怎么跑起来？（3 步极速上手）

### 第 1 步：准备环境
- **Rust 工具链**（若从源码编译）：安装 [rustup](https://rustup.rs/)（推荐 Rust 1.85+）
- **FFmpeg**（用于图转视频、多宫格拼图、音频混音与合规检测）：确保 `ffmpeg` 在系统 `PATH` 中，或通过环境变量 `DOUBAO_FFMPEG` / 配置文件指定路径
- **PP-OCRv4 检测模型**（可选，仅「商品图去文字」需要）：放置 `ppocrv4_det.onnx` 到 `models/ppocrv4_det.onnx` 或设置环境变量 `TEXTCLEAN_MODEL`
- **Chrome 或 Microsoft Edge**（可选，仅「抖音扫码与 CDP 自动发布」需要）

### 第 2 步：编译程序
```powershell
git clone https://github.com/guoshivi/chuanliu.git
cd chuanliu

# 编译发布版单文件可执行程序（生成 target\release\chuanliu.exe）
cargo build --release
```

### 第 3 步：一键启动可视化工作台
**方式 A（Windows 最简单）**：直接双击仓库根目录下的 **`启动川流不息.bat`**，会自动在后台启动本地服务并打开浏览器进入工作台。

**方式 B（命令行启动）**：
```powershell
.\target\release\chuanliu.exe serve --host 127.0.0.1 --port 8765
```
然后在浏览器打开：**http://127.0.0.1:8765/dashboard**

> 首次打开建议点击右上角 **「填充演示数据」**，即可立即体验 30 天趋势图、爆品榜单、账户盈亏表、订单明细、7 大规则评估和一键重建计划。右上角也支持 **深色 / 浅色主题** 自由切换。

### macOS（M 系列 / Intel）发给朋友怎么用？
仓库已内置 **GitHub Actions 自动打包**（[`.github/workflows/build-macos.yml`](.github/workflows/build-macos.yml)）：
1. 打开 GitHub 仓库 → **Actions** → 点开最新的 **Build macOS Packages** 构建记录，下载对应压缩包直接发给朋友：
   - M1 / M2 / M3 / M4 芯片：下载 `chuanliu-macOS-AppleSilicon-M1-M4`
   - Intel 芯片：下载 `chuanliu-macOS-Intel`
2. 朋友解压后，安装视频依赖（终端执行一次即可）：
   ```bash
   brew install ffmpeg
   ```
   （若要用「商品图去文字」，把 `ppocrv4_det.onnx` 放进解压后的 `models/` 目录即可）
3. **双击 `启动川流不息.command`**（首次若提示无法打开，右键 →「打开」→「仍要打开」；或在终端执行 `xattr -dr com.apple.quarantine . && chmod +x 启动川流不息.command chuanliu && ./启动川流不息.command`），浏览器会自动打开 `http://127.0.0.1:8765/dashboard`。
4. 在工作台左侧「**账户与授权**」登录他自己的抖包账号即可复用千川 OpenAPI 通道；浏览器扩展同样加载包里的 `extension/` 文件夹即可。

---

## 二、怎么安装配套 Chrome 选品扩展？

仓库内 [extension/](extension/) 目录已自带完整 15 脚本的 MV3 浏览器扩展，默认直连本地 `http://127.0.0.1:8765/api/v1`，本地免登录自动鉴权：

1. 先保持 `chuanliu.exe serve --port 8765` 运行。
2. 在 Chrome / Edge / Ego 浏览器地址栏输入 `chrome://extensions/` 并打开右上角 **「开发者模式」**。
3. 点击 **「加载已解压的扩展程序」**，选中本仓库里的 `extension` 文件夹。
4. 点击浏览器右上角的「川流不息」扩展图标，即可看到已连接本地 `127.0.0.1:8765/api/v1`，支持在以下站点直接使用：
   - **巨量百应**（`buyin.jinritemai.com`）：自动监听商品接口、卡片已选/黑名单描边、快捷入库、悬浮选品面板
   - **巨量罗盘**（`compass.jinritemai.com`）：配额绕过、自动切类目、短视频自动翻页采集入库、合规预检
   - **抖音网页版**（`www.douyin.com`）：视频页一键「添加素材」入库
   - **考古加**（`www.kaogujia.com`）：自动定位商品与关联视频采集面板
   - **巨量千川创建页**（`qianchuan.jinritemai.com`）：自动算保本 ROI、一键填入标准计划名与话题标题

---

## 三、详细使用方法

### 1. 可视化 Web 工作台（9 大功能模块）

| 导航页 | 使用方法 |
|---|---|
| **数据总览** | 查看 8 项核心 KPI（净佣金/千川消耗/净利润/有效销售额/有效单数/ROI/单成本/在投账户）、近 30 天双线面积趋势图、爆品榜单、账户盈亏表，并支持按状态与关键词筛选订单明细。 |
| **选品中心** | ① 手动输入商品 ID/价格/佣金率加入选品；② 粘贴本地 `.xlsx`/`.csv` 路径（表头含 `商品ID`、`千川账户名`）批量导入；③ 创建分组、标记推送队列与领取待合成商品；④ 查看扩展自动同步的公共商品池。 |
| **千川自动化** | 内置 7 大规则（`loss_stop` 亏损关停、`auto_delete` 自动删计划、`budget_add` 自动加预算、`cost_query` 成本监控、`material_clean` 低效素材清理、`plan_rebuild` 爆品重建、`jian_plan` 自动建计划）。可直接修改每条规则的 JSON 阈值参数、切换「干跑/真实」模式、点「干跑预演」或「立即执行」；同时支持管理自动化方案分组、告警规则和计划降 10% ROI 一键重建。 |
| **账户与授权** | 添加/启停投流与发布账户（设置余额预警线与每日发布上限）；填入巨量千川开放平台 `App ID` / `Secret` / `Access-Token` 后，可一键打开真实 OAuth 授权页并同步真实账户余额。 |
| **媒体工坊** | 无需记命令，网页端直接填路径执行：① **商品图智能去文字**（纯 Rust PP-OCRv4 ONNX 检测 + 8 邻域扩散修复，支持干跑与覆写）；② **千川视频合规探测**；③ **经典图转视频**（支持 9 套拼贴版式 `t1`–`t9`、≤3s 视频开场段、PNG 贴纸角标、BGM 混音）；④ **满屏多宫格拼图视频**（8 种独立运镜布局 + 标题/卖点字幕）；⑤ **创作资产库**管理。 |
| **抖音发布** | ① 点「唤起扫码浏览器」打开独立 Chrome/Edge 扫码登录 `creator.douyin.com`，点「检测登录态」确认 Cookie；② 填写 MP4 路径、标题、话题（自动清洗且限 5 个）、可选挂车商品 ID 与竖封面路径，支持「干跑预检」或勾选「自动点击发布并校验 `aweme_id`」；③ 配置并启动 **后台守护进程**（支持「有品轮询」或「定时 `HH:MM` 发布」）。 |
| **ROI 计算器** | 输入佣金率、预估退货率、目标倍数与客单价，按 `保本 ROI = 1 / (佣金率 × 0.9 × (1 - 退货率)) × 倍数` 即时测算，并支持变量模板（`{日期10.24}`、`{佣金率}`、`{结算保本ROI}`、`{商品ID}`、`{随机数}` 等）一键生成标准计划名。 |
| **黑名单风控** | 粘贴标题/口播稿实时扫描敏感词；支持维护违规词库（绝对化用语/医疗承诺/虚假宣传/价格欺诈）、高危达人（子串模糊匹配）与违规商品黑名单。 |
| **消息与扩展** | 查看余额不足与规则命中通知，一键全部已读，并附扩展安装说明。 |

---

### 2. 命令行（CLI）与 AI Agent JSON 模式

所有命令均支持 `--json`（`-j`）输出严格 JSON 信封 `{ "ok": true|false, "command": "...", "data"|"error": ... }`，方便 AI Agent（Claude Code / Antigravity / Codex 等）或自动化脚本直接调用：

```powershell
# 查看依赖与硬件加速状态（FFmpeg / NVENC / PP-OCRv4 ONNX / 浏览器）
chuanliu config check-deps --json

# 填充演示数据 & 查看经营总览
chuanliu dashboard seed-demo --json
chuanliu dashboard overview --json

# 千川保本 ROI 计算与标准计划名生成
chuanliu qianchuan roi --commission 25 --return-rate 15 --multiplier 1.0 --price 129 --product-id 3701001001001 --json

# 批量导入 Excel / CSV 商品表
chuanliu product import .\products.xlsx --json

# 文案合规词扫描 & 高危达人校验
chuanliu blacklist word-scan "全网最低价，根治一切问题" --json
chuanliu blacklist influencer-check "高危达人老王(小号)" "正常达人小李" --json

# 纯 Rust PP-OCRv4 商品图去文字（单图或整个文件夹）
chuanliu media textclean .\imgs --output-dir .\imgs_clean --json

# 经典图转视频（支持 9 套拼贴版式 t1~t9、开场视频、贴纸、BGM）
chuanliu media p2v .\imgs -o .\out.mp4 --collage --collage-template 8 --bgm .\bgm.mp3 --json

# 满屏多宫格拼图视频（8 种布局：two_rows / two_cols / three_rows / big_top_two / big_top_three / top_two_bottom_one / left_full_right_two / two_by_two）
chuanliu media mosaic .\imgs -o .\mosaic.mp4 --layout two_by_two --title "夏日清凉推荐" --selling-point "限时立减" --json

# 千川视频素材合规探测（分辨率/比例/时长/体积/码率）
chuanliu media probe .\out.mp4 --json

# 抖音创作者平台扫码登录 & 上传（默认干跑，加 --live --auto-publish 真实发布并校验 aweme_id）
chuanliu publish login --port 9222 --json
chuanliu publish upload .\out.mp4 --account "主力账户A" --title "好物测评" --tags 好物推荐 性价比 --product-id 3701001001001 --json

# 查看账号今日配额与轮询发布计划
chuanliu publish quotas --json
chuanliu publish plan .\output --json

# 无参数运行：进入交互式 REPL
chuanliu
```

---

## 四、项目结构与技术文档

```
chuanliu/
├── 启动川流不息.bat           # Windows 一键双击启动脚本（启动本地 8765 并打开工作台）
├── Cargo.toml                 # Rust 项目配置（编译产物：chuanliu）
├── src/
│   ├── main.rs / lib.rs       # 入口与模块导出
│   ├── cli.rs / repl.rs       # CLI-Anything 命令行树与交互式 REPL
│   ├── config.rs / output.rs  # 配置管理与 JSON 信封协议
│   ├── db.rs / models.rs      # 嵌入式 SQLite (WAL) 数据模型与全量 CRUD
│   ├── blacklist.rs           # 违规词/违规商品/高危达人风控引擎
│   ├── server.rs              # Axum HTTP API 服务器与本地工坊接口
│   ├── media/                 # textclean (PP-OCRv4 ONNX) / p2v (9版式) / mosaic (8布局) / audio / probe
│   ├── qianchuan/             # roi / 7大 rules / openapi / Excel&CSV importer
│   └── cdp/                   # 纯 Rust WebSocket CDP 客户端 / douyin 全闭环上传 / 后台发布守护
├── web/index.html             # 内嵌现代化响应式 9 标签工作台（深浅双主题）
├── extension/                 # 完整 15 脚本 MV3 Chrome 选品扩展（直连本地 Rust 后端）
├── tests/integration_test.rs  # 9 项端到端自动化集成测试（含真实 FFmpeg / ONNX / Axum）
├── SKILL.md                   # AI Agent 技能手册
├── registry.json              # CLI-Anything 注册清单
└── TEST.md                    # 自动化测试验证报告
```

## 五、运行自动化测试

```powershell
cargo test -- --nocapture
```

详细测试报告请查看 [TEST.md](./TEST.md)。
