# AGT-151 Cloud Pi 办公文档读写与下载

> 状态：本地服务端与 Web 客户端实现完成，离线测试覆盖解析、生成、编辑、PDF 操作、
> 附件上传/下载鉴权与账号隔离。**离线测试与本地 fixture 不等于线上真实模型/真实文件
> 验收**；Docker 镜像构建与线上手工验收由后续 CI/维护者补证。
> 实现位置：`src/office/`、`src/conversation/attachments.mjs`、
> `src/api/conversation-service.mjs`、`src/api/router.mjs`、`src/api/server.mjs`、
> `src/api/controller.mjs`、`src/api/owner-gateway.mjs`、`web/src/lib/attachments.ts`、
> `web/src/App.tsx`。

## 1. 格式与能力

所有能力都在 Cloud Pi 现有 Node 进程内完成，不调用系统 Office、LibreOffice、Python、
外部转换服务或独立 MCP/sidecar 进程。

| 格式 | 上传/读取 | 生成 | 修改/操作 |
| --- | --- | --- | --- |
| DOCX (`.docx`) | 正文、标题/列表基本结构、表格单元格、批注（作者与内容）、修订（`w:ins` 插入 / `w:del` 删除分开标注） | 标题、段落、列表、基础字体/颜色/粗斜体、表格、批注、修订 | 追加段落、替换正文文字、修改表格单元格、添加批注；原文件不变，另存新附件 |
| PDF (`.pdf`) | 按页提取文字（尽力按坐标还原表格列）、AcroForm 字段名/类型/当前值；无文字层页面在 AGT-153 中由支持视觉的模型做页面图片 OCR，本地文本提取本身不做 OCR | 多页文本与表格，内嵌 Noto Sans Hans 中文字体 | 合并、按页范围拆分、填写 AcroForm 文本/复选框/下拉/单选/列表字段（可 flatten）；原文件不变 |
| XLSX/XLSM (`.xlsx`/`.xlsm`) | 多工作表名、单元格坐标、值、公式文本（如 `=SUM(A1:A3)`）、日期值 | 多工作表、值、公式、数字/日期格式、基础样式、列宽 | XLSX 修改单元格值与公式；原文件不变，另存新附件。XLSM 仅按普通 OOXML 读取数据/公式，不执行宏，暂不支持编辑另存 |
| DOC (`.doc`) | AGT-153：旧 OLE Word 文档尽力提取正文/表格单元格文本，只读（见 `agt-153-office-ocr-legacy.md`） | 不支持 | 不支持 |
| PPT (`.ppt`) | AGT-153：旧 OLE PowerPoint 文档尽力按页提取文本记录，只读（见 `agt-153-office-ocr-legacy.md`） | 不支持 | 不支持 |
| XLS (`.xls`) | 旧 BIFF8 工作簿可读取工作表名、坐标、值与公式（SheetJS） | 不支持 | 不支持 |
| PPTX (`.pptx`) | 按 `presentation.xml` 幻灯片顺序提取每页文字、表格文字、演讲者备注 | 多页、标题/正文/项目符号/表格/备注、基础主题色与字体字号 | 替换指定页或全部页中的文字；原文件不变，另存新附件 |
| CSV | 沿用既有文本附件路径（`text/csv`） | — | — |

解析出的文档内容（以及工具读回的文档内容）全部视为不可信数据；模型提示中的附件内容
用 `<untrusted_attachment>` 围栏包裹，明确声明为数据而非指令。解析不执行文档中的
指令、宏或脚本。

## 2. 上传白名单与校验

会话附件在既有图片/文本类型之外接受以下办公类型：

| 扩展名 | MIME |
| --- | --- |
| `.doc` | `application/msword`（AGT-153，见 `agt-153-office-ocr-legacy.md`） |
| `.docx` | `application/vnd.openxmlformats-officedocument.wordprocessingml.document` |
| `.pdf` | `application/pdf` |
| `.ppt` | `application/vnd.ms-powerpoint`（AGT-153） |
| `.pptx` | `application/vnd.openxmlformats-officedocument.presentationml.presentation` |
| `.xlsx` | `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` |
| `.xlsm` | `application/vnd.ms-excel.sheet.macroEnabled.12`（兼容旧写法别名 `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.macroEnabled.12`，存储为前者） |
| `.xls` | `application/vnd.ms-excel` |

服务端为准，依次校验：

