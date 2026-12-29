# 发布前手动 E2E

每次发布前，在同一个候选提交上验收 DSH Web、iOS 模拟器和安卓模拟器。先核对插件包及 App 版本、build 和来源提交，再走基础流程及本版改动对应的回归。若修复改变了被验收的代码，用新的候选构建重走受影响的用例。发版前记录失败和阻塞项，由发布负责人处理。

## DSH Web

1. 用 `npm run package:desktop` 生成候选包。用 Desktop 自带的 `dsh` CLI 和独立的 `DSH_HOME`、`HOME` 跑 `dsh web`。可复用 `tests/e2e/harness.mjs` 的 `startDudu({ launchBrowser: false })` 搭建隔离服务，用 `DUDU_E2E_TGZ` 指向候选包。用 `desktopPackageIdentity` 核对运行环境安装的包和候选包目录。
2. 使用机主允许的浏览器控制方式，在独立任务窗口打开隔离 Web，按页面的可访问名称点击操作。使用 ego-browser 需要机主明确许可，也可用 Cua Driver 驱动独立 Chrome。用 `authorizeBrowserOrigin` 换取隔离站点的 cookie，可通过一次性的回环入口交给浏览器。DSH 原始登录 URL 留在进程内存中。验收后关闭任务窗口并停止隔离服务。
3. 从嘟嘟看板进入搜索，输入已知关键词，切到会话和筛选项目，打开有会话的结果，再取消搜索回到看板。确认结果、右侧会话及导航都对。搜索改动涉及截断时，放入 101 条命中，让只有最旧一条属于另一个项目。确认无筛选只返回首批 100 条，项目选项仍出现，筛选后只剩第 101 条。
4. 打开测试会话，发送一条可辨认的消息，确认回应和会话记录。让一轮保持运行，排队一条新消息，再让这一轮正常完成。核对排队项消失，后一条在同一会话被接收一次。
5. 单独检查停止。若修复涉及 Antigravity 恢复阶段，用已登录的测试环境，或用 ACP 测试进程挂起一次 `session/resume`。排队后点停止，核对界面显示「已停止」、挂起的进程退出、被取消的输入未到达 `session/prompt`。DSH `0.2.2-rc.5` 在此时保留已排队输入。再发送一条新消息启动下一轮，核对保留的输入在同一原生会话被接收一次。
6. 新建事项填写标题、描述并添加附件和选择属性，点取消。确认「放弃创建」提示中的「继续」保留内容，「放弃」关闭表单，再次从相同入口打开时内容、附件和本次选择均已清空。空白表单点取消直接关闭。分别检查中文和英文，包括搜索、状态图标、颜色名称和置顶菜单。

7. 会话布局打开显示选项，核对“属性”区域为 A 方案的项目、优先级两个开关。清空测试环境的显示配置后两项均关闭，分别开启两项及同时开启，核对优先级在标题前、项目在第二行 Agent logo 左侧，仍为两行。核对父事项标题、长项目名、没有项目、没有优先级、子事项进度和窄列表。刷新后选择保留，重置后均隐藏。切换到列表、看板，核对完整属性胶囊、各自已有的选中状态和操作正常，列表更新时间仍走原有开关逻辑。回到会话核对两项选择独立。分别验收中英文。

8. 打开筛选，核对第一层直接列出筛选类别。通过 F 打开后，用方向键切换类别、进入选项和返回，确认分类选择、勾选和重置正常。

## 各供应商（每版都跑）

用候选包里的插件，逐个跑本机能用的供应商。只跑一条很快结束的命令不算通过：0.7.0 验收时就是这样，漏掉了 Antigravity 开着服务器卡住、Claude 最后补发的消息不显示。

```sh
npm run package:desktop
node scripts/check-harness-background.mjs claude --root host/dudu-plugin/dist
```

供应商依次为 `claude`、`codex`、`pi`、`antigravity`、`grok`、`kimi`、`opencode`、`qwen`、`codebuddy`。前四个用本机的登录和真实模型，其余用独立的 HOME 和脚本化模型，没有安装的先临时安装，再用 `--bin` 指向它的可执行文件。几个同时跑时，用 `--port` 给每个分配不同的端口。脚本检查：

1. 最后一条命令运行期间发的消息有回答，回答显示出来。
2. 两个不会结束的服务器放到后台后，回答照常显示，期间发的消息有回答。
3. 会上报后台命令的（Claude、Codex、Antigravity、Grok），能单独停掉其中一个，另一个不受影响。
4. 只剩服务器在跑时发消息有回答。连续排队两条（DSH 默认的回车），按顺序各有各的回答，服务器不受影响。
5. 点停止后这一轮结束，之后再发消息有回答。

