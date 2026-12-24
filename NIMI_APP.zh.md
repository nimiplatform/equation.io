# Equation.io · 交互式函数绘图计算器

面向 Nimi 桌面端与 Hosted Web 适配的 Equation.io 高速 WebGL 图形计算器。你可以在浏览器中实时绘制 2D 曲线、隐式方程、不等式、复变函数域着色、向量场、微分方程模拟、概率分布、CSV 数据散点与 3D 曲面，并结合流式 Nimi AI 数学导师与 Nimi PC 工作表存档进行探索与学习。

## 快速上手

1. 打开应用即可直接进入实时 WebGL 交互式画布——无需登录即可输入公式、拖动参数滑块、浏览内置示例库、拖入 CSV 数据文件、导出 PNG 截图或录制动画。
2. 在左侧悬浮方程面板中逐行编辑方程、参数滑块、注释或视图规则，在画布中直接拖拽控制点，或按 **Ctrl+K**（macOS 为 **Cmd+K**）打开示例图库。
3. 点击方程面板底部的 **ai** 打开可折叠数学导师抽屉：用自然语言描述数学/物理模型，审阅校验通过的方程并在显式确认后应用到画布（**Insert into Graph** / **Replace Graph**），或流式解析当前屏幕上正在绘制的方程组。
4. 点击方程面板底部的 **save** 将当前绘图笔记保存到你的 Nimi PC，并在不同会话间随时重新打开或管理。

## 模型配置

所有模型路由与凭据均由你 Nimi PC 上的 Nimi Center 统一管理，本应用不会索取或保存任何第三方 API Key：

- **AI 数学与绘图导师（`tutor`，AI 功能必选）：** 驱动自然语言转可绘制方程、当前图像分步数学解析、公式错误排查与交互式参数滑块建议。

## 数据处理与存储

- **连接 Nimi 前的本地使用：** 方程编辑、URL 哈希状态、明暗主题偏好与拖入的 CSV 文件（`IndexedDB`）仅保留在当前浏览器本地，绝不会自动上传到 Nimi PC。
- **Nimi PC 工作表存档（连接后）：** 点击保存工作表会将命名方程笔记本写入 Nimi PC Runtime 托管 JSON 存储（`worksheets/index.json` 及各工作表文档），并在写入确认后提示成功。
- **仅在显式操作时保存：** 本地编辑绝不会静默合并到已连接账号的 Nimi PC 工作表中，连接后也不会弹出强制或自动导入提示；随时在 **Worksheets** 中按需点击 **Save to Nimi PC** 保存当前图像。
- **瞬时断线与退出/切换账号：** 瞬时断线仅中止在途 AI 文本流，不会清空当前画布方程或本地状态；退出登录、撤权或切换账号会立即中止在途 AI 文本流，清空上一会话的导师输出与 Nimi PC 工作表内存缓存，同时保留画布内容。

## 已知限制

- **需要 WebGL2：** GPU 实时绘图依赖支持 WebGL2 的浏览器或桌面端运行环境。
- **CSV 数据文件保留在本地设备：** 工作表会保存方程文本行（含 `open("file.csv", hash)` 引用），而 CSV 原始字节仍保存在本地浏览器 IndexedDB 中；跨设备打开引用本地 CSV 的工作表时需重新拖入该文件。
- **桌面端与网页端分区独立：** Desktop（`managed-web`）与 Hosted Web（`web`）在 Nimi Runtime 中拥有独立存储分区；跨端迁移可直接复制粘贴多行方程文本。
- **断线状态透明：** 与 Nimi PC 断开连接时，AI 导师与工作表同步会明确提示未连接，绝不会误报已保存；本地绘图与编辑始终可用。

## 帮助与源码

- Nimi 适配仓库：https://github.com/nimiplatform/equation.io
- 问题反馈与支持：[Nimi Issues](https://github.com/nimiplatform/nimi/issues)
- 上游项目（MIT）：https://github.com/aantthony/equation.io