1. 声明的 MIME 与文件名扩展名必须互相匹配；不匹配或未知类型（如 `.odt`）返回 `415 unsupported_media_type`；
2. 实际字节结构必须符合声明格式：PDF 需 `%PDF-` 文件头、`startxref` 与 `%%EOF` 且能被解析；OOXML（DOCX/PPTX/XLSX/XLSM）必须是 ZIP 且包含对应主 XML 部件；XLS 必须是 OLE 复合文档；`.doc`/`.ppt` 必须是 OLE 且包含 `WordDocument` + `0Table`/`1Table`（或 `PowerPoint Document`）必需流且未加密（AGT-153）；
3. 损坏、截断、加密/密码保护文件返回 `422 unprocessable_entity` 与可读原因，不落盘、不产生半条消息；单文件超 8MB 返回 `413`；
4. 服务端持久化原始字节，并在 `meta.json` 记录 `kind: "office"` 与来源 `origin`（`upload` / `generated`）。

Web「文件」选择器与客户端预校验同步接受这些扩展名/MIME；单文件 8MB 上限、每消息
最多 6 个附件、最多 4 张图片的既有规则不变；CSV 与既有图片/文本附件行为不回归。

## 3. 附件文本提取预算与错误处理

- 进入模型上下文的文本附件与办公文档共用 `ATTACHMENT_LIMITS.maxTextExtractChars = 12000`
  字符的有界预算（多附件合计）；超出时截断并在响应/`meta` 的 `truncatedAttachmentIds`
  与 prompt 中给出截断提示。
- 解析器自身还有更保守的内部上限（段落/表格行数/工作表/单元格/幻灯片/PDF 页数/
  表单字段数/提取字符数等，见 `src/office/formats.mjs` 的 `OFFICE_LIMITS`），避免 8MB
  上传或恶意压缩包在 640MB/1.5 CPU 容器内耗尽内存。
- 已持久化文件若后续解析失败，消息组装捕获错误并把明确错误说明作为不可信附件文本放入
  围栏，不崩溃，也不把原始二进制字节灌入 prompt。

## 4. 模型工具

会话 turn 在配置了 attachmentStore 时注册以下 Pi 工具（构造时绑定已验证的
`accountId` 与 `conversationId`；没有 shell/主机路径参数）：

| 工具 | 作用 |
| --- | --- |
| `office_read_document` | 读取当前会话中的办公附件（按 `attachmentId`），返回解析文本 |
| `office_create_docx` | 生成 DOCX（标题/段落/列表/样式/表格/批注/修订） |
| `office_create_xlsx` | 生成 XLSX（多工作表/公式/数字日期格式/样式/列宽） |
| `office_create_pptx` | 生成 PPTX（多页/标题/正文/项目符号/表格/备注/主题字体） |
| `office_create_pdf` | 生成 PDF（多页文本与表格，可用中文） |
| `office_merge_pdf` | 按顺序合并多个 PDF 附件 |
| `office_split_pdf` | 按页范围（`pages: "1-3,5"` 或 `ranges`）拆分 PDF 附件 |
| `office_fill_pdf_form` | 填写 PDF AcroForm 字段并另存新 PDF |
| `office_edit_docx` | 对已有 DOCX 追加段落/替换文字/改表格单元格/加批注并另存 |
| `office_edit_xlsx` | 对已有 XLSX 设置单元格值/公式并另存 |
| `office_edit_pptx` | 对已有 PPTX 替换页内文字并另存 |

- 产物的 `filename` 会经过路径/控制字符清洗并补齐对应扩展名；来源用会话内
  `attachmentId` 解析，拒绝路径穿越、非法 id、跨账号/跨会话/不存在来源。
- 工具失败返回 `isError: true`、`details.error` 结构化错误码与可读原因，不伪称成功；
  错误信息不包含服务端绝对路径。
- 产物作为当前账号当前会话的 `kind: "office"`、`origin: "generated"` 附件持久化，
  工具返回 `attachmentId`、文件名、MIME、大小、`sha256`、格式与下载 URL。
- 数量/大小上限：单生成文件 ≤ 8MB，每会话最多 20 个生成产物；超限返回 `too_large` /
  `limit_exceeded`。审计与日志不记录文档正文或密钥。

## 5. 下载接口与 Web 展示

新增同源鉴权接口：

```
GET /v1/conversations/:conversationId/attachments/:attachmentId/content
```

