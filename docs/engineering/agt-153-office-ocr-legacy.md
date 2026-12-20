# AGT-153 办公文档增强：扫描 PDF 视觉 OCR 与 `.doc` / `.ppt` 旧格式读取

> 状态：服务端与 Web 客户端的离线实现与测试完成。扫描 PDF 的识别质量、真实旧版
> Word/PowerPoint 复杂样本、以及 `node:22.19.0-bookworm-slim` / 华为服务器上的
> 原生依赖加载仍需部署后由维护者抽检验证；离线 fixture 不等于真实模型识别或线上验收。
> 实现位置：`src/office/`（`pdf.mjs`、`legacy.mjs`、`formats.mjs`、`extract.mjs`、
> `tools.mjs`、`index.mjs`）、`src/conversation/attachments.mjs`、
> `src/api/conversation-service.mjs`、`web/src/lib/attachments.ts`。

## 1. 新增支持格式

| 格式 | 上传/校验 | 读取 | 边界 |
| --- | --- | --- | --- |
| `.doc` (`application/msword`) | OLE 复合文档；需 `WordDocument` 与对应 `0Table`/`1Table` 流；拒绝 FIB 加密标志、`EncryptedPackage`/`EncryptedSummary` 等加密容器 | 用 MIT 许可的 `word-extractor` 提取正文段落与表格单元格文本（单元格以制表符分隔，保留段落/换行），沿用共享字符预算与 `<untrusted_attachment>` 围栏 | 只读，不生成/编辑 `.doc`；复杂表格、修订、域、文本框等尽力提取，不能保证完整还原 |
| `.ppt` (`application/vnd.ms-powerpoint`) | OLE 复合文档；需 `PowerPoint Document` 流；拒绝加密流与截断/损坏的记录头 | 用 `cfb` 读取 `PowerPoint Document` 记录流，解析 `TextCharsAtom`(4000) / `TextBytesAtom`(4001)；优先按 `SlideListWithText`（instance 1）+ `SlidePersistAtom` 输出 `## Slide N / 第 N 页`，缺失时按 `Slide` (1006) 容器顺序回退提取 | 只读、尽力提取纯文本；不还原版式、图片、动画、图表、备注与完整表格结构；复杂文件可能仅提取部分文本 |
| PDF (`.pdf`) | 既有结构校验 | 有文字层页面保持原文本提取；无文字层/文字极少页面在支持视觉的模型下渲染为页面图片交给模型做视觉 OCR | 见下方视觉 OCR 行为与上限 |

附件白名单与 MIME 映射在服务端（`src/office/formats.mjs`、`src/api/conversation-service.mjs`）
与 Web 客户端（`web/src/lib/attachments.ts`）同步接受 `.doc`/`.ppt`。伪装类型、MIME 与扩展名
不匹配返回 `415 unsupported_media_type`；损坏、加密或缺少必需流的文件返回
`422 unprocessable_entity` 与可读原因，不落盘、不产生半条消息。既有
`.docx/.pdf/.pptx/.xlsx/.xlsm/.xls/.csv` 与图片/文本附件规则不变。

## 2. 扫描 PDF 视觉 OCR

### 检测与渲染

- 会话附件组装时调用 `analyzePdf()` 逐页提取文本层并记录每页非空白字符数；
  少于 `OFFICE_LIMITS.pdfTextLayerMinChars = 4` 个非空白字符的页面视为无可用文字层
  （空页或仅有极少字符的页面）。
- 只有这些无文字层页面会在所选模型 `supportsVision === true` 时调用
  `renderPdfOcrPages()` 渲染；正常有文字层的 PDF/页面不会额外渲染、不增加图片 token。
- 渲染使用已有 `pdfjs-dist` legacy 构建 + `@napi-rs/canvas`（linux-x64-gnu 预编译包），
  不调用系统 Office、LibreOffice、Python、Java 或外部 OCR/转换服务。页面优先编码为 PNG，
  超过单页字节上限时改用 JPEG（质量 85）。
- 渲染出的页面块标记为“OCR 派生页面图片”（非可枚举内部标记），以 Pi `ImageContent`
  (`{ type: "image", data, mimeType }`) 形式随当前用户消息发送；服务端在发送前仍经过
  `assertImageBlocks()` 与 `supportsVision` 闸门校验，不静默丢弃图片。

### 上限（`src/office/formats.mjs` 的 `OFFICE_LIMITS`，并在
`src/conversation/attachments.mjs` 的 `ATTACHMENT_LIMITS` 暴露）

| 常量 | 默认值 | 含义 |
| --- | --- | --- |
| `maxPdfOcrPagesPerPdf` / `maxOcrPagesPerPdf` | 6 页 | 单个 PDF 最多渲染页数 |
| `maxPdfOcrPagesPerMessage` / `maxOcrPagesPerMessage` | 6 页 | 单条消息合计最多 OCR 页面图片数 |
| `maxPdfOcrPageDimension` | 1600 px | 单页图片最大边长 |
| `maxPdfOcrPagePixels` | 2,500,000 px | 单页最大像素数 |
| `maxPdfOcrImageBytes` / `maxOcrImageBytes` | 2 MB | 单页图片最大字节数 |
| `maxPdfOcrImageTotalBytes` / `maxOcrImageTotalBytes` | 8 MB | 单条消息 OCR 图片总字节数上限 |
| `pdfOcrRenderTimeoutMs` | 15 s | 单页渲染超时 |

### 行为与提示

- 超出单 PDF 或单消息页数上限时按页序只渲染前 N 页，并在 prompt 的
  `## PDF visual OCR status` 段落中明确写出「仅前 N 页已作为图片识别，其余 M 页未 OCR」。