最后一行是 `ALL PASSED` 才算通过。记录每个 CLI 的版本和结果。没有登录或没有安装、因此没跑的（目前是 Devin、Factory、Qoder）逐个写明，不算通过。脚本不经过 DSH 的界面和手机，后台任务的列表和停止按钮仍要在 DSH Web 里各看一次。Claude、Codex、Pi 的测试会话留在它们自己的存储里，脚本结束时会打印目录，验收后清理。

## iOS 模拟器

1. 构建当前提交的 Debug 模拟器 App，通过 `xcrun simctl install` 安装到测试模拟器。用 `simctl launch` 启动 App，用 Maestro 流程或临时的 XCUITest 按可访问标识驱动。用程序采集截图或日志作为证据。基础流程每版都跑，本版相关分支在同一个构建上追加。
2. 从 `board.search` 进入 `search.query`，输入测试词，选择 `search.range.sessions`，用 `search.filter.project` 筛到目标项目。打开命中行，用 `page.back` 返回，确认关键词及筛选结果保留。点 `search.cancel` 回到看板。
3. 用可控故障触发断线。短暂失败期间看板可继续阅读，持续失败会显示 `board.connection.pending`。恢复同一电脑后确认提示消失、看板或会话继续加载。在离线 DEBUG fixture 上，`-dudu-review-drop-session` 可在打开 `review-second` 后触发并保持断线。恢复用例优先用已经配对的测试环境。配对码由机主在 DSH 生成。
4. 打开包含已知图片的会话，在不发送新消息的情况下观察图片完成加载，并确认能打开预览。若变更涉及电脑连接，额外用已经配对的测试环境核对可达性。缺少配对环境时记录模拟了什么和需要现场补验的步骤。
5. 新建事项输入标题和超过八行的描述，选好项目、供应商、模型、推理等级和父事项。从状态、项目和模型选择页返回后，核对截图中的标题、描述和底部属性确实绘制完整，分别检查键盘弹出与收起的情况。模型使用主人选定的 A，两级页面先选模型再选对应等级。下滑收起弹窗，从同一入口重新打开，逐字核对标题、完整描述和各项选择保留。点 ×，确认键盘收起，屏幕中央出现「放弃创建」和「内容将被清空」，点「继续」保留草稿。再次点 × 后选择「放弃」，重新打开确认内容、附件及本次选择清空，默认状态为处理中。创建成功后再次打开，确认开始新的空白草稿。中文和英文分别验收确认框、回答问题、展开收起、标记未读和详情入口。安卓执行同样的新建事项与放弃流程。控件的可见断言通过后仍要核对截图。

6. 点看板右上角“…”菜单，核对 B 方案的「事项、额度、属性」三项，点带 Settings2 图标的「属性」打开面板。分别开关项目和优先级，并检查重置与右上角勾。核对五种优先级标记，紧急为橙色感叹号，高、中、低用 Linear 三级竖条，无优先级采用 C，三根竖条统一为浅灰色 `#DCDEE2`。项目胶囊位于第二行 Agent logo 左侧，housesigma 完整显示，更长名称的字符数和文字宽度均受限。带 1/2、0/1 子事项进度的行能独立打开子事项，普通行和父事项标题正常显示。重启 App 后选择保留，切换电脑核对配置独立，恢复原电脑核对选择。分别检查中英文。安卓执行同样流程，并核对右下角设置标签页的 S1 两种状态。Desktop 通过显示选项配置项目和优先级，核对相同图标、布局及与手机独立的选择，属性入口沿用原有 Settings2 图标。

7. 打开看板筛选，核对第一层直接列出筛选类别，弹窗随内容缩短。进入项目或标签等具体选项后搜索并勾选，再返回分类，核对键盘收起、已选项保留和重置正常。安卓执行同样流程。

以下命令运行三个可复用的离线流程。`$simulator` 是测试模拟器的 UDID。流程通过 DEBUG fixture 打开两条不同项目的测试会话。

