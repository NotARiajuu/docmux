# docmux 示例文档

这是第一段，包含 **粗体**、*斜体*、`行内代码` 和一个 [链接](https://example.com)。

## 列表

- 无序项一
- 无序项二
  - 嵌套项

1. 有序项一
2. 有序项二

## 表格

| 名称 | 状态 | 说明 |
| --- | --- | --- |
| parser | native | 解析为 IR |
| renderer | native | 从 IR 输出 |

## 代码

```js
const ir = await parse(input);
render(ir, "html");
```

> 引用块：Hub-and-Spoke 架构。

---

## 脚注

正文引用[^1]。

[^1]: 这是脚注内容。
