# 医学复习助手

一个可以分享的在线医学复习网站，包含五大功能：

https://medicine-learning.onrender.com

- **教材梳理** —— 贴入教材，AI 提炼重点、给记忆方法；可选附上「英文名词归纳与分析」。
- **真题模拟** —— 贴入历年真题，AI 分析出题规律并生成预测模拟题（带答案解析）。
- **AI 问答** —— 贴入内容自动排版，**选中任意文字即可就地提问**，也可自由提问。
- **智能闪卡** —— 间隔重复算法安排复习，可从笔记一键生成。
- **术语表** —— 英文名词对照，可搜索、可单独导出。

所有页面都能**导出 PDF**。支持 **OpenAI / Gemini / DeepSeek / OpenRouter / 自定义**等任意「OpenAI 兼容」服务商，**每个使用者填自己的 API Key**（只存在本人浏览器，不上传、不共享）。

怎么使用

1. 打开网站，进入右上角「**设置**」。
2. 选择**服务商**（默认 DeepSeek），接口地址与默认模型会自动填好。
3. 填入你自己的 **API Key**。
4. **模型**框里填模型名即可（DeepSeek 可填 `deepseek-v4-flash` 便宜快，或 `deepseek-v4-pro` 更强）。
5. 点「**保存设置**」（可先点「测试连接」确认可用）。
6. 之后就能用五个功能页了，每页右侧都有「导出 PDF」。

各服务商对应的接口地址与常用模型（自定义时可参考）：

| 服务商 | Base URL | 常用模型 |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com` | `deepseek-v4-flash` / `deepseek-v4-pro` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| Kimi / Moonshot | `https://api.moonshot.cn/v1` | `moonshot-v1-8k` |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | `glm-4-flash` |

---