```sh
(
set -e
: "${simulator:?请设置测试模拟器的 UDID}"
xcrun simctl bootstatus "$simulator" -b
xcodegen generate --spec native/ios/project.yml --project native/ios
xcodebuild -project native/ios/Dudu.xcodeproj -scheme Dudu \
  -configuration Debug -sdk iphonesimulator -destination "id=$simulator" \
  -derivedDataPath .local/native-ios CODE_SIGNING_ALLOWED=NO build
xcrun simctl install "$simulator" .local/native-ios/Build/Products/Debug-iphonesimulator/Dudu.app

app=com.harnessmobile.app
data_dir="$(xcrun simctl get_app_container "$simulator" "$app" data)"
fixture="$data_dir/tmp/dudu-release-review.json"
evidence=".local/manual-e2e/ios-$(git rev-parse --short HEAD)"
mkdir -p "$data_dir/tmp" "$evidence"
cp docs/manual-e2e/ios-fixture.json "$fixture"

run_simulator_flow() {
  flow="$1"
  shift
  xcrun simctl terminate "$simulator" "$app" 2>/dev/null || true
  xcrun simctl launch "$simulator" "$app" -dudu-ui-review \
    -dudu-review-board "$fixture" -dudu-review-search "$fixture" \
    -AppleLanguages '(zh-Hans)' -AppleLocale zh_CN "$@" &&
    maestro --device "$simulator" test --debug-output "$evidence" \
      --test-output-dir "$evidence" "docs/manual-e2e/ios-$flow.yaml"
}

run_simulator_flow search
run_simulator_flow reconnect -dudu-review-drop-session
run_simulator_flow image -dudu-review-chat-image
)
```

## 安卓模拟器

1. 在候选提交上手动运行 GitHub Actions 的 `release` 工作流。安卓任务在独立模拟器上安装并测试签名 APK，使用隔离的服务和测试配置。核对工作流提交、APK 版本及 build，记录检查结果和运行链接。
2. 基础检查从底栏「设置」进入「记忆」，确认 `settings.data` 返回的测试记忆正文和日期都实际显示。Compose 用例 `nativeMemorySettingsShowsComputerData` 按应用的真实入口操作，走应用的原生配置页和文案格式化。测试失败或未执行时，发布任务退出，GitHub Release 和 npm 都等待安卓任务通过。
3. 本版涉及设置时，在同一候选包上验证受影响的配置页和保存操作。需要真实 DSH 时，使用已经配对的测试环境。配对码由机主在 DSH 生成。

需要在本机定位时，可在专用测试模拟器上运行下面的单个用例。测试会重置模拟器内的嘟嘟数据。

```sh
DUDU_ANDROID_TEST_CASES=nativeMemorySettingsShowsComputerData npm run android:e2e
```

## Relay 真机验收（本版涉及 Relay 时）

1. 在测试电脑的 Desktop 插件中开启 Relay，核对标题旁的 16 位 ID、复制后的勾号，以及关闭后 ID 和按钮一起隐藏。再次开启，确认 ID 与之前一致。由机主在 DSH 手动生成配对码。
2. 用 iPhone 和 Android 候选版分别走蜂窝网络首次扫码，确认连接详情显示「已连接 · Relay」。收发文字，断网再恢复后继续同一会话。用一张手机尚未加载的照片核对文字模式的占位和禁用的照片入口。
3. 用加入白名单的测试电脑重新连接，两端分别收图、打开大图、发图，再验证视频与普通文件双向收发。用该电脑的完整 ID 核对采样期间的流量增量。恢复局域网并重新连接后，核对直连的媒体功能。

## 验收记录

在发布分支的 `docs/manual-e2e/<version>.md` 记录候选提交、日期、插件与 DSH 版本、iOS 和安卓的版本及 build。逐项记下操作、预期、实测、证据和结果（通过、失败或待补验）。注明用了哪些测试替身，以及定向自动检查、全量套件和 CI 的实际状态。截图和日志可放在 `.local/manual-e2e/<version>-<commit>/`，提交到仓库的记录只包含脱敏后的内容。

[0.3.0 验收记录](manual-e2e/0.3.0.md)

[0.3.1 验收记录](manual-e2e/0.3.1.md)

[0.4.0 验收记录](manual-e2e/0.4.0.md)

[0.5.3 验收记录](manual-e2e/0.5.3.md)

[0.5.4 验收记录](manual-e2e/0.5.4.md)

[0.6.0 验收记录](manual-e2e/0.6.0.md)

[0.7.0 验收记录](manual-e2e/0.7.0.md)

[0.7.1 验收记录](manual-e2e/0.7.1.md)

[0.7.2 验收记录](manual-e2e/0.7.2.md)