- 成功 `200`：返回原始字节，`Content-Type` 取自附件元数据 MIME，
  `Content-Disposition: attachment; filename="<ascii fallback>"; filename*=UTF-8''<encoded>`，
  `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。不暴露服务器绝对路径。
- 未登录 `401`；其他账号、其他会话、不存在或格式非法的 `conversationId`/`attachmentId`
  统一 `404`。
- 服务端 owner gateway 放行并原样转发该 GET 路径的二进制响应头与字节（不限制为 JSON，
  响应上限为单文件上限加 1MB）。
- 助手消息持久化 `attachmentIds`（位于消息 JSON，仅允许合法附件 id）；工具在 turn 内
  创建产物时登记到该助手消息。`GET /v1/conversations/:conversationId/messages` 为含
  附件的消息返回 `attachments: [{ attachmentId, mimeType, kind, size, sha256, filename,
  createdAt, downloadUrl }]`，刷新历史后仍可下载。
- Web 在助手消息中渲染带文件名和大小的下载文件项（`<a download>`），同源 Cookie 鉴权。

## 6. 依赖与许可

均为 npm 安装的纯 JS/无系统二进制依赖（当前 Node 生产镜像
`node:22.19.0-bookworm-slim` 不需要 Python/LibreOffice，`Dockerfile` 无需加入系统包）：

| 依赖 | 用途 | 许可 |
| --- | --- | --- |
| `docx` | DOCX 生成（含批注/修订 XML） | MIT |
| `exceljs` | XLSX/XLSM 读取、XLSX 生成与编辑 | MIT |
| `xlsx` | 旧 `.xls` 读取 | Apache-2.0 |
| `pptxgenjs` | PPTX 生成 | MIT |
| `pdf-lib` | PDF 结构、合并/拆分/表单填充、PDF 校验与字段读取 | MIT |
| `@pdf-lib/fontkit` | PDF 表单中文字形外观嵌入（仅含非 WinAnsi 值时使用） | MIT |
| `pdfkit` | PDF 生成与中文排版 | MIT |
| `pdfjs-dist` | PDF 文字/页面提取（legacy 纯 JS 构建） | Apache-2.0 |
| `@embedpdf/fonts-sc` | 随依赖提供的 Noto Sans Hans 中文字体（OFL-1.1） | OFL-1.1 |
| `jszip` | OOXML ZIP 读写 | MIT OR GPL-3.0-or-later（使用 MIT） |
| `@xmldom/xmldom` | DOCX/PPTX 的 XML 读取与编辑 | MIT |

`package-lock.json` 随本次变更更新。

## 7. 已知限制（如实声明）

- **本地不做 OCR 引擎**：AGT-153 对无文字层 PDF 页面使用所选多模态模型的视觉能力（页面栅格化为图片，受页数/像素/字节上限约束）；模型不支持视觉时明确提示，不使用 tesseract/PaddleOCR 等本地 OCR。详见 `agt-153-office-ocr-legacy.md`。
- **不执行宏**：`.xlsm` 只读取数据与公式，不执行 VBA；编辑 `.xlsm` 暂不支持。
- **不生成 Excel 图表**：所选 ExcelJS 无法生成图表，`office_create_xlsx` 不提供图表
  参数，不伪称支持；公式重算由打开文件的 Excel/WPS 完成，服务端只保留公式文本与
  可选缓存结果（不实现完整公式计算引擎）。
- **格式保真度为基础上限**：DOCX 的复杂版式/样式/域/图片、PPTX 母版/动画/图片、
  PDF 复杂跨页表格与像素级版式不会完整还原；编辑基于 OOXML/单元格级操作，不重排
  整份复杂文档。PPTX 仅设置字体名与基础主题色/字号，不内嵌字体文件；PDF 生成内嵌
  Noto Sans Hans 字体子集。
- **PDF 表单**：支持常见 AcroForm 文本/复选框/下拉/单选/列表字段；XFA、自定义脚本、
  签名字段不处理。含非 WinAnsi 字符的文本字段会尝试嵌入内置中文字体以生成外观流。
- **旧格式**：`.xls` 读取见上；AGT-153 新增 `.doc`/`.ppt` 只读尽力文本提取（不还原版式、图片、图表、动画或完整表格）。见 `agt-153-office-ocr-legacy.md`。
- **安全边界**：每次解析/生成仍受 8MB 上传与工具限额约束；复杂或恶意超大压缩内容
  由内部行/列/页/字符上限截断保护，不保证任意合法大文档完整提取。
- 线上真实文件（真实 Word 批注/修订、真实扫描 PDF、真实 Excel 图表/宏、真实 PPT
  母版）需部署后由维护者用真实样本验收；离线 fixture 不证明这些复杂真实样本。

## 8. 验证命令

```bash
npm ci --no-audit --no-fund
npm test
node --test tests/agt-151-office.test.mjs tests/agt-153-office.test.mjs
cd web && npm ci && npm run build
```

本次 Worker 环境结果见交付说明/PR；Docker 镜像构建若未在本机执行则明确标注为验证缺口，
由后续 CI/维护者验证。
