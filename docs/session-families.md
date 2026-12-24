# Session families · 负责人会话

Right-click a tab to start a Claude session under it, or assign an existing tab to an owner. Use the arrow to collapse or expand members. Closing the owner leaves member terminals open. Detach a member before moving it to a different owner. Only one level of ownership is supported.

The optional helper for local Windows Claude Code sessions uses a per-terminal key and a named pipe. It can create a member or list related sessions, not send commands or read transcripts. Match the returned peer to the current Claude roster before using native messaging. This helper does not connect to remote SSH sessions.

普通终端照常使用。需要独立长期工作时，在负责人标签右键「新建下属会话」，或从已有独立标签右键「交给负责人…」。用「解除隶属关系」使下属重新独立。下属本身仍是完整终端；标题切换，箭头折叠，折叠不暂停工作。关闭负责人要求确认，仅解除关联，不关闭下属。标签关系不依赖目录或名称，最多一个负责人层。临时任务仍用各会话已有的子代理和工作流。

## Windows 端协作

Zinc 启动的本机 Claude 会话通过现有 SessionStart 适配取得提示。负责人可从 Bash 调用 `"$ZINC_FAMILY_CLI" create "Research"`，经正常权限检查后创建全功能终端。标签创建成功不等于 Claude 已就绪，使用 `"$ZINC_FAMILY_CLI" list` 查看关联的活对话，再以 Claude 自己的 ListAgents / SendMessage 校对对象与交流。Zinc 按当前进程和对话核对 Claude 的本机清单。`label` 是侧边栏显示名，`peer` 是应在 ListAgents 里核对的名字，不能拿对话编号或标签标题当地址。不同负责人可以各有一个叫「研究」的下属；新建下属的 Claude 名字附加短后缀，侧边栏保留原标签名。若 `peer` 为空，先区分是清单暂不可用，还是尚未命名或启动完成；若原生清单重名，在对应 Claude 内改名。重新核对后再发。首次启动的审批偏好弹窗要由用户选择，Zinc 不代替用户确认。未确认接收、目标为空或显示「未关联」时，先核实，不重发有副作用的任务。未开启跨会话消息、审批阻塞、工作目录不可信或缺少 Bash 时，终端仍可人工操作。没有开放远程控制端口，也不代替 Claude 的权限系统。

直接纠偏后，以用户最新委托为准，要求下属告知负责人，核对已经发往其他执行端的任务。原生消息不会因为新方向而撤回已发出的命令，Zinc 也不解释或裁定消息语义。不要把关系树视为进程隔离或组织级访问控制。清空或切换到陌生历史不会授权新对话接管旧关系；恢复原会话，或明确解除后再关联。

## 升级和恢复

保留用户原有的启动恢复与继续 AI 对话选项。升级或回退前关闭测试窗口并备份会话快照。旧版可读扁平历史，旧版重新保存会丢弃它不认识的层级字段；回到新版时需要相应的新版快照。不要在有未保存新进展的目录上直接覆盖快照，也不要对运行中的同一对话重复恢复。
