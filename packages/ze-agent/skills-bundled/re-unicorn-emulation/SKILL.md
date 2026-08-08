---
name: re-unicorn-emulation
description: RE 题——重度混淆（控制流平坦化/不透明谓词）的静态链接 PE，angr 和静态分析都打不动时，用 Unicorn 模拟执行提取输入变换和比较目标；含模拟器循环验证的防坑清单
---

# Unicorn 模拟执行破解混淆 flag 校验

针对：静态链接 PE（如 MinGW 产物），`.text` 被控制流平坦化/不透明谓词
重度混淆（特征：超大 .text、大量 `movzbl` 读同一数据页、状态机分发），
angr 默认探索爆炸、Ghidra/objdump 静态阅读不可行时的动态解法。

## 识别特征

- PE32+ 静态链接，`.text` 异常大（数万字节起步），基本块碎裂
- 大量重复 `movzbl <fixed_addr>(%rip)` 读表（变换表/字母表）
- angr 跑不出目标地址、约束提取超时；静态搜 `.data/.rdata` 找不到内嵌
  密文（期望值可能是运行时 `srand/rand` 在栈上现算的，不落数据段）

## 操作步骤

1. 静态只做最小侦察：`strings`/`objdump -h` 定位提示串（如
   `time to compare!`）、输入函数（scanf）、`memcmp` 调用点地址。
2. 写 Unicorn 模拟器跑 `main`：hook `scanf` 注入输入，hook
   `puts`/`putchar` 记录输出，hook `memcmp` 抓比较双方缓冲区；静态链接
   的 CRT 锁函数直接跳过。
3. 先探长度检查：二分输入长度（如 39 太短/41 太长 → 40）。
4. 从 memcmp hook 提取期望值字节；观察输入缓冲区的原地变换，采样几个
   字符推变换 T（查表/异或/代换）。
5. 逆变换推出候选输入。
6. **真机验证**（见坑 1，不可省）：wine 或真实环境跑原二进制确认。

## 工具命令速查

- `objdump -h TARGET.exe`、`strings -n 6 TARGET.exe`（侦察）
- `objdump -s -j .data TARGET.exe`（确认期望值是否内嵌）
- Unicorn 脚本骨架：map 全部节区 + 栈，hook 上述四个函数，跳过 CRT 锁
- `wine TARGET.exe < input.bin`（真机验证，若可用）

## 坑（死路与假象）

- **循环验证（最致命）**：从模拟器里提取期望值、推导输入、再用同一个
  模拟器"验证"通过——自洽但可能是假的。模拟器跳过 CRT 初始化会改变
  `srand/rand` 序列，期望值就跟着错。**候选必须在真实二进制上复现**
  （wine/真机），模拟器里打印 `Correct flag!` 不算数。
- **输入域矛盾自检**：推导出的候选若不在题目的输入字母表内（例如题目
  字母表是 32 个可打印字符，候选却含 0x05/0x83 这类字节），说明变换或
  期望值推错了，不要提交。
- **"对合映射"别急着下结论**：只采样两三个字符就说 T 是对合
  （involution）是过度概括；多采样或直接把表 dump 全。
- angr 默认探索对平坦化控制流基本无效，别硬磨——直接转动态。
- 期望值由 rand 现算时，静态搜密文是死路，把时间省下来写模拟器。

## 来源

- 提炼自 ze-agent run-20260808-012811-lpbn（re-obfusheader.exe，本地 RE
  题）：模拟路径正确探明 40 字节长度与 memcmp 结构，但因坑 1（循环
  验证 + 跳过 CRT 致 rand 序列偏移）产出错误候选——本技能的验证纪律
  即由此事故而来。
