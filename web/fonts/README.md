# 网页字体

页面的等宽数字使用 IBM Plex Mono，随站点同源分发（CSP 的 `font-src 'self'` 已放行）。

| 文件 | 字重 | 大小（字节） |
|---|---|---|
| `ibm-plex-mono-latin-400-normal.woff2` | 400 | 14648 |
| `ibm-plex-mono-latin-500-normal.woff2` | 500 | 14904 |
| `ibm-plex-mono-latin-600-normal.woff2` | 600 | 15588 |

- 来源：npm 包 `@fontsource/ibm-plex-mono` 5.3.2 的 `files/` 目录，原样取用，未修改。
- 只含拉丁子集（数字、英文、常用标点）；中文字符由 `unicode-range` 排除，走系统字体回退栈。
- 许可：SIL Open Font License 1.1，全文见同目录 `LICENSE-ibm-plex-mono.txt`，分发时必须一起带上。
- 引用位置：`css/style.css` 的 `@font-face`，`index.html` 里的 `<link rel="preload">`。