- `supportsVision !== true`（或未配置模型注册表导致无法确认视觉能力）时不渲染、不发送
  任何 OCR 页面图片，prompt 明确提示「当前模型不支持图片/视觉，无法进行扫描件识别
  （未执行 OCR），请切换支持视觉的模型」。
- 单页渲染失败（超时、内存、超过图片字节/像素上限、页面异常）或文档级渲染失败会被捕获：
  prompt 给出可读的渲染失败说明，已提取的文字层内容保留，对话不崩溃。损坏/加密 PDF 在
  文本提取阶段返回可读的 `无法解析办公文档` 说明，不灌入原始二进制，也不产生半条消息。
- 视觉 OCR 为模型识别而非本地逐字 OCR：准确率取决于模型视觉能力、扫描清晰度与版式，
  页面图片会明显增加 token 消耗；低质量扫描件、手写体、复杂版式/表格不保证识别准确率。
- `office_read_document` 只返回文本，不返回页面图片；扫描 PDF 的视觉 OCR 适用于当前轮
  对话中直接上传/引用的 PDF。工具说明与无文字层文本提示已同步告知该可用路径。

### 图片限制语义

- 用户上传图片仍受原有 `maxImagesPerMessage = 4`、`maxImageTotalBytes = 16 MB` 限制；
  `assertImageBlocks()` 对未标记的用户图片保持原安全边界与错误码（`too_many_images` /
  `image_too_large`）不变，Web 端“图片需要视觉模型”的预校验不变。
- OCR 派生页面图片单独计数与计量（最多 6 页、单页 2 MB、合计 8 MB），仍逐块校验数组结构、
  `type: "image"`、base64 数据非空与受支持 MIME（PNG/JPEG/WebP）；超限返回
  `too_many_ocr_images` / `ocr_image_too_large` / `ocr_images_too_large`，不放宽用户图片边界。
- 单消息附件总数仍为 6，单文件仍 ≤ 8 MB；OCR 渲染出的图片不额外占用附件上传配额。

## 3. 旧格式读取边界（如实声明）

- `.doc`：正文与表格单元格文本来自 `word-extractor` 的纯文本提取，保留段落换行与单元格
  制表符；复杂嵌套表格、修订痕迹、域代码、图片、文本框/页眉页脚不保证完整提取或还原。
  结果与既有办公附件共用 12,000 字符有界预算、截断提示与 `<untrusted_attachment>` 围栏。
- `.ppt`：仅解析 OLE `PowerPoint Document` 流中的文本记录，按可识别的幻灯片/记录顺序输出
  页号；不还原版式、图片、动画、图表、演讲者备注与完整表格结构，复杂或历史版本文件可能
  只提取部分文本。解析失败返回可读错误，不崩溃、不把原始二进制灌入模型上下文。
- 不处理 `.docm`/`.pptm` 等带宏格式，不执行文档中的宏、脚本或指令；不支持生成、编辑或
  另存 `.doc`/`.ppt` 二进制旧格式（仍可基于读出的内容用既有工具生成 `.docx`/`.pptx`）。

## 4. 新增依赖与许可

| 依赖 | 用途 | 许可 | 部署说明 |
| --- | --- | --- | --- |
| `@napi-rs/canvas` | PDF 页面栅格化渲染（配合已有 `pdfjs-dist`） | MIT | 通过 npm `optionalDependencies` 提供 `@napi-rs/canvas-linux-x64-gnu` 预编译二进制，无需系统编译或安装脚本；Docker `npm ci --omit=dev --ignore-scripts` 可安装 |
| `word-extractor` | 旧版 `.doc` OLE 正文/表格文本提取 | MIT | 纯 JS（依赖 `saxes`、`yauzl`） |
| `cfb` | 读取 `.doc`/`.ppt` 的 OLE 复合文档流（以及 `.ppt` 记录流校验） | Apache-2.0 | 纯 JS |

`package-lock.json` 已更新。`Dockerfile` 不需要加入 LibreOffice、Python、Java、antiword
或任何系统包。

## 5. 验证与已知缺口

```bash
npm ci --no-audit --no-fund
npm test
node --test tests/agt-151-office.test.mjs tests/agt-153-office.test.mjs
cd web && npm ci && npm run build
```

新增定向测试位于 `tests/agt-153-office.test.mjs`，覆盖：

- `.doc` 正文/表格锚点、`.ppt` 页序文本（含 `Slide` 容器回退）、旧格式伪装/损坏/加密拒绝；
- Web 客户端 `.doc`/`.ppt` 白名单与扩展名预校验；
- PDF 逐页文字层检测、渲染图片可解码及尺寸/像素/字节上限；
- 视觉模型下混合 PDF 只渲染无文字层页面、纯文本 PDF 不产生 OCR 图片；
- 非视觉模型收不到 OCR 图片且 prompt 有切换模型提示；
- 超过 6 页上限时的「仅前 N 页…其余 M 页未 OCR」提示；
- 加密 PDF 可读失败、渲染失败原因返回、OCR 图片块独立校验与 `assertImageBlocks` 边界；
- HTTP 上传 `.doc`/`.ppt` 成功与拒绝不落盘，以及围栏与共享截断预算。

**验证缺口（如实记录）**：本地 Worker 运行在 Node `v24.24.0`（linux-x64-gnu）环境，
`@napi-rs/canvas` 可加载并完成 PDF 渲染；`node:22.19.0-bookworm-slim` 容器与华为服务器
（Node 22 / linux-x64-gnu）上的实际加载、Docker 镜像构建、真实扫描 PDF 的模型视觉识别
质量、真实 `.doc`/`.ppt` 复杂样本需部署后由 CI/维护者抽检确认。
