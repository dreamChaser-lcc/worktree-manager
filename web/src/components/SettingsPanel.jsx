import React, { useEffect, useState } from 'react';
import { SearchableSelect } from './SearchableSelect.jsx';
import { DirectoryPicker } from './DirectoryPicker.jsx';
import { fetchSettings, updateSettings, fetchInstalledEditors } from '../api/client.js';
import { toast } from '../utils/toast.js';

/**
 * 设置面板：数据根目录（任务/历史/日志存储位置）与项目存放目录（目录选择器默认定位）。
 * 两个设置相互独立、各自保存；数据目录修改立即生效且不迁移历史数据。
 */
export function SettingsPanel({ onProjectDirectoryChange, onWorkspaceLayoutChange }) {
  const [currentDataDirectory, setCurrentDataDirectory] = useState('');
  const [inputDataDirectory, setInputDataDirectory] = useState('');
  // 数据目录模式：standalone = 独立/默认目录（现状）；app-data = 程序目录下 data
  const [dataLocationMode, setDataLocationMode] = useState('standalone');
  const [appDataDirectoryPath, setAppDataDirectoryPath] = useState('');
  const [savingLocationMode, setSavingLocationMode] = useState(false);
  const [currentProjectDirectory, setCurrentProjectDirectory] = useState('');
  const [inputProjectDirectory, setInputProjectDirectory] = useState('');
  const [currentWorkspaceDirectory, setCurrentWorkspaceDirectory] = useState('');
  const [inputWorkspaceDirectory, setInputWorkspaceDirectory] = useState('');
  const [workspaceLayoutEnabled, setWorkspaceLayoutEnabled] = useState(true);
  const [currentEditorCommand, setCurrentEditorCommand] = useState('');
  const [inputEditorCommand, setInputEditorCommand] = useState('');
  const [editorOptionList, setEditorOptionList] = useState([]);
  const emitSaveToast = (payload) => {
    if (!payload || !payload.text) return;
    if (payload.type === 'error') toast.error(payload.text);
    else toast.success(payload.text);
  };
  const setDataSaveState = emitSaveToast;
  const setProjectSaveState = emitSaveToast;
  const setWorkspaceSaveState = emitSaveToast;
  const setEditorSaveState = emitSaveToast;
  const setAgentCliSaveState = emitSaveToast;
  const setFlowkitModelsSaveState = emitSaveToast;
  const [agentCliList, setAgentCliList] = useState([]);
  const [defaultAgentCliId, setDefaultAgentCliId] = useState('');
  const [newCliLabel, setNewCliLabel] = useState('');
  const [newCliCommand, setNewCliCommand] = useState('');
  const [newCliArgsText, setNewCliArgsText] = useState('');
  const [savingAgentCli, setSavingAgentCli] = useState(false);
  const [flowkitRoleList, setFlowkitRoleList] = useState([
    { id: 'flowkit-analyst', label: 'flowkit-analyst（调研与技术方案）', hint: '只读查源码/接口/Figma 并起草完整技术方案，适合强推理模型' },
    { id: 'flowkit-implementer', label: 'flowkit-implementer（代码实现与修复）', hint: '按确认方案写代码与修阻断项，适合主力编码模型' },
    { id: 'flowkit-reviewer', label: 'flowkit-reviewer（静态代码盲审）', hint: '独立只读 Code Review，可配异构推理模型交叉挑错' },
    { id: 'flowkit-tester', label: 'flowkit-tester（测试用例与自测卡片）', hint: '生成用例与 self-test.json 及按需浏览器验收，可配快速轻量模型' }
  ]);
  const [flowkitByCliMap, setFlowkitByCliMap] = useState({});
  const [savedFlowkitByCliMap, setSavedFlowkitByCliMap] = useState({});
  const [activeFlowkitCliId, setActiveFlowkitCliId] = useState('codebuddy');
  const [flowkitCustomModeMap, setFlowkitCustomModeMap] = useState({});
  const [savingFlowkitModels, setSavingFlowkitModels] = useState(false);
  const [savingData, setSavingData] = useState(false);
  const [savingProject, setSavingProject] = useState(false);
  const [savingWorkspace, setSavingWorkspace] = useState(false);
  const [savingEditor, setSavingEditor] = useState(false);

  useEffect(() => {
    fetchSettings()
      .then((settingsData) => {
        setCurrentDataDirectory(settingsData.dataDirectory || '');
        // 输入框回填 settings.json 记录的自定义目录（app-data 模式下与生效目录区分，避免误存程序目录路径）
        setInputDataDirectory(settingsData.configuredDataDirectory || '');
        setDataLocationMode(settingsData.dataLocationMode === 'app-data' ? 'app-data' : 'standalone');
        setAppDataDirectoryPath(settingsData.appDataDirectoryPath || '');
        setCurrentProjectDirectory(settingsData.projectDirectory || '');
        setInputProjectDirectory(settingsData.projectDirectory || '');
        setCurrentWorkspaceDirectory(settingsData.workspaceDirectory || '');
        setInputWorkspaceDirectory(settingsData.workspaceDirectory || '');
        setWorkspaceLayoutEnabled(settingsData.workspaceLayoutEnabled !== false);
        setCurrentEditorCommand(settingsData.editorCommand || '');
        setInputEditorCommand(settingsData.editorCommand || '');
        setAgentCliList(Array.isArray(settingsData.agentCliList) ? settingsData.agentCliList : []);
        setDefaultAgentCliId(settingsData.defaultAgentCliId || '');
        if (settingsData.flowkitAgentModels) {
          if (Array.isArray(settingsData.flowkitAgentModels.roles) && settingsData.flowkitAgentModels.roles.length > 0) {
            setFlowkitRoleList(settingsData.flowkitAgentModels.roles);
          }
          const rawByCli = settingsData.flowkitAgentModels.byCli || {
            codebuddy: {
              cliId: 'codebuddy',
              label: 'CodeBuddy CLI',
              models: settingsData.flowkitAgentModels.models || {},
              availableModels: settingsData.flowkitAgentModels.availableModels || [],
              agentsDir: settingsData.flowkitAgentModels.agentsDir || ''
            }
          };
          const draftMap = {};
          const savedMap = {};
          const customMap = {};
          for (const [cliKey, info] of Object.entries(rawByCli)) {
            const modelsObj = info?.models || {};
            const opts = Array.isArray(info?.availableModels) ? info.availableModels : [];
            const knownSet = new Set(opts.map((opt) => opt.value));
            draftMap[cliKey] = {
              cliId: cliKey,
              label: info?.label || cliKey,
              models: { ...modelsObj },
              availableModels: opts,
              agentsDir: info?.agentsDir || ''
            };
            savedMap[cliKey] = { ...modelsObj };
            for (const [roleId, modelVal] of Object.entries(modelsObj)) {
              if (modelVal && !knownSet.has(modelVal)) {
                customMap[`${cliKey}:${roleId}`] = true;
              }
            }
          }
          setFlowkitByCliMap(draftMap);
          setSavedFlowkitByCliMap(savedMap);
          setFlowkitCustomModeMap(customMap);
          const preferredTab =
            settingsData.defaultAgentCliId && draftMap[settingsData.defaultAgentCliId]
              ? settingsData.defaultAgentCliId
              : 'codebuddy';
          setActiveFlowkitCliId(preferredTab);
        }
      })
      .catch((loadError) => {
        setDataSaveState({ type: 'error', text: `读取设置失败: ${loadError.message}` });
      });
  }, []);

  useEffect(() => {
    fetchInstalledEditors()
      .then((detectData) => setEditorOptionList(detectData.editors || []))
      .catch(() => setEditorOptionList([]));
  }, []);

  async function saveAgentCliList(nextList, nextDefaultId) {
    setSavingAgentCli(true);
    setAgentCliSaveState(null);
    try {
      const saved = await updateSettings({
        agentCliList: nextList.map(({ id, label, command, args, builtin }) => ({ id, label, command, args, builtin })),
        defaultAgentCliId: nextDefaultId
      });
      setAgentCliList(Array.isArray(saved.agentCliList) ? saved.agentCliList : nextList);
      setDefaultAgentCliId(saved.defaultAgentCliId || nextDefaultId);
      setAgentCliSaveState({ type: 'success', text: saved.notice || 'Agent CLI 配置已保存。' });
    } catch (err) {
      setAgentCliSaveState({ type: 'error', text: err.message });
    } finally {
      setSavingAgentCli(false);
    }
  }

  async function handleAddCustomAgentCli() {
    const command = newCliCommand.trim();
    if (!command) return;
    const label = newCliLabel.trim() || command;
    const args = newCliArgsText
      .split(/\s+/)
      .map((item) => item.trim())
      .filter(Boolean);
    const id = command.replace(/[^A-Za-z0-9_-]+/g, '-').toLowerCase() + '-' + Date.now().toString(36).slice(-4);
    const nextList = [...agentCliList, { id, label, command, args, builtin: false }];
    await saveAgentCliList(nextList, defaultAgentCliId || id);
    setNewCliLabel('');
    setNewCliCommand('');
    setNewCliArgsText('');
  }

  async function handleRemoveAgentCli(cliId) {
    const nextList = agentCliList.filter((item) => item.id !== cliId);
    if (nextList.length === 0) return;
    const nextDefault = defaultAgentCliId === cliId ? nextList[0].id : defaultAgentCliId;
    await saveAgentCliList(nextList, nextDefault);
  }

  async function handleSaveDataDirectory() {
    setSavingData(true);
    setDataSaveState(null);
    try {
      // 自定义目录即独立目录模式（后端 changeDataRoot 同步落 dataLocationMode=standalone）
      const savedSettings = await updateSettings({
        dataDirectory: inputDataDirectory.trim(),
        dataLocationMode: 'standalone'
      });
      setCurrentDataDirectory(savedSettings.dataDirectory);
      setDataLocationMode(savedSettings.dataLocationMode || 'standalone');
      setInputDataDirectory(inputDataDirectory.trim());
      setDataSaveState({ type: 'success', text: savedSettings.notice || '数据目录已生效。' });
    } catch (saveError) {
      setDataSaveState({ type: 'error', text: saveError.message });
    } finally {
      setSavingData(false);
    }
  }

  /** 切换数据目录模式（独立目录 ↔ 程序目录下 data），立即生效，历史数据保留原目录 */
  async function handleSwitchDataLocation(nextMode) {
    if (nextMode === dataLocationMode) {
      return;
    }
    setSavingLocationMode(true);
    setDataSaveState(null);
    try {
      const savedSettings = await updateSettings({ dataLocationMode: nextMode });
      setCurrentDataDirectory(savedSettings.dataDirectory);
      setDataLocationMode(savedSettings.dataLocationMode || nextMode);
      setDataSaveState({ type: 'success', text: savedSettings.notice || '数据目录模式已切换。' });
    } catch (switchError) {
      setDataSaveState({ type: 'error', text: switchError.message });
    } finally {
      setSavingLocationMode(false);
    }
  }

  async function handleSaveProjectDirectory() {
    setSavingProject(true);
    setProjectSaveState(null);
    try {
      const savedSettings = await updateSettings({ projectDirectory: inputProjectDirectory.trim() });
      setCurrentProjectDirectory(savedSettings.projectDirectory);
      setInputProjectDirectory(savedSettings.projectDirectory);
      setProjectSaveState({ type: 'success', text: savedSettings.notice || '项目存放目录已生效。' });
      if (onProjectDirectoryChange) {
        onProjectDirectoryChange(savedSettings.projectDirectory);
      }
    } catch (saveError) {
      setProjectSaveState({ type: 'error', text: saveError.message });
    } finally {
      setSavingProject(false);
    }
  }

  /** 切换需求聚合目录模式：勾选即保存 */
  async function handleToggleWorkspaceLayout(changeEvent) {
    const checked = changeEvent.target.checked;
    setSavingWorkspace(true);
    setWorkspaceSaveState(null);
    try {
      const savedSettings = await updateSettings({ workspaceLayoutEnabled: checked });
      setWorkspaceLayoutEnabled(savedSettings.workspaceLayoutEnabled);
      setWorkspaceSaveState({
        type: 'success',
        text: savedSettings.notice || `需求聚合目录模式已${checked ? '开启' : '关闭'}。`
      });
      if (onWorkspaceLayoutChange) {
        onWorkspaceLayoutChange(savedSettings.workspaceLayoutEnabled);
      }
    } catch (saveError) {
      setWorkspaceSaveState({ type: 'error', text: saveError.message });
    } finally {
      setSavingWorkspace(false);
    }
  }

  async function handleSaveWorkspaceDirectory() {
    setSavingWorkspace(true);
    setWorkspaceSaveState(null);
    try {
      const savedSettings = await updateSettings({ workspaceDirectory: inputWorkspaceDirectory.trim() });
      setCurrentWorkspaceDirectory(savedSettings.workspaceDirectory);
      setInputWorkspaceDirectory(savedSettings.workspaceDirectory);
      setWorkspaceSaveState({ type: 'success', text: savedSettings.notice || '工作区文件目录已生效。' });
    } catch (saveError) {
      setWorkspaceSaveState({ type: 'error', text: saveError.message });
    } finally {
      setSavingWorkspace(false);
    }
  }

  async function handleSaveEditorCommand() {
    setSavingEditor(true);
    setEditorSaveState(null);
    try {
      const savedSettings = await updateSettings({ editorCommand: inputEditorCommand.trim() });
      setCurrentEditorCommand(savedSettings.editorCommand);
      setInputEditorCommand(savedSettings.editorCommand);
      setEditorSaveState({ type: 'success', text: savedSettings.notice || '编辑器命令已生效。' });
    } catch (saveError) {
      setEditorSaveState({ type: 'error', text: saveError.message });
    } finally {
      setSavingEditor(false);
    }
  }

  // 编辑器下拉：已安装的候选 + 当前值（不在候选中时也列出）+ 自定义兜底
  const availableEditorList = editorOptionList.filter((editorEntry) => editorEntry.available);
  const selectableEditorList = [...availableEditorList];
  if (currentEditorCommand && !selectableEditorList.some((editorEntry) => editorEntry.command === currentEditorCommand)) {
    selectableEditorList.push({ command: currentEditorCommand, label: `${currentEditorCommand}（当前）` });
  }
  const selectedEditorOptionValue = selectableEditorList.some(
    (editorEntry) => editorEntry.command === inputEditorCommand
  )
    ? inputEditorCommand
    : '__custom__';
  const selectedEditorLabel =
    (editorOptionList.find((editorEntry) => editorEntry.command === currentEditorCommand) || {}).label ||
    currentEditorCommand;

  const hasDataDirectoryChanged = inputDataDirectory.trim() !== currentDataDirectory;
  const hasProjectDirectoryChanged = inputProjectDirectory.trim() !== currentProjectDirectory;
  const hasWorkspaceDirectoryChanged = inputWorkspaceDirectory.trim() !== currentWorkspaceDirectory;
  const hasEditorCommandChanged = inputEditorCommand.trim() !== currentEditorCommand;

  return (
    <div className="settings-panel">
      <header className="page-header settings-panel-header">
        <h2 className="page-title">设置</h2>
        <p className="page-subtitle">存储目录、编辑器、Agent CLI 与 flowkit 子角色本机模型偏好</p>
      </header>
      <div className="settings-scroll-body">
        <div className="form-row">
          <label className="form-label">当前数据目录</label>
        <div className="settings-current-path">{currentDataDirectory || '（未初始化）'}</div>
        <div className="form-hint">
          任务记录、创建历史、最近主仓库与安装日志均保存在该目录下。修改后立即生效；历史数据保留在原目录，不会自动迁移。
        </div>
      </div>

      <div className="form-row">
        <label className="form-label">数据目录位置</label>
        <label className="radio-label">
          <input
            type="radio"
            name="dataLocationMode"
            checked={dataLocationMode === 'standalone'}
            onChange={() => handleSwitchDataLocation('standalone')}
            disabled={savingLocationMode || dataLocationMode === 'standalone'}
          />
          独立数据目录（默认 D:\softwares\worktree-manager，D 盘缺失自动回退到用户目录；下方可自定义）
        </label>
        <label className="radio-label">
          <input
            type="radio"
            name="dataLocationMode"
            checked={dataLocationMode === 'app-data'}
            onChange={() => handleSwitchDataLocation('app-data')}
            disabled={savingLocationMode || dataLocationMode === 'app-data'}
          />
          程序目录下 data（随程序目录携带：{appDataDirectoryPath || '（程序根）\data'}）
        </label>
      </div>

      <DirectoryPicker
        label="自定义数据目录（弹窗选择）"
        value={dataLocationMode === 'app-data' ? '' : inputDataDirectory}
        onChange={(selectedPath) => setInputDataDirectory(selectedPath)}
        initialPath={inputDataDirectory || currentDataDirectory}
        hintText={
          dataLocationMode === 'app-data'
            ? '当前为程序目录下 data 模式；如需自定义目录，先切回「独立数据目录」。选择后点击保存，记录与任务日志会自动迁移。'
            : '选择后点击保存，记录与任务日志会自动迁移到新目录；留空表示使用默认目录。'
        }
      />

      <button
        type="button"
        className="button-primary"
        disabled={savingData || dataLocationMode === 'app-data' || !inputDataDirectory.trim() || !hasDataDirectoryChanged}
        onClick={handleSaveDataDirectory}
      >
        {savingData ? '保存中...' : '保存自定义数据目录'}
      </button>

      <div className="section-block">
        <div className="form-row">
          <label className="form-label">当前代码默认存储目录</label>
          <div className="settings-current-path">{currentProjectDirectory || '（未设置）'}</div>
          <div className="form-hint">
            目录选择器（主仓库、worktree 目标路径、需求项目等）打开时将默认定位到该目录，不必每次从盘符重新选择。
          </div>
        </div>

        <DirectoryPicker
          label="新的代码默认存储目录（弹窗选择）"
          value={inputProjectDirectory}
          onChange={(selectedPath) => setInputProjectDirectory(selectedPath)}
          initialPath={currentProjectDirectory}
          hintText="选择后点击保存，目录选择器（主仓库、worktree 目标路径、需求项目等）将默认定位到该目录。"
        />

        <button
          type="button"
          className="button-primary"
          disabled={savingProject || !inputProjectDirectory.trim() || !hasProjectDirectoryChanged}
          onClick={handleSaveProjectDirectory}
        >
          {savingProject ? '保存中...' : '保存代码默认存储目录'}
        </button>
      </div>

      <div className="section-block">
        <div className="form-row">
          <label className="form-label">
            {workspaceLayoutEnabled ? '需求聚合根目录（worktree 代码与工作区文件统一存放）' : '当前工作区文件目录'}
          </label>
          <div className="settings-current-path">{currentWorkspaceDirectory || '（未设置）'}</div>
          <div className="form-hint">
            {workspaceLayoutEnabled
              ? '聚合模式下这是唯一目录设置：每个需求的 worktree 代码与 .code-workspace 工作区文件统一存放在 <该目录>\\<需求名称>\\ 下；目录选择器默认也定位到这里。'
              : '需求任务生成的 .code-workspace 工作区文件保存在该目录。默认位于数据目录下的 workspaces 子目录，可改为其他位置。'}
          </div>
        </div>

        <div className="form-row">
          <label className="radio-label">
            <input
              type="checkbox"
              checked={workspaceLayoutEnabled}
              disabled={savingWorkspace}
              onChange={handleToggleWorkspaceLayout}
            />
            需求聚合目录模式（推荐）：worktree 代码与工作区文件存放在同一需求目录下，目录以需求名称命名（如
            workspaces\【小蛋】直播任务…\admin-web）
          </label>
        </div>

        <DirectoryPicker
          label="新的工作区文件目录（弹窗选择）"
          value={inputWorkspaceDirectory}
          onChange={(selectedPath) => setInputWorkspaceDirectory(selectedPath)}
          initialPath={currentWorkspaceDirectory}
          hintText={
            workspaceLayoutEnabled
              ? '聚合模式下这是唯一目录设置：worktree 代码与 .code-workspace 统一存放在 <该目录>\\<需求名称>\\ 下。'
              : '选择后点击保存，新生成的 .code-workspace 工作区文件将保存到该目录。'
          }
        />

        <button
          type="button"
          className="button-primary"
          disabled={savingWorkspace || !inputWorkspaceDirectory.trim() || !hasWorkspaceDirectoryChanged}
          onClick={handleSaveWorkspaceDirectory}
        >
          {savingWorkspace ? '保存中...' : '保存工作区目录'}
        </button>
      </div>

      <div className="section-block">
        <div className="form-row">
          <label className="form-label">用什么打开（已检测本机安装的编辑器）</label>
          <SearchableSelect
            value={selectedEditorOptionValue}
            onChange={(selectedValue) => {
              if (selectedValue !== '__custom__') {
                setInputEditorCommand(selectedValue);
              } else {
                setInputEditorCommand('');
              }
            }}
            placeholder="请选择编辑器（或自定义命令）"
            filterPlaceholder="输入筛选编辑器..."
            emptyText="无匹配编辑器"
            options={[
              ...selectableEditorList.map((editorEntry) => ({
                value: editorEntry.command,
                label: `${editorEntry.label}（${editorEntry.command}）`
              })),
              { value: '__custom__', label: '自定义命令...' }
            ]}
          />
          <div className="form-hint">
            当前生效：{currentEditorCommand || 'code'}
            {selectedEditorLabel ? `（${selectedEditorLabel}）` : ''}。"打开"目录与工作区文件时使用该编辑器。
          </div>
        </div>

        {selectedEditorOptionValue === '__custom__' ? (
          <div className="form-row">
            <label className="form-label" htmlFor="editor-command-input">自定义编辑器命令</label>
            <input
              id="editor-command-input"
              className="form-input"
              type="text"
              value={inputEditorCommand}
              placeholder="填写编辑器的 CLI 命令，例如 codebuddy"
              onChange={(changeEvent) => setInputEditorCommand(changeEvent.target.value)}
            />
          </div>
        ) : null}

        <button
          type="button"
          className="button-primary"
          disabled={savingEditor || !inputEditorCommand.trim() || !hasEditorCommandChanged}
          onClick={handleSaveEditorCommand}
        >
          {savingEditor ? '保存中...' : '保存编辑器命令'}
        </button>
      </div>

      <div className="section-block">
        <div className="form-row">
          <label className="form-label">Agent CLI 模板（供「Agent 工作台」在 Herdr 中启动任意 CLI）</label>
          <div className="form-hint">
            自动探测本机是否已安装；你可以将常用 CLI 设为默认，或自由新增其他终端 Agent CLI（例如 claude / codex / gemini）。
          </div>
          <div className="agent-cli-config-list">
            {agentCliList.map((cliItem) => {
              const isDefault = defaultAgentCliId === cliItem.id;
              return (
                <div key={cliItem.id} className="agent-cli-config-row">
                  <div className="agent-cli-config-info">
                    <strong>{cliItem.label}</strong>
                    <code className="agent-cli-cmd">
                      {cliItem.command}
                      {cliItem.args && cliItem.args.length > 0 ? ` ${cliItem.args.join(' ')}` : ''}
                    </code>
                    <span className={cliItem.available ? 'agent-badge agent-badge-success' : 'agent-badge'}>
                      {cliItem.available ? '本机已安装' : '未检测到'}
                    </span>
                    {isDefault ? <span className="agent-badge agent-badge-accent">默认</span> : null}
                  </div>
                  <div className="agent-cli-config-actions">
                    {!isDefault ? (
                      <button
                        type="button"
                        className="button-ghost"
                        disabled={savingAgentCli}
                        onClick={() => saveAgentCliList(agentCliList, cliItem.id)}
                      >
                        设为默认
                      </button>
                    ) : null}
                    {agentCliList.length > 1 ? (
                      <button
                        type="button"
                        className="button-ghost"
                        disabled={savingAgentCli}
                        onClick={() => handleRemoveAgentCli(cliItem.id)}
                      >
                        移除
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="agent-cli-add-row">
          <input
            type="text"
            className="form-input"
            placeholder="显示名（如 Claude Code）"
            value={newCliLabel}
            onChange={(e) => setNewCliLabel(e.target.value)}
          />
          <input
            type="text"
            className="form-input"
            placeholder="启动命令（如 claude）"
            value={newCliCommand}
            onChange={(e) => setNewCliCommand(e.target.value)}
          />
          <input
            type="text"
            className="form-input"
            placeholder="附加参数（空格分隔，可选）"
            value={newCliArgsText}
            onChange={(e) => setNewCliArgsText(e.target.value)}
          />
          <button
            type="button"
            className="button-secondary"
            disabled={savingAgentCli || !newCliCommand.trim()}
            onClick={handleAddCustomAgentCli}
          >
            + 添加 CLI
          </button>
        </div>

        {/* 整合进 Agent CLI 卡片内：按不同 Agent CLI 独立定制 Flowkit 子角色模型覆盖 */}
        {(() => {
          const cliTabList = ['codebuddy', 'codex', 'claude'].map((id) => ({
            id,
            label: flowkitByCliMap[id]?.label || (id === 'codebuddy' ? 'CodeBuddy CLI' : id === 'codex' ? 'Codex CLI' : 'Claude Code')
          }));
          const activeCliEntry = flowkitByCliMap[activeFlowkitCliId] || {
            cliId: activeFlowkitCliId,
            label: activeFlowkitCliId,
            models: {},
            availableModels: [],
            agentsDir: ''
          };
          const activeModels = activeCliEntry.models || {};
          const activeSavedModels = savedFlowkitByCliMap[activeFlowkitCliId] || {};
          const activeOptions = Array.isArray(activeCliEntry.availableModels) ? activeCliEntry.availableModels : [];
          const setActiveCliRoleModel = (roleId, nextVal) => {
            setFlowkitByCliMap((prev) => {
              const cur = prev[activeFlowkitCliId] || activeCliEntry;
              return {
                ...prev,
                [activeFlowkitCliId]: {
                  ...cur,
                  models: { ...(cur.models || {}), [roleId]: nextVal }
                }
              };
            });
          };
          const isUnchanged = flowkitRoleList.every(
            (roleItem) => (activeModels[roleItem.id] || '').trim() === (activeSavedModels[roleItem.id] || '').trim()
          );
          const isAllEmpty = flowkitRoleList.every((roleItem) => !(activeModels[roleItem.id] || '').trim());

          return (
            <div className="settings-flowkit-subblock">
              <div className="settings-flowkit-subhead">
                <div>
                  <label className="form-label">Flowkit 子角色模型覆盖（按 CLI 独立配置 · 仅写本机，不改仓库）</label>
                  <div className="form-hint">
                    默认留空即跟随该 CLI 主会话模型。切换下方标签可分别为不同 Agent 定制 4 个子角色模型，保存后同步写入{' '}
                    <code>~/.flowkit/config.json</code> 与{' '}
                    <code>{activeCliEntry.agentsDir || `~/.${activeFlowkitCliId}/agents`}</code>。
                  </div>
                </div>
                <div className="settings-flowkit-cli-tabs" role="tablist" aria-label="按 Agent CLI 切换子角色模型配置">
                  {cliTabList.map((tab) => {
                    const tabModels = flowkitByCliMap[tab.id]?.models || {};
                    const configuredCount = flowkitRoleList.filter((r) => Boolean((tabModels[r.id] || '').trim())).length;
                    const isActive = activeFlowkitCliId === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        className={
                          isActive
                            ? 'settings-flowkit-cli-tab settings-flowkit-cli-tab-active'
                            : 'settings-flowkit-cli-tab'
                        }
                        onClick={() => setActiveFlowkitCliId(tab.id)}
                      >
                        {tab.label}
                        {configuredCount > 0 ? <span className="settings-flowkit-cli-badge">{configuredCount}</span> : null}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="settings-flowkit-role-grid">
                {flowkitRoleList.map((roleItem) => {
                  const customKey = `${activeFlowkitCliId}:${roleItem.id}`;
                  const currentModelVal = activeModels[roleItem.id] || '';
                  const isKnownOption = activeOptions.some((opt) => opt.value === currentModelVal);
                  const isCustomInput =
                    Boolean(flowkitCustomModeMap[customKey]) || (Boolean(currentModelVal) && !isKnownOption);
                  const selectValue = isCustomInput ? '__custom__' : currentModelVal;
                  const selectOptions = [
                    { value: '', label: '自动跟随主会话模型（推荐默认）' },
                    ...activeOptions,
                    { value: '__custom__', label: '自定义输入其他模型 ID...' }
                  ];

                  return (
                    <div key={roleItem.id} className="settings-flowkit-role-card">
                      <label className="form-label settings-flowkit-role-label" htmlFor={`fk-model-${activeFlowkitCliId}-${roleItem.id}`}>
                        {roleItem.label}
                      </label>
                      <SearchableSelect
                        id={`fk-model-${activeFlowkitCliId}-${roleItem.id}`}
                        value={selectValue}
                        options={selectOptions}
                        placeholder="自动跟随主会话模型（推荐默认）"
                        filterPlaceholder="输入搜索模型..."
                        emptyText="无匹配模型，可选底部「自定义输入」"
                        onChange={(selectedVal) => {
                          if (selectedVal === '__custom__') {
                            setFlowkitCustomModeMap((prev) => ({ ...prev, [customKey]: true }));
                            if (isKnownOption) {
                              setActiveCliRoleModel(roleItem.id, '');
                            }
                          } else {
                            setFlowkitCustomModeMap((prev) => ({ ...prev, [customKey]: false }));
                            setActiveCliRoleModel(roleItem.id, selectedVal);
                          }
                        }}
                      />
                      {isCustomInput ? (
                        <input
                          type="text"
                          className="form-input settings-flowkit-custom-input"
                          placeholder={
                            activeFlowkitCliId === 'codex'
                              ? '输入 Codex 模型 ID，例如 gpt-6.3-astra / gpt-5.3-codex'
                              : '输入模型 ID，例如 deepseek-v4-pro'
                          }
                          value={currentModelVal}
                          onChange={(e) => setActiveCliRoleModel(roleItem.id, e.target.value)}
                        />
                      ) : null}
                      <div className="form-hint settings-flowkit-role-hint">{roleItem.hint}</div>
                    </div>
                  );
                })}
              </div>

              <div className="settings-flowkit-actions">
                <button
                  type="button"
                  className="button-primary"
                  disabled={savingFlowkitModels || isUnchanged}
                  onClick={async () => {
                    setSavingFlowkitModels(true);
                    setFlowkitModelsSaveState(null);
                    try {
                      const payloadModels = {};
                      for (const roleItem of flowkitRoleList) {
                        payloadModels[roleItem.id] = (activeModels[roleItem.id] || '').trim();
                      }
                      const saved = await updateSettings({
                        flowkitAgentModels: { cliId: activeFlowkitCliId, models: payloadModels }
                      });
                      const updatedByCli = saved.flowkitAgentModels?.byCli;
                      if (updatedByCli && updatedByCli[activeFlowkitCliId]) {
                        const nextInfo = updatedByCli[activeFlowkitCliId];
                        setFlowkitByCliMap((prev) => ({
                          ...prev,
                          [activeFlowkitCliId]: {
                            cliId: activeFlowkitCliId,
                            label: nextInfo.label || activeCliEntry.label,
                            models: { ...(nextInfo.models || payloadModels) },
                            availableModels: Array.isArray(nextInfo.availableModels)
                              ? nextInfo.availableModels
                              : activeOptions,
                            agentsDir: nextInfo.agentsDir || activeCliEntry.agentsDir
                          }
                        }));
                        setSavedFlowkitByCliMap((prev) => ({
                          ...prev,
                          [activeFlowkitCliId]: { ...(nextInfo.models || payloadModels) }
                        }));
                      } else {
                        setSavedFlowkitByCliMap((prev) => ({
                          ...prev,
                          [activeFlowkitCliId]: { ...payloadModels }
                        }));
                      }
                      setFlowkitModelsSaveState({
                        type: 'success',
                        text: saved.notice || `${activeCliEntry.label} 子角色模型配置已保存。`
                      });
                    } catch (err) {
                      setFlowkitModelsSaveState({ type: 'error', text: err.message });
                    } finally {
                      setSavingFlowkitModels(false);
                    }
                  }}
                >
                  {savingFlowkitModels ? '保存中...' : `保存 ${activeCliEntry.label} 子角色配置`}
                </button>

                <button
                  type="button"
                  className="button-secondary"
                  disabled={savingFlowkitModels || isAllEmpty}
                  onClick={() => {
                    const cleared = {};
                    const clearedCustom = { ...flowkitCustomModeMap };
                    for (const roleItem of flowkitRoleList) {
                      cleared[roleItem.id] = '';
                      delete clearedCustom[`${activeFlowkitCliId}:${roleItem.id}`];
                    }
                    setFlowkitByCliMap((prev) => ({
                      ...prev,
                      [activeFlowkitCliId]: {
                        ...(prev[activeFlowkitCliId] || activeCliEntry),
                        models: cleared
                      }
                    }));
                    setFlowkitCustomModeMap(clearedCustom);
                  }}
                >
                  清空当前 CLI 配置（恢复跟随主会话）
                </button>
              </div>
            </div>
          );
        })()}
      </div>
      </div>
    </div>
  );
}
